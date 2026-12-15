import type { FactoryAuthUser } from '@mastra/factory/auth';
import { Hono } from 'hono';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { setTimeout } from 'node:timers/promises';
import { tables } from '../../src/core/contracts/intake-collection-contracts.ts';
import { backends } from '../helpers/investigation-backends.ts';
import type { WireRequest } from '../helpers/investigation-wire.ts';
import { issue, json } from '../helpers/sentry-server.ts';

import { fixture } from '../helpers/reconciliation-fixture.ts';
test('a human board resolution updates only its Sentry issue after Factory accepts the move', async t => {
  for (const backend of backends)
    await t.test(backend, async subtest => {
      const f = await fixture(backend, subtest);
      const reviewed = await f.deliver('reviewed');
      const closed = await f.deliver('closed');
      const { move, ctx } = f.runtime;
      const workItems = ctx.runtime!.workItems;
      // Start at the end of the independent review, with a real incident and investigation.
      const review = await workItems.update({
        orgId: 'local',
        userId: 'local',
        id: reviewed.cardId,
        patch: { stages: ['human-review'] },
      });
      assert.ok(review);
      assert.equal((await move(closed.cardId, 'closed')).status, 'accepted');
      assert.equal(
        (await move(reviewed.cardId, 'resolved', { type: 'agent', bindingId: reviewed.bound.binding.id })).status,
        'rejected',
      );
      assert.equal(
        (await move(reviewed.cardId, 'resolved', undefined, undefined, randomUUID(), review.item.revision - 1)).status,
        'rejected',
      );
      await f.worker().tick();
      assert.deepEqual(await f.actions(), []);
      assert.deepEqual(f.mutations, []);

      const route = f.runtime.mastra
        .getServer()
        ?.apiRoutes?.flat()
        .find(
          route =>
            route.method === 'POST' && route.path === '/web/factory/projects/:id/work-items/:workItemId/transition',
        );
      assert.ok(route);
      const guarded = f.runtime.integration.protectResolution(route);
      assert.ok('handler' in guarded);
      const app = new Hono<{ Variables: { factoryAuthUser: FactoryAuthUser } }>();
      let role = 'member';
      app.use(async (c, next) => {
        c.set('factoryAuthUser', { id: 'local', organizationId: 'local', organizationRoles: { local: [role] } });
        await next();
      });
      app.post(guarded.path, guarded.handler as never);
      const body = JSON.stringify({
        board: 'observability',
        stage: 'resolved',
        expectedRevision: review.item.revision,
        requestId: randomUUID(),
        cause: 'Moved card to Confirmed resolution',
      });
      const confirm = () =>
        app.request(`/web/factory/projects/${f.runtime.project.id}/work-items/${reviewed.cardId}/transition`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body,
        });
      assert.equal((await confirm()).status, 403);
      assert.deepEqual(await f.actions(), []);
      role = 'owner';
      const accepted = await confirm();
      assert.equal(accepted.status, 200, await accepted.text());
      assert.equal((await confirm()).status, 200);
      assert.deepEqual(f.mutations, []);
      await f.worker().tick();
      assert.deepEqual(f.mutations, [reviewed.id]);
      assert.equal(f.issues.get(reviewed.id)!.status, 'resolved');
      assert.equal(f.issues.get(closed.id)!.status, 'unresolved');
      assert.deepEqual(
        (await f.actions()).map(action => action.status),
        ['confirmed'],
      );

      const env = f.runtime.integration.governance.env;
      const token = env.SENTRY_WRITE;
      delete env.SENTRY_WRITE;
      try {
        assert.equal((await move(closed.cardId, 'resolved')).status, 'rejected');
        assert.equal((await f.actions()).length, 1);
      } finally {
        env.SENTRY_WRITE = token;
      }
      assert.equal((await move(closed.cardId, 'resolved')).status, 'accepted');
      await f.worker().tick();
      assert.deepEqual(f.mutations, [reviewed.id, closed.id]);
    });
});

test('resolve_linked_issue_or_group', { timeout: 120000 }, async t => {
  for (const backend of backends)
    await t.test(backend, async subtest => {
      let interruptedIngress: string | undefined;
      const f = await fixture(backend, subtest, false, async (request, native) => {
        if (request.ingress.identity === interruptedIngress) throw new Error('Interrupted before Factory commit');
        return native();
      });
      const first = await f.deliver('repair-first');
      const second = await f.deliver('repair-second');
      await f.deliver('similar-control');
      const input = await f.prepareResolution([first, second]);
      interruptedIngress = input.ingressId;
      await assert.rejects(
        f.runtime.integration.governance.requestDisposition(input),
        /Interrupted before Factory commit/,
      );
      interruptedIngress = undefined;
      assert.equal(
        (
          await f.runtime.move(
            first.cardId,
            'resolved',
            { type: 'human', id: 'another-person' },
            undefined,
            input.ingressId,
          )
        ).status,
        'rejected',
      );
      assert.equal(
        (
          await f.runtime.integration.governance.requestDisposition({
            ...input,
            actor: { id: input.actor.id, type: input.actor.type },
            members: input.members
              .toReversed()
              .map(({ incidentId, cardId, version }) => ({ version, cardId, incidentId })),
          })
        ).status,
        'accepted',
        'The same membership and actor resume an interrupted move despite changes in array and object key order',
      );
      const actionsBeforeReplay = await f.actions();
      assert.equal((await f.runtime.integration.governance.requestDisposition(input)).status, 'accepted');
      assert.deepEqual(await f.actions(), actionsBeforeReplay, 'Semantic replays preserve the original target actions');
      await assert.rejects(
        f.runtime.integration.governance.requestDisposition({ ...input, members: [input.members[0]!] }),
        /different decision/,
      );
      await assert.rejects(
        f.runtime.integration.governance.requestDisposition({ ...input, expectedRevision: input.expectedRevision + 1 }),
        /different decision/,
      );
      await assert.rejects(
        f.runtime.integration.governance.requestDisposition({
          ...input,
          actor: { ...input.actor, id: 'another-person' },
        }),
        /different decision/,
      );
      assert.equal(
        (await f.runtime.move(second.cardId, 'resolved')).status,
        'rejected',
        'An investigating card cannot skip directly to confirmed resolution',
      );
      let held: WireRequest | undefined;
      let seen!: () => void;
      const reading = new Promise<void>(resolve => {
        seen = resolve;
      });
      f.fault((request, id) => {
        if (id === first.id && request.method === 'GET' && !held) {
          held = request;
          seen();
          return true;
        }
        return false;
      });
      const running = f.worker().tick();
      try {
        await Promise.race([reading, running.then(() => assert.fail('Worker finished before querying the issue'))]);
        const competitor = f.worker().tick();
        const control = f.issues.get('similar-control')!;
        assert.equal(
          (
            await Promise.race([
              f.receiver.send(
                { installation: { uuid: 'installation' }, action: 'updated', data: { issue: control } },
                randomUUID(),
              ),
              setTimeout(5000, undefined, { ref: false }).then(() =>
                assert.fail('Webhook blocked by a held provider read'),
              ),
            ])
          ).status,
          202,
        );
        assert.equal(held?.response.destroyed, false, 'The first provider read must still be held');
        await competitor;
      } finally {
        if (held) json(held.response, f.issues.get(first.id));
        await running;
        f.fault(() => false);
      }
      assert.equal(f.issues.get(first.id)!.status, 'resolved');
      assert.equal(f.issues.get(second.id)!.status, 'resolved');
      assert.equal(f.issues.get('similar-control')!.status, 'unresolved');
      assert.deepEqual([...f.mutations].sort(), [first.id, second.id].sort());
      const actions = await f.actions();
      assert.deepEqual(actions.map(action => action.issueId).sort(), [first.id, second.id].sort());
      for (const action of actions) {
        assert.equal(action.status, 'confirmed', action.issueId);
        assert.equal(action.observed?.status, 'resolved', action.issueId);
      }
      assert.equal(
        actions.find(action => action.issueId === 'similar-control'),
        undefined,
      );
    });
});

test(
  'stopping scheduled reconciliation settles the active action and leaves the remaining one unclaimed',
  { timeout: 15000 },
  async t => {
    const f = await fixture('libsql', t);
    const group = [await f.deliver('stop-one'), await f.deliver('stop-two')];
    await f.resolve(group);
    const worker = f.worker();
    let hold!: (value: { request: WireRequest; id: string }) => void;
    const reading = new Promise<{ request: WireRequest; id: string }>(resolve => {
      hold = resolve;
    });
    let held = false;
    f.fault((request, id) => {
      if (held || request.method !== 'GET' || !f.mutations.includes(id)) return false;
      held = true;
      hold({ request, id });
      return true;
    });
    await worker.start();
    let first;
    try {
      first = await Promise.race([
        reading,
        setTimeout(5000, undefined, { ref: false, signal: t.signal }).then(() =>
          assert.fail('Expected the scheduled write to reach readback'),
        ),
      ]);
    } finally {
      // Complete readback while stop drains the already dispatched action.
      f.fault(() => false);
      const stopped = worker.stop();
      if (first) json(first.request.response, f.issues.get(first.id));
      await stopped;
    }
    const { id } = first;
    assert.deepEqual(f.mutations, [id]);
    const remaining = (await f.actions()).find(action => action.issueId !== id);
    assert.ok(remaining);
    assert.equal(remaining.status, 'pending');
    assert.equal(remaining.attempts, 0);
    await worker.tick();
    assert.deepEqual(f.mutations, [id, remaining.issueId]);
  },
);

test('provider reads behind the action baseline retry before confirming or writing', { timeout: 15000 }, async t => {
  const f = await fixture('libsql', t);
  const initial = await f.deliver('old-initial-read');
  const readback = await f.deliver('old-readback');
  await f.resolve([initial, readback]);
  f.fault((request, id) => {
    if (request.method !== 'GET') return false;
    const current = f.issues.get(id)!;
    if (id === initial.id) {
      const lastSeen = new Date(Date.parse(current.lastSeen) - 1000).toISOString();
      json(request.response, { ...current, lastSeen, status: 'resolved' });
      return true;
    }
    if (!f.mutations.includes(id)) return false;
    json(request.response, { ...current, count: String(Number(current.count) - 1) });
    return true;
  });
  const worker = f.worker();
  await worker.tick();
  assert.deepEqual(f.mutations, [readback.id]);
  const actions = await f.actions();
  assert.equal(actions.length, 2);
  assert.ok(actions.every(action => action.status === 'pending' && action.due > 0));
  f.fault(() => false);
  f.issues.get(initial.id)!.status = 'resolved';
  await setTimeout(Math.max(...actions.map(action => action.due)) - Date.now() + 20);
  await worker.tick();
  assert.deepEqual(f.mutations, [readback.id], 'Neither retry should repeat or make a provider write');
  assert.ok((await f.actions()).every(action => action.status === 'confirmed'));
});

test('a provider occurrence between authorization and the status write prevents dispatch', async t => {
  const f = await fixture('libsql', t);
  const incident = await f.deliver('count-changed-before-write');
  await f.resolve([incident]);
  let reads = 0;
  f.fault((request, id) => {
    if (request.method !== 'GET' || ++reads !== 2) return false;
    const issue = f.issues.get(id)!;
    issue.count = String(Number(issue.count) + 1);
    return false;
  });
  await f.worker().tick();
  assert.deepEqual(f.mutations, []);
  const [action] = await f.actions();
  assert.equal(action.status, 'retired');
  assert.equal(action.observed?.count, Number(f.issues.get(incident.id)!.count));
  assert.equal(action.writeStartedAt, undefined);
});

test('shutdown during the dispatch read defers the provider write', async t => {
  const f = await fixture('libsql', t);
  const incident = await f.deliver('shutdown-before-write');
  await f.resolve([incident]);
  const turn = new AbortController();
  let reads = 0;
  f.fault(request => {
    if (request.method === 'GET' && ++reads === 2) turn.abort();
    return false;
  });
  const worker = f.worker();
  await worker.tick(turn.signal);
  assert.equal(reads, 2);
  assert.deepEqual(f.mutations, []);
  const [action] = await f.actions();
  assert.equal(action.status, 'pending');
  assert.equal(action.writeStartedAt, undefined);
  await setTimeout(Math.max(0, action.due - Date.now()) + 10);
  await worker.tick();
  assert.deepEqual(f.mutations, [incident.id]);
  assert.equal((await f.actions())[0].status, 'confirmed');
});

test('provider status receipts only acknowledge actions for the current incident version and issue', async t => {
  const f = await fixture('libsql', t);
  const send = (value: ReturnType<typeof issue>) =>
    f.receiver.send(
      { installation: { uuid: 'installation' }, action: 'updated', data: { issue: value } },
      randomUUID(),
    );
  const old = await f.deliver('old-action');
  const wrongIssue = await f.deliver('wrong-action-issue');
  const current = await f.deliver('current-action');
  await f.resolve([old, wrongIssue, current]);
  const store = f.runtime.integration.store;
  for (const action of await f.actions()) {
    await store.storage.ops.updateMany(
      tables.issueActions,
      { id: action.id },
      {
        data: {
          ...action,
          attempts: 1,
          ...(action.issueId === wrongIssue.id ? { issueId: 'different-provider-issue' } : {}),
        },
      },
    );
  }
  const before = f.issues.get(old.id)!;
  const newer = {
    ...before,
    title: 'New evidence changed the incident version',
    lastSeen: new Date(Date.parse(before.lastSeen) + 1000).toISOString(),
    status: 'ignored',
  };
  assert.equal((await send(newer)).status, 202);
  assert.ok((await store.incident(old.incidentId))!.version > old.version);
  assert.equal((await send({ ...newer, status: 'resolved' })).status, 202);
  for (const item of [wrongIssue, current]) {
    assert.equal((await send({ ...f.issues.get(item.id)!, status: 'resolved' })).status, 202);
  }
  const actions = await f.actions();
  assert.deepEqual(Object.fromEntries(actions.map(action => [action.incidentId, action.status])), {
    [old.incidentId]: 'pending',
    [wrongIssue.incidentId]: 'pending',
    [current.incidentId]: 'confirmed',
  });
});
