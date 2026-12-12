import './helpers/investigation-environment.ts';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { setTimeout } from 'node:timers/promises';
import { investigationRuntime, investigationWire, type WireRequest } from './helpers/investigation-runtime.ts';
import { issue, json } from './helpers/sentry-server.ts';
import { ReconciliationWorker, type IssueAction } from '../src/extensions/observability/reconciliation.ts';
import { tables } from '../src/extensions/observability/storage.ts';
import { PollingWorker } from '../src/extensions/observability/polling.ts';
import { providerRegistry } from '../src/extensions/observability/providers/index.ts';
import { observabilityBoard } from '../src/configs/observability-board.ts';

const backends = ['libsql', ...(process.env.F4_TEST_POSTGRES_URL ? ['postgres'] : [])] as ('libsql' | 'postgres')[];
type Runtime = Awaited<ReturnType<typeof investigationRuntime>>;
async function fixture(backend: 'libsql' | 'postgres', t: any, hybridSentry = false) {
  const wire = await investigationWire();
  const runtime = await investigationRuntime({ backend, reconciliation: true, hybridSentry });
  t.after(async () => {
    await runtime.close();
    await wire.close();
  });
  const receiver = await runtime.sentryReceiver();
  const issues = new Map<string, ReturnType<typeof issue>>();
  const mutations: string[] = [];
  let fault = (_request: WireRequest, _id: string): boolean => false;
  wire.handle(request => {
    if (request.url.hostname === 'api.github.com') {
      json(request.response, {
        type: 'file',
        encoding: 'base64',
        size: 32,
        sha: 'head',
        content: Buffer.from('module.exports = count => count > 1;').toString('base64'),
      });
      return;
    }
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
  async function resolve(group: Awaited<ReturnType<typeof deliver>>[]) {
    const source = group[0]!;
    assert.equal((await runtime.move(source.cardId, 'closed')).status, 'accepted');
    const card = await runtime.ctx.runtime!.workItems.get({ orgId: 'local', id: source.cardId });
    assert.ok(card);
    const input = {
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
    assert.equal((await runtime.integration.governance.requestDisposition(input)).status, 'accepted');
    return input;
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
    resolve,
    actions,
    fault(fn: typeof fault) {
      fault = fn;
    },
  };
}

test('resolve_linked_issue_or_group', { timeout: 120000 }, async t => {
  for (const backend of backends)
    await t.test(backend, async subtest => {
      const f = await fixture(backend, subtest);
      const first = await f.deliver('repair-first');
      const second = await f.deliver('repair-second');
      await f.deliver('similar-control');
      const input = await f.resolve([first, second]);
      assert.equal((await f.runtime.integration.governance.requestDisposition(input)).status, 'accepted');
      const actionsBeforeReplay = await f.actions();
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
        'The same membership and actor are independent of array and object key order',
      );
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
        'A plain native move cannot invent a final decision',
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
      await reading;
      await f.worker().tick();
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
      json(held!.response, f.issues.get(first.id));
      await running;
      f.fault(() => false);
      assert.equal(f.issues.get(first.id)!.status, 'resolved');
      assert.equal(f.issues.get(second.id)!.status, 'resolved');
      assert.equal(f.issues.get('similar-control')!.status, 'unresolved');
      assert.deepEqual(new Set(f.mutations), new Set([first.id, second.id]));
      assert.ok(
        (await f.actions()).every(action => action.status === 'confirmed' && action.observed?.status === 'resolved'),
      );
    });
});

for (const backend of backends)
  test(`${backend} reconcile polled Sentry issues using their issue-wide observation`, { timeout: 120000 }, async t => {
    const f = await fixture(backend, t, true);
    const ids = ['older-other-environment', 'newer-event', 'same-second-event', 'legacy-baseline', 'unreadable-detail'];
    for (const id of ids) f.issues.set(id, issue(id, { firstSeen: '2025-01-01T00:00:00Z', count: '2' }));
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
    const members = [];
    for (let index = 0; index < ids.length; index++) members.push(await f.investigate());
    await f.resolve(members);
    for (const action of await f.actions()) {
      assert.equal(action.baseline.count, 1);
      assert.equal(action.baseline.issueCount, action.issueId === 'unreadable-detail' ? undefined : 2);
    }
    const legacy = (await f.actions()).find(action => action.issueId === 'legacy-baseline')!;
    delete legacy.baseline.issueCount;
    delete legacy.baseline.countMode;
    await f.runtime.integration.store.storage.ops.updateMany(tables.issueActions, { id: legacy.id }, { data: legacy });
    const newer = f.issues.get('newer-event')!;
    newer.lastSeen = new Date(Date.parse(newer.lastSeen) + 1000).toISOString();
    f.issues.get('same-second-event')!.count = '3';
    // An issue webhook carries the global total for the same polled incident.
    const unchanged = f.issues.get('older-other-environment')!;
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
      'unreadable-detail': 'blocked',
    });
    assert.deepEqual(f.mutations, ['older-other-environment']);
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
