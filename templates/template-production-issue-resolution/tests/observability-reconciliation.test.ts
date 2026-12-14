import './helpers/investigation-environment.ts';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { Hono } from 'hono';
import type { FactoryAuthUser } from '@mastra/factory/auth';
import { test } from 'node:test';
import { setTimeout } from 'node:timers/promises';
import {
  investigationRuntime,
  investigationWire,
  repositoryResponse,
  type WireRequest,
} from './helpers/investigation-runtime.ts';
import { issue, json } from './helpers/sentry-server.ts';
import { terminalRecurrence } from './helpers/terminal-recurrence.ts';
import { ReconciliationWorker, type IssueAction } from '../src/extensions/observability/reconciliation.ts';
import { tables, type Incident } from '../src/extensions/observability/storage.ts';
import { PollingWorker } from '../src/extensions/observability/polling.ts';
import { providerRegistry } from '../src/extensions/observability/providers/index.ts';
import { observabilityBoard } from '../src/configs/observability-board.ts';
import type { FactoryStorage, FactoryStorageOps } from '@mastra/core/storage';

test('Sentry commits environment-scoped pages when optional issue counts are throttled', async t => {
  const wire = await investigationWire();
  let runtime: Awaited<ReturnType<typeof investigationRuntime>>;
  t.after(async () => {
    try {
      await runtime?.close();
    } finally {
      await wire.close();
    }
  });
  runtime = await investigationRuntime({
    reconciliation: true,
    hybridSentry: true,
    sentryEnvironments: ['production', 'staging'],
  });
  const connection = runtime.config.connections.find(connection => connection.provider === 'sentry')!;
  const stats = runtime.integration.store;
  const production = issue('production-only', { environment: undefined });
  const staging = issue('staging-only', { environment: undefined });
  const lists: { environment: string; at: number }[] = [];
  let retryDeadline = 0;
  wire.handle(request => {
    if (request.url.pathname.endsWith('/issues/')) {
      const [environment, ...extra] = request.url.searchParams.getAll('environment');
      assert.deepEqual(extra, []);
      lists.push({ environment, at: Date.now() });
      return json(
        request.response,
        environment === 'production'
          ? [production, issue('reprocessing', { status: 'reprocessing', environment: undefined })]
          : [staging],
      );
    }
    if (request.url.pathname.endsWith('/production-only/')) {
      retryDeadline = Math.ceil(Date.now() / 1000) * 1000 + 2000;
      return json(request.response, {}, { 'Retry-After': new Date(retryDeadline).toUTCString() }, 429);
    }
    return json(request.response, staging);
  });
  const poll = runtime.polling();
  await poll.start();
  try {
    const deadline = Date.now() + 10000;
    const committed = async () =>
      ((await stats.snapshot(connection.id)).incidents as { data: Incident }[])
        .map(({ data }) => [data.signal.incidentId, data.signal.environment])
        .sort();
    let incidents = await committed();
    while (incidents.length < 2) {
      assert.ok(Date.now() < deadline, 'Both environment pages must commit despite the optional detail throttle');
      await setTimeout(25);
      incidents = await committed();
    }
    assert.deepEqual(incidents, [
      ['production-only', 'production'],
      ['staging-only', 'staging'],
    ]);
    assert.deepEqual(
      lists.slice(0, 2).map(request => request.environment),
      ['production', 'staging'],
    );
    assert.ok(retryDeadline > 0);
    assert.ok(lists[1].at >= retryDeadline, 'The staging request must honor the shared quota deadline');
  } finally {
    await poll.stop();
  }
});

test('polls a healthy connection when an earlier poll claim fails', { timeout: 10000 }, async t => {
  const wire = await investigationWire();
  t.after(() => wire.close());
  const runtime = await investigationRuntime({ hybridSentry: true });
  t.after(() => runtime.close());
  const healthy = runtime.config.connections.find(connection => connection.provider === 'sentry')!;
  const broken = { ...healthy, id: 'unavailable-poll-claim' };
  const store = runtime.integration.store;
  await store.init([broken]);
  const row = (await store.storage.ops.findOne<{ data: Record<string, unknown> }>(tables.polls, { id: broken.id }))!;
  // A persisted checkpoint can be read by the scheduler but rejects when the
  // claim transaction tries to construct the polling window.
  await store.storage.ops.updateMany(
    tables.polls,
    { id: broken.id },
    { data: { ...row.data, catchUpThrough: 'invalid-date' } },
  );
  wire.handle(request => json(request.response, [issue('healthy-poll')]));
  const worker = new PollingWorker(store, { ...runtime.config, connections: [broken, healthy] }, providerRegistry(), {
    SENTRY_READ: 'fixture-scoped-token',
  });
  await worker.start();
  try {
    const deadline = Date.now() + 5000;
    while (!(await store.snapshot(healthy.id)).incidents.length) {
      assert.ok(Date.now() < deadline, 'The healthy connection must progress despite the earlier claim failure');
      await setTimeout(25);
    }
    assert.equal((await store.snapshot(broken.id)).incidents.length, 0);
  } finally {
    await worker.stop();
  }
});

const backends = ['libsql', ...(process.env.GOVERNANCE_TEST_POSTGRES_URL ? ['postgres'] : [])] as (
  | 'libsql'
  | 'postgres'
)[];
const require = createRequire(import.meta.url);
type StoredIssueAction = { id: string; incident: string | null; data: IssueAction };
async function fixture(
  backend: 'libsql' | 'postgres',
  t: any,
  hybridSentry = false,
  transition?: NonNullable<Parameters<typeof investigationRuntime>[0]>['transition'],
) {
  const wire = await investigationWire();
  let closeRuntime: (() => Promise<void>) | undefined;
  t.after(async () => {
    try {
      await closeRuntime?.();
    } finally {
      await wire.close();
    }
  });
  const runtime = await investigationRuntime({ backend, reconciliation: true, hybridSentry, transition });
  closeRuntime = () => runtime.close();
  const receiver = await runtime.sentryReceiver();
  const issues = new Map<string, ReturnType<typeof issue>>();
  const mutations: string[] = [];
  let fault = (_request: WireRequest, _id: string): boolean => false;
  wire.handle(request => {
    if (request.url.hostname === 'api.github.com') return repositoryResponse(request);
    if (
      request.authorization === 'Bearer fixture-scoped-token' &&
      request.url.pathname === '/api/0/organizations/checkout/issues/'
    ) {
      assert.deepEqual(request.url.searchParams.getAll('environment'), ['production']);
      json(
        request.response,
        [...issues.values()].map(current => ({ ...current, firstSeen: current.lastSeen, count: '1' })),
      );
      return;
    }
    if (hybridSentry && request.authorization === 'Bearer fixture-scoped-token') assert.equal(request.method, 'GET');
    else assert.equal(request.authorization, 'Bearer fixture-write-token');
    const id =
      request.method === 'PUT'
        ? request.url.searchParams.get('id')!
        : request.url.pathname.split('/').filter(Boolean).at(-1)!;
    const current = issues.get(id);
    assert.ok(current, 'Only exact recorded issue IDs cross the provider boundary');
    if (fault(request, id)) return;
    if (request.method === 'PUT') {
      assert.equal(request.url.pathname, '/api/0/projects/checkout/checkout/issues/');
      assert.deepEqual(request.url.searchParams.getAll('id'), [id]);
      current.status = request.body.status;
      Object.assign(current, { substatus: request.body.substatus, statusDetails: request.body.statusDetails });
      mutations.push(id);
      json(request.response, []);
    } else {
      assert.equal(request.url.pathname, `/api/0/organizations/checkout/issues/${id}/`);
      json(request.response, current);
    }
  });
  const worker = (registry = providerRegistry()) =>
    new ReconciliationWorker(
      runtime.integration.store,
      runtime.config,
      registry,
      { SENTRY_WRITE: 'fixture-write-token' },
      runtime.ctx,
    );
  async function deliver(id: string, classification = 'confirmed_defect') {
    const snapshot = issue(id);
    issues.set(id, snapshot);
    assert.equal(
      (
        await receiver.send(
          { installation: { uuid: 'installation' }, action: 'created', data: { issue: snapshot } },
          randomUUID(),
        )
      ).status,
      202,
    );
    return investigate(classification);
  }
  async function investigate(classification = 'confirmed_defect') {
    const admitted = await runtime.forward(receiver.connection);
    await runtime.worker().tick();
    const binding = await runtime.integration.store.cardBinding(admitted.incidentId);
    assert.ok(binding);
    const card = await runtime.ctx.runtime!.workItems.get({ orgId: 'local', id: binding.cardId });
    assert.ok(card);
    const bound = await runtime.bind(card);
    const evidence = await bound.call('observability_evidence', { kind: 'summary' });
    const citations = [evidence.citation];
    if (classification === 'confirmed_defect')
      citations.push((await bound.call('observability_repository', { path: 'checkout.cjs' })).citation);
    await bound.call('observability_record_investigation', {
      classification,
      findings:
        classification === 'confirmed_defect'
          ? 'The valid quantity is rejected; the same repair covers the recorded group.'
          : 'The cited behavior is expected and needs no remediation.',
      uncertainty: 'Reviewed against the scoped application evidence.',
      citations,
    });
    const incident = await runtime.integration.store.incident(admitted.incidentId);
    assert.ok(incident);
    return {
      id: incident.signal.incidentId,
      incidentId: incident.id,
      cardId: card.id,
      version: incident.version,
      bound,
    };
  }
  async function prepareResolution(group: Awaited<ReturnType<typeof deliver>>[]) {
    const source = group[0]!;
    assert.equal((await runtime.move(source.cardId, 'closed')).status, 'accepted');
    const card = await runtime.ctx.runtime!.workItems.get({ orgId: 'local', id: source.cardId });
    assert.ok(card);
    return {
      orgId: 'local',
      factoryProjectId: runtime.project.id,
      workItemId: card.id,
      expectedRevision: card.revision,
      ingressId: randomUUID(),
      actor: { type: 'human' as const, id: 'local' },
      disposition: 'resolved' as const,
      rationale: 'A person reviewed the shared repair and confirmed recovery for these exact linked issues.',
      members: group.map(({ incidentId, cardId, version }) => ({ incidentId, cardId, version })),
    };
  }
  async function resolve(group: Awaited<ReturnType<typeof deliver>>[]) {
    const input = await prepareResolution(group);
    assert.equal((await runtime.integration.governance.requestDisposition(input)).status, 'accepted');
  }
  async function actions() {
    const snapshot = await runtime.integration.store.snapshot(receiver.connection.id);
    return (snapshot.issueActions as { data: IssueAction }[]).map(row => row.data);
  }
  return {
    runtime,
    wire,
    receiver,
    issues,
    mutations,
    worker,
    deliver,
    investigate,
    prepareResolution,
    resolve,
    actions,
    fault(fn: typeof fault) {
      fault = fn;
    },
  };
}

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
        const start = performance.now();
        const control = f.issues.get('similar-control')!;
        assert.equal(
          (
            await f.receiver.send(
              { installation: { uuid: 'installation' }, action: 'updated', data: { issue: control } },
              randomUUID(),
            )
          ).status,
          202,
        );
        assert.ok(performance.now() - start < 1000, 'A slow provider read must not hold the webhook receipt lock');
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
      if (held || request.method !== 'GET') return false;
      held = true;
      hold({ request, id });
      return true;
    });
    await worker.start();
    t.after(() => worker.stop());
    const { request, id } = await Promise.race([
      reading,
      setTimeout(5000, undefined, { ref: false, signal: t.signal }).then(() =>
        assert.fail('Expected a scheduled provider read'),
      ),
    ]);
    const stopped = worker.stop();
    json(request.response, f.issues.get(id));
    await stopped;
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

test('event_only_reconciliation_preserves_real_recurrences', { timeout: 120000 }, async t => {
  for (const backend of backends)
    await t.test(backend, async subtest => {
      const f = await fixture(backend, subtest);
      const deliverEvent = async (id: string, eventId: string, datetime: string) =>
        f.receiver.send(
          {
            installation: { uuid: 'installation' },
            action: 'triggered',
            data: {
              event: {
                issue_id: id,
                event_id: eventId,
                project: 'checkout',
                environment: 'production',
                title: 'Checkout application exception',
                datetime,
              },
            },
          },
          randomUUID(),
          'event_alert',
        );
      const members = [];
      const concurrentRecurrences = ['during-write', 'during-lost-ack', 'during-lost-ack-with-webhook'];
      for (const id of [
        'event-only',
        'distinct-recurrence',
        'unknown-history',
        'already-resolved-after-recurrence',
        ...concurrentRecurrences,
      ]) {
        const snapshot = issue(id, { count: id === 'unknown-history' ? '3' : '2' });
        f.issues.set(id, snapshot);
        assert.equal(
          (await deliverEvent(id, `${id}-first`, new Date(Date.parse(snapshot.lastSeen) - 1000).toISOString())).body
            .duplicate,
          false,
        );
        assert.equal((await deliverEvent(id, `${id}-second`, snapshot.lastSeen)).body.duplicate, false);
        assert.equal((await deliverEvent(id, `${id}-second`, snapshot.lastSeen)).body.duplicate, true);
        members.push(await f.investigate());
      }
      await f.resolve(members);
      assert.ok(
        (await f.actions()).every(action => action.baseline.count === 1 && action.baseline.eventCountLowerBound === 2),
      );
      const recurrent = f.issues.get('distinct-recurrence')!;
      recurrent.count = '3';
      assert.equal((await deliverEvent(recurrent.id, 'third-event-at-the-same-time', recurrent.lastSeen)).status, 202);
      const resolvedLater = f.issues.get('already-resolved-after-recurrence')!;
      resolvedLater.status = 'resolved';
      resolvedLater.count = '3';
      resolvedLater.lastSeen = new Date(Date.parse(resolvedLater.lastSeen) + 1000).toISOString();
      f.fault((request, id) => {
        if (request.method !== 'PUT' || !concurrentRecurrences.includes(id)) return false;
        const snapshot = f.issues.get(id)!;
        snapshot.status = 'resolved';
        snapshot.count = '3';
        f.mutations.push(id);
        if (id === 'during-write') json(request.response, []);
        else request.response.destroy();
        return true;
      });
      await f.worker().tick();
      const awaitingReadback = (await f.actions()).filter(action => action.issueId.startsWith('during-lost-ack'));
      assert.equal(awaitingReadback.length, 2);
      assert.ok(awaitingReadback.every(action => action.status === 'pending' && action.writeStartedAt));
      assert.equal(
        (
          await f.receiver.send(
            {
              installation: { uuid: 'installation' },
              action: 'resolved',
              data: { issue: f.issues.get('during-lost-ack-with-webhook') },
            },
            randomUUID(),
          )
        ).status,
        202,
      );
      const webhookOutcome = (await f.actions()).find(
        action => action.issueId === 'during-lost-ack-with-webhook',
      )!.status;
      await f.runtime.restartObservability();
      await setTimeout(2200);
      await f.worker().tick();
      const actions = await f.actions();
      const outcomes = Object.fromEntries(actions.map(action => [action.issueId, action.status]));
      assert.deepEqual(
        { ...outcomes, webhookOutcome },
        {
          'event-only': 'confirmed',
          'distinct-recurrence': 'retired',
          'unknown-history': 'blocked',
          'already-resolved-after-recurrence': 'retired',
          'during-write': 'retired',
          'during-lost-ack': 'retired',
          'during-lost-ack-with-webhook': 'retired',
          webhookOutcome: 'retired',
        },
      );
      for (const action of actions.filter(action => concurrentRecurrences.includes(action.issueId))) {
        assert.equal(action.baseline.issueCount, undefined);
        assert.equal(action.writeBaselineIssueCount, 2);
        assert.equal(f.issues.get(action.issueId)!.lastSeen, action.baseline.observedAt);
        if (action.issueId !== 'during-lost-ack-with-webhook') assert.equal(action.observed?.count, 3);
      }
      const initialMutations = ['event-only', ...concurrentRecurrences];
      assert.deepEqual(f.mutations.toSorted(), initialMutations.toSorted());
      await f.worker().tick();
      assert.deepEqual(f.mutations.toSorted(), initialMutations.toSorted());
      const original = members.find(member => member.id === recurrent.id)!;
      assert.ok((await f.runtime.integration.store.incident(original.incidentId))!.version > original.version);
      const later = await f.investigate();
      assert.equal(later.incidentId, original.incidentId);
      assert.ok(later.version > original.version);
      await f.resolve([later]);
      await f.worker().tick();
      assert.deepEqual(f.mutations.toSorted(), [...initialMutations, 'distinct-recurrence'].toSorted());
      assert.deepEqual(
        (await f.actions())
          .filter(action => action.incidentId === later.incidentId)
          .map(action => action.status)
          .sort(),
        ['confirmed', 'retired'],
      );
    });
});

test('issue_action_reads_are_bounded_by_incident', { timeout: 120000 }, async t => {
  for (const backend of backends)
    await t.test(backend, async subtest => {
      const f = await fixture(backend, subtest, true);
      const tracked = await f.deliver('tracked');
      await f.resolve([tracked]);
      let store = f.runtime.integration.store;
      const settings = f.receiver.connection;
      const connection = settings.id;
      const [action] = await f.actions();
      assert.ok(action);
      const currentCheckpoint = await store.queueMigration(connection, 'status');
      const legacyCheckpoint = { mode: 'indexed', table: 3, complete: true, checked: 0, repaired: 0 };
      const stored = (id: string) => store.storage.ops.findOne<StoredIssueAction>(tables.issueActions, { id });
      assert.equal(
        (await stored(action.id))!.incident,
        tracked.incidentId,
        'Disposition writes include the projection',
      );
      const historical = (id: string, incidentId = id): IssueAction => ({
        ...action,
        id,
        incidentId,
        status: 'confirmed',
      });
      await store.storage.withTransaction(async ops => {
        // The pre-upgrade process only wrote JSON, even for a previously indexed connection.
        for (let index = 0; index < 10000; index++) {
          const id = `${connection}-historical-${String(index).padStart(5, '0')}`;
          await ops.insertOne(tables.issueActions, { id, connection, data: historical(id) });
        }
        await ops.updateMany(tables.queueIndex, { id: connection }, { data: legacyCheckpoint });
      });
      const reads: { table: string; where: unknown; returned: number; limit?: number }[] = [];
      const observe = (ops: FactoryStorageOps) =>
        new Proxy(ops, {
          get(target, key) {
            if (key === 'findMany')
              return async (
                table: string,
                where: Parameters<FactoryStorageOps['findMany']>[1],
                options: Parameters<FactoryStorageOps['findMany']>[2],
              ) => {
                const rows = await target.findMany(table, where, options);
                reads.push({ table, where, returned: rows.length, limit: options?.limit });
                return rows;
              };
            const value = Reflect.get(target, key);
            return typeof value === 'function' ? value.bind(target) : value;
          },
        });
      const watch = (storage: FactoryStorage) => {
        const original = storage.withTransaction.bind(storage);
        storage.withTransaction = (fn, options) => original(ops => fn(observe(ops)), options);
      };
      const actionReads = () =>
        reads
          .splice(0)
          .filter(read => read.table === tables.issueActions)
          .map(({ where, returned }) => ({ where, returned }));
      const scopedRead = (incident: string, returned: number) => ({ where: { connection, incident }, returned });
      watch(store.storage);
      await assert.rejects(store.queueMigration(connection, 'activate'), /reconciliation/);
      // An older upgrade tool can preserve a version field it does not understand.
      await store.storage.ops.updateMany(
        tables.queueIndex,
        { id: connection },
        { data: { ...currentCheckpoint, ...legacyCheckpoint } },
      );
      await assert.rejects(store.queueMigration(connection, 'activate'), /reconciliation/);
      reads.length = 0;
      const preUpgrade = await f.receiver.send(
        { installation: { uuid: 'installation' }, action: 'created', data: { issue: issue('before-migration') } },
        randomUUID(),
      );
      assert.equal(preUpgrade.status, 202);
      assert.deepEqual(actionReads(), [{ where: { connection }, returned: 10001 }]);
      const checkpoint = await store.queueMigration(connection, 'backfill', 37);
      assert.ok(checkpoint.cursor);
      assert.equal(checkpoint.checked, 37);
      await f.runtime.restartObservability();
      store = f.runtime.integration.store;
      watch(store.storage);
      assert.deepEqual(await store.queueMigration(connection, 'status'), checkpoint);
      reads.length = 0;
      assert.ok(await store.claim(settings, 60000, 3));
      assert.ok(
        reads.some(
          read => read.table === tables.tasks && (read.where as { runnable?: boolean }).runnable && read.limit === 32,
        ),
        'Previously indexed task readers stay on the runnable index during migration',
      );
      const oldId = '0-' + connection;
      const mixedId = 'maintained-during-backfill-' + connection;
      await store.storage.ops.insertOne(tables.issueActions, { id: oldId, connection, data: historical(oldId) });
      await store.transaction(connection, ops =>
        ops.insertOne(tables.issueActions, { id: mixedId, connection, data: historical(mixedId) }),
      );
      await assert.rejects(
        store.transaction(connection, async ops => {
          await ops.updateMany(
            tables.issueActions,
            { id: mixedId },
            { data: historical(mixedId, 'rolled-back-incident') },
          );
          throw new Error('Abort issue action update');
        }),
        /Abort issue action update/,
      );
      assert.equal((await stored(mixedId))!.incident, mixedId);
      assert.equal((await stored(mixedId))!.data.incidentId, mixedId);
      const sweep = async () => {
        let progress;
        do {
          progress = await store.queueMigration(connection, 'backfill', 250);
        } while (!progress.complete);
        return progress;
      };
      await sweep();
      assert.equal((await stored(oldId))!.incident, null, 'The old writer inserted behind the checkpoint');
      await assert.rejects(store.queueMigration(connection, 'activate'), /reconciliation/);
      await store.queueMigration(connection, 'reconcile', 100, true);
      assert.ok((await sweep()).repaired >= 1);
      await store.queueMigration(connection, 'activate');
      assert.deepEqual((await stored(oldId))!.data, historical(oldId));
      assert.equal((await stored(oldId))!.incident, oldId);

      reads.length = 0;
      const snapshot = issue('unrelated');
      const receipt = await f.receiver.send(
        { installation: { uuid: 'installation' }, action: 'created', data: { issue: snapshot } },
        randomUUID(),
      );
      assert.equal(receipt.status, 202);
      assert.deepEqual(actionReads(), [scopedRead(receipt.body.incidentId, 0)]);
      f.issues.set(snapshot.id, snapshot);
      const poll = f.runtime.polling();
      await poll.start();
      try {
        const deadline = Date.now() + 10000;
        while (!(await store.pollSchedule(settings))?.pages) {
          assert.ok(Date.now() < deadline, 'The bounded Sentry page must commit');
          await setTimeout(25);
        }
      } finally {
        await poll.stop();
      }
      assert.deepEqual(actionReads(), [scopedRead(tracked.incidentId, 1), scopedRead(receipt.body.incidentId, 0)]);
      const list = f.wire.requests.filter(request => request.url.pathname === '/api/0/organizations/checkout/issues/');
      assert.equal(list.length, 1);
      assert.equal(list[0]!.url.searchParams.get('limit'), String(settings.polling!.pageSize));
      await f.worker().tick();
      assert.ok(
        reads.some(
          read =>
            read.table === tables.issueActions && (read.where as { runnable?: boolean }).runnable && read.limit === 32,
        ),
        'Only a bounded page of pending actions should reach the worker',
      );
      const emptyConnections = f.runtime.config.connections
        .filter(candidate => candidate.id !== connection)
        .map(candidate => ({ where: { connection: candidate.id, runnable: true }, returned: 0 }));
      assert.deepEqual(actionReads(), [
        ...emptyConnections,
        { where: { connection, runnable: true }, returned: 1 },
        scopedRead(tracked.incidentId, 1),
        scopedRead(tracked.incidentId, 1),
        scopedRead(tracked.incidentId, 1),
      ]);
      assert.deepEqual(f.mutations, ['tracked']);
      assert.equal((await stored(action.id))!.data.status, 'confirmed');
      assert.deepEqual((await stored(oldId))!.data, historical(oldId));

      const lookup = `SELECT * FROM ${tables.issueActions} WHERE connection = `;
      const index = `${tables.issueActions}_connection_incident`;
      if (backend === 'libsql') {
        const client = require('@libsql/client').createClient({ url: `file:${join(f.runtime.root, 'factory.db')}` });
        try {
          const plan = await client.execute({
            sql: `EXPLAIN QUERY PLAN ${lookup}? AND incident = ?`,
            args: [connection, tracked.incidentId],
          });
          assert.match(JSON.stringify(plan.rows), new RegExp(`${index} \\(connection=\\? AND incident=\\?\\)`));
        } finally {
          client.close();
        }
      } else {
        const client = new (require('pg').Client)({ connectionString: process.env.GOVERNANCE_TEST_POSTGRES_URL });
        await client.connect();
        try {
          await client.query(`ANALYZE ${tables.issueActions}`);
          const plan = await client.query(`EXPLAIN (ANALYZE, FORMAT JSON) ${lookup}$1 AND incident = $2`, [
            connection,
            tracked.incidentId,
          ]);
          const scan = plan.rows[0]['QUERY PLAN'][0].Plan;
          assert.equal(scan['Index Name'], index);
          assert.match(scan['Index Cond'], /connection.*AND.*incident/);
          assert.equal(scan['Actual Rows'], 1);
        } finally {
          await client.end();
        }
      }

      await store.queueMigration(connection, 'rollback');
      await assert.rejects(store.queueMigration(connection, 'activate'), /reconciliation/);
      const rollbackId = 'old-writer-after-rollback-' + connection;
      await store.storage.ops.insertOne(tables.issueActions, {
        id: rollbackId,
        connection,
        data: { ...action, id: rollbackId },
      });
      const recurrence = issue('tracked', {
        count: '8',
        lastSeen: new Date(Date.parse(action.baseline.observedAt) + 1000).toISOString(),
      });
      reads.length = 0;
      const delivered = await f.receiver.send(
        { installation: { uuid: 'installation' }, action: 'reopened', data: { issue: recurrence } },
        randomUUID(),
      );
      assert.equal(delivered.status, 202);
      assert.deepEqual(actionReads(), [{ where: { connection }, returned: 10004 }]);
      assert.equal((await stored(rollbackId))!.data.status, 'retired');
      assert.equal((await stored(action.id))!.data.status, 'retired');
      assert.deepEqual((await stored(oldId))!.data, historical(oldId));
      subtest.diagnostic(
        `10,000 historical actions. Rows returned per request after activation: receipt 0, poll [1, 0], supersession [1, 1]. Native lookup used ${index}.`,
      );
    });
});

for (const backend of backends)
  test(`${backend} reconcile polled Sentry issues using their issue-wide observation`, { timeout: 120000 }, async t => {
    const f = await fixture(backend, t, true);
    const ids = [
      'older-other-environment',
      'newer-event',
      'same-second-event',
      'legacy-baseline',
      'legacy-matched',
      'unreadable-detail',
    ];
    for (const id of ids)
      f.issues.set(
        id,
        issue(id, {
          firstSeen: '2025-01-01T00:00:00Z',
          count: ['unreadable-detail', 'legacy-matched'].includes(id) ? '1' : '2',
        }),
      );
    f.fault((request, id) => {
      if (id !== 'unreadable-detail' || request.authorization !== 'Bearer fixture-scoped-token') return false;
      json(request.response, {}, {}, 404);
      return true;
    });
    const poll = new PollingWorker(f.runtime.integration.store, f.runtime.config, providerRegistry(), {
      SENTRY_READ: 'fixture-scoped-token',
    });
    await poll.start();
    try {
      const deadline = Date.now() + 10000;
      while (!(await f.runtime.integration.store.pollSchedule(f.receiver.connection))?.pages) {
        assert.ok(Date.now() < deadline, 'The scoped polling page must commit');
        await setTimeout(25);
      }
    } finally {
      await poll.stop();
    }
    const unchanged = f.issues.get('older-other-environment')!;
    assert.equal(
      (
        await f.receiver.send(
          {
            installation: { uuid: 'installation' },
            action: 'triggered',
            data: {
              event: {
                issue_id: unchanged.id,
                event_id: 'signed-observation-of-the-polled-issue',
                project: 'checkout',
                environment: unchanged.environment,
                title: unchanged.title,
                datetime: unchanged.lastSeen,
              },
            },
          },
          randomUUID(),
          'event_alert',
        )
      ).status,
      202,
    );
    const members = [];
    for (let index = 0; index < ids.length; index++) members.push(await f.investigate());
    await f.resolve(members);
    for (const action of await f.actions()) {
      assert.equal(action.baseline.count, 1);
      assert.equal(
        action.baseline.issueCount,
        action.issueId === 'unreadable-detail' ? undefined : action.issueId === 'legacy-matched' ? 1 : 2,
      );
      if (action.issueId === 'older-other-environment') assert.equal(action.baseline.eventCountLowerBound, 1);
    }
    for (const legacy of (await f.actions()).filter(action => action.issueId.startsWith('legacy-'))) {
      delete legacy.baseline.issueCount;
      delete legacy.baseline.countMode;
      delete legacy.baseline.eventCountLowerBound;
      await f.runtime.integration.store.storage.ops.updateMany(
        tables.issueActions,
        { id: legacy.id },
        { data: legacy },
      );
    }
    const newer = f.issues.get('newer-event')!;
    newer.lastSeen = new Date(Date.parse(newer.lastSeen) + 1000).toISOString();
    f.issues.get('same-second-event')!.count = '3';
    // An issue webhook carries the global total for the same polled incident.
    assert.equal(
      (
        await f.receiver.send(
          { installation: { uuid: 'installation' }, action: 'updated', data: { issue: unchanged } },
          randomUUID(),
        )
      ).status,
      202,
    );
    await f.worker().tick();
    await f.worker().tick();
    const statuses = Object.fromEntries((await f.actions()).map(action => [action.issueId, action.status]));
    assert.deepEqual(statuses, {
      'older-other-environment': 'confirmed',
      'newer-event': 'retired',
      'same-second-event': 'retired',
      'legacy-baseline': 'blocked',
      'legacy-matched': 'confirmed',
      'unreadable-detail': 'blocked',
    });
    assert.deepEqual(f.mutations.toSorted(), ['legacy-matched', 'older-other-environment']);
  });

test('same_release_recurrence_reopens_card_after_action_retirement', { timeout: 60000 }, async t => {
  for (const backend of backends) await t.test(backend, terminalRecurrence(false, backend));
});

test('archive_only_final_no_remediation', { timeout: 120000 }, async t => {
  for (const backend of backends)
    await t.test(backend, async subtest => {
      const f = await fixture(backend, subtest);
      const expected = await f.deliver('expected-behavior', 'expected_behavior');
      const waiting = await f.deliver('awaiting-evidence', 'insufficient_evidence');
      await assert.rejects(
        waiting.bound.call('observability_finalize_no_remediation', { rationale: 'Evidence is incomplete' }),
        /final no-remediation/,
      );
      assert.equal((await f.runtime.move(waiting.cardId, 'closed')).status, 'accepted');
      assert.equal(
        (
          await expected.bound.call('observability_finalize_no_remediation', {
            rationale: 'The cited behavior is intentional and requires no change.',
          })
        ).status,
        'accepted',
      );
      await f.worker().tick();
      assert.equal(f.issues.get(expected.id)!.status, 'ignored');
      assert.equal((f.issues.get(expected.id) as any).substatus, 'archived_forever');
      assert.equal(f.issues.get(waiting.id)!.status, 'unresolved');
      const records = await f.actions();
      assert.equal(records.length, 1);
      assert.equal(records[0]!.status, 'confirmed');
      const snapshot = await f.runtime.integration.store.snapshot(f.receiver.connection.id);
      assert.equal(
        (snapshot.dispositions[0] as any).data.rationale,
        'The cited behavior is intentional and requires no change.',
      );
      assert.ok(await f.runtime.integration.store.investigation(expected.incidentId));
    });
});

test('recover_partial_group_without_stale_closure', { timeout: 120000 }, async t => {
  for (const backend of backends)
    await t.test(backend, async subtest => {
      const f = await fixture(backend, subtest);
      const group = [];
      for (const id of ['normal', 'lost-ack', 'throttled', 'denied', 'reopened', 'webhook-ack'])
        group.push(await f.deliver(id));
      await f.resolve(group);
      let throttle = true;
      let lost = true;
      let webhookLost = true;
      f.fault((request, id) => {
        if (id === 'denied') {
          json(request.response, { detail: 'denied' }, {}, 403);
          return true;
        }
        if (id === 'throttled' && throttle) {
          request.response.writeHead(429, { 'Retry-After': '1' });
          request.response.end('{}');
          return true;
        }
        if (((id === 'lost-ack' && lost) || (id === 'webhook-ack' && webhookLost)) && request.method === 'PUT') {
          if (id === 'webhook-ack') webhookLost = false;
          else lost = false;
          f.issues.get(id)!.status = 'resolved';
          f.mutations.push(id);
          request.response.destroy();
          return true;
        }
        return false;
      });
      await f.worker().tick();
      let records = await f.actions();
      assert.equal(records.find(action => action.issueId === 'denied')!.status, 'blocked');
      assert.equal(records.find(action => action.issueId === 'lost-ack')!.status, 'pending');
      assert.equal(records.find(action => action.issueId === 'throttled')!.status, 'pending');
      const confirmation = {
        installation: { uuid: 'installation' },
        action: 'resolved',
        data: { issue: f.issues.get('webhook-ack') },
      };
      const delivery = randomUUID();
      assert.equal((await f.receiver.send(confirmation, delivery)).status, 202);
      assert.equal((await f.receiver.send(confirmation, delivery)).body.duplicate, true);
      assert.equal((await f.actions()).find(action => action.issueId === 'webhook-ack')!.status, 'confirmed');
      const reopened = f.issues.get('reopened')!;
      reopened.status = 'unresolved';
      reopened.lastSeen = new Date().toISOString();
      reopened.count = '8';
      assert.equal(
        (
          await f.receiver.send(
            { installation: { uuid: 'installation' }, action: 'reopened', data: { issue: reopened } },
            randomUUID(),
          )
        ).status,
        202,
      );
      const oldConfirmation = {
        ...reopened,
        status: 'resolved',
        count: '7',
        lastSeen: records.find(action => action.issueId === 'reopened')!.baseline.observedAt,
      };
      assert.equal(
        (
          await f.receiver.send(
            { installation: { uuid: 'installation' }, action: 'resolved', data: { issue: oldConfirmation } },
            randomUUID(),
          )
        ).status,
        202,
      );
      throttle = false;
      await setTimeout(2200);
      await f.worker().tick();
      records = await f.actions();
      assert.equal(records.find(action => action.issueId === 'lost-ack')!.status, 'confirmed');
      assert.equal(records.find(action => action.issueId === 'throttled')!.status, 'confirmed');
      assert.equal(records.find(action => action.issueId === 'reopened')!.status, 'retired');
      assert.equal(f.issues.get('reopened')!.status, 'unresolved');
      assert.equal(f.mutations.filter(id => id === 'lost-ack').length, 1);
      await f.runtime.forward(f.receiver.connection);
      await f.runtime.worker().tick();
      const recurrent = await f.runtime.ctx.runtime!.workItems.get({
        orgId: 'local',
        id: group.find(member => member.id === 'reopened')!.cardId,
      });
      assert.equal(recurrent?.stages[0], 'investigating', 'A later recurrence returns through ordinary intake');
      const ambiguous = await f.deliver('manual-reopening');
      await f.resolve([ambiguous]);
      f.fault((request, id) => {
        if (id === ambiguous.id && request.method === 'PUT') {
          // The provider applied the write, then a person reopened without a new
          // event. The unchanged lastSeen/count cannot distinguish those states.
          f.mutations.push(id);
          request.response.destroy();
          return true;
        }
        return false;
      });
      await f.worker().tick();
      await setTimeout(2200);
      await f.worker().tick();
      assert.equal((await f.actions()).find(action => action.issueId === ambiguous.id)!.status, 'blocked');
      assert.equal(f.mutations.filter(id => id === ambiguous.id).length, 1);
      f.fault(() => false);
      const older = await f.deliver('older-accepted');
      const linked = await f.deliver('linked-rejected');
      await f.resolve([older, linked]);
      assert.equal((await f.runtime.move(linked.cardId, 'closed')).status, 'accepted');
      const card = await f.runtime.ctx.runtime!.workItems.get({ orgId: 'local', id: linked.cardId });
      assert.ok(card);
      await f.runtime.factory.upsertBoard(
        {
          ...observabilityBoard,
          phases: observabilityBoard.phases.map(phase =>
            phase.key === 'closed' ? { ...phase, nextPhases: [] } : phase,
          ),
        },
        { projects: [{ orgId: 'local', factoryProjectId: f.runtime.project.id }] },
      );
      const rejected = await f.runtime.integration.governance.requestDisposition({
        orgId: 'local',
        factoryProjectId: f.runtime.project.id,
        workItemId: card.id,
        expectedRevision: card.revision,
        ingressId: randomUUID(),
        actor: { type: 'human', id: 'local' },
        disposition: 'resolved',
        rationale: 'Another final intent that the current board refuses.',
        members: [{ incidentId: linked.incidentId, cardId: linked.cardId, version: linked.version }],
      });
      assert.equal(rejected.status, 'rejected');
      await f.runtime.factory.upsertBoard(observabilityBoard, {
        projects: [{ orgId: 'local', factoryProjectId: f.runtime.project.id }],
      });
      await f.worker().tick();
      assert.equal(
        f.issues.get(linked.id)!.status,
        'resolved',
        'A newer rejected intent must not retire accepted work',
      );
      assert.equal(
        (await f.actions()).filter(action => action.issueId === linked.id && action.status === 'confirmed').length,
        1,
      );
      assert.equal(
        (await f.actions()).filter(action => action.issueId === linked.id && action.status === 'blocked').length,
        1,
      );
      const unsupported = await f.deliver('read-only-provider');
      await f.resolve([unsupported]);
      const registry = providerRegistry();
      registry.set('sentry', {
        ...registry.get('sentry')!,
        capabilities: { webhook: true, polling: true, evidence: true },
      });
      await f.worker(registry).tick();
      assert.equal((await f.actions()).find(action => action.issueId === unsupported.id)!.status, 'blocked');
    });
});

test('verify_archive_policy_after_lost_ack_webhook', { timeout: 120000 }, async t => {
  for (const backend of backends)
    await t.test(backend, async subtest => {
      const f = await fixture(backend, subtest);
      const group = [];
      for (const id of ['archive-matched', 'archive-mismatched', 'archive-reopened']) {
        const linked = await f.deliver(id, 'expected_behavior');
        group.push(linked);
        assert.equal(
          (
            await linked.bound.call('observability_finalize_no_remediation', {
              rationale: 'The reviewed behavior needs no remediation and can be archived indefinitely.',
            })
          ).status,
          'accepted',
        );
      }
      f.fault((request, id) => {
        if (request.method !== 'PUT') return false;
        const snapshot = f.issues.get(id)!;
        snapshot.status = 'ignored';
        Object.assign(snapshot, {
          substatus: id === 'archive-mismatched' ? 'archived_until_condition_met' : 'archived_forever',
          statusDetails: id === 'archive-mismatched' ? { ignoreDuration: 60 } : {},
        });
        f.mutations.push(id);
        request.response.destroy();
        return true;
      });
      await f.worker().tick();
      for (const linked of group) {
        const action = (await f.actions()).find(action => action.issueId === linked.id)!;
        assert.equal(action.status, 'pending');
        assert.equal(action.attempts, 1);
        assert.ok(action.writeStartedAt);
        const confirmation = {
          installation: { uuid: 'installation' },
          action: 'ignored',
          data: { issue: f.issues.get(linked.id) },
        };
        const delivery = randomUUID();
        assert.equal((await f.receiver.send(confirmation, delivery)).status, 202);
        assert.equal((await f.receiver.send(confirmation, delivery)).body.duplicate, true);
        assert.equal((await f.actions()).find(action => action.issueId === linked.id)!.status, 'pending');
        assert.equal(
          (await f.runtime.integration.store.incident(linked.incidentId))!.version,
          linked.version,
          'A status acknowledgement must preserve authority for the pending policy readback',
        );
      }
      const reopened = f.issues.get('archive-reopened')!;
      const baseline = Date.parse(reopened.lastSeen);
      reopened.status = 'unresolved';
      reopened.lastSeen = new Date(baseline + 1000).toISOString();
      reopened.count = '8';
      assert.equal(
        (
          await f.receiver.send(
            { installation: { uuid: 'installation' }, action: 'reopened', data: { issue: reopened } },
            randomUUID(),
          )
        ).status,
        202,
      );
      assert.equal(
        (
          await f.receiver.send(
            {
              installation: { uuid: 'installation' },
              action: 'ignored',
              data: {
                issue: { ...reopened, status: 'ignored', count: '7', lastSeen: new Date(baseline + 1).toISOString() },
              },
            },
            randomUUID(),
          )
        ).status,
        202,
      );
      const reads = () =>
        f.wire.requests.filter(request => request.method === 'GET' && request.url.hostname === 'de.sentry.io').length;
      const readsBeforeRecovery = reads();
      await setTimeout(2200);
      await f.worker().tick();
      assert.equal(
        reads() - readsBeforeRecovery,
        2,
        'Pending archives require real Sentry readback; a reopened action stays retired',
      );
      const records = await f.actions();
      const matched = records.find(action => action.issueId === 'archive-matched')!;
      const mismatched = records.find(action => action.issueId === 'archive-mismatched')!;
      assert.equal(matched.status, 'confirmed');
      assert.equal(matched.observed?.substatus, 'archived_forever');
      assert.equal(mismatched.status, 'blocked');
      assert.equal(mismatched.observed?.substatus, 'archived_until_condition_met');
      assert.equal(mismatched.observed?.ignoreDuration, 60);
      assert.equal(records.find(action => action.issueId === 'archive-reopened')!.status, 'retired');
      assert.equal(reopened.status, 'unresolved');
      for (const linked of group) assert.equal(f.mutations.filter(id => id === linked.id).length, 1);
      for (const terminal of [matched, mismatched]) {
        const snapshot = f.issues.get(terminal.issueId)!;
        assert.equal(
          (
            await f.receiver.send(
              {
                installation: { uuid: 'installation' },
                action: 'ignored',
                data: { issue: { ...snapshot, lastSeen: new Date(Date.parse(snapshot.lastSeen) + 2).toISOString() } },
              },
              randomUUID(),
            )
          ).status,
          202,
        );
        assert.deepEqual(
          (await f.actions()).find(action => action.id === terminal.id),
          terminal,
          'Later status acknowledgements preserve confirmed and blocked audit records',
        );
      }
    });
});
