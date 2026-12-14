import assert from 'node:assert/strict';
import { test } from 'node:test';
import { tables } from '../../src/core/contracts/intake-collection-contracts.ts';
import { createPretriageAgent } from '../../src/extensions/observability/pretriage-agent.ts';
import { PretriageWorker } from '../../src/extensions/observability/workers/pretriage-worker.ts';
import { buildIntents, report } from '../helpers/approval-scenario.ts';
import { backends } from '../helpers/investigation-backends.ts';
import { cleanupStack } from '../helpers/cleanup.ts';
import { fixtureModel, signal, until } from '../helpers/intake-runtime.ts';
import { investigationRuntime } from '../helpers/investigation-runtime.ts';
import { investigationWire, repositoryResponse } from '../helpers/investigation-wire.ts';
import { issue, json } from '../helpers/sentry-server.ts';

test('an approved session resumes with its elapsed-time reminder before the user signal', async t => {
  const { MessageList } = await import('@mastra/core/agent');
  const { createSignal } = await import('@mastra/core/signals');
  const { Memory } = await import('@mastra/memory');
  const { LibSQLStore } = await import('@mastra/libsql');
  const { preserveInputHistoryOrder } = await import('../../src/extensions/observability/thread-history.ts');
  const storage = new LibSQLStore({ id: 'history', url: ':memory:' });
  t.after(() => storage.close());
  const memory = new Memory({ storage, options: { semanticRecall: false } });
  const thread = await memory.createThread({ resourceId: 'shopping' });
  const scope = { threadId: thread.id, resourceId: 'shopping' };
  const list = new MessageList(scope);
  list.addSignal(createSignal({ type: 'user', id: 'resume', contents: 'Resume the approved work' }));
  list.addSignal(
    createSignal({
      type: 'reactive',
      id: 'gap',
      tagName: 'system-reminder',
      contents: 'Elapsed time',
      metadata: { precedesMessageId: 'resume' },
    }),
  );
  const expected = list.get.input.db().map(message => [message.id, message.createdAt.getTime()]);
  preserveInputHistoryOrder(list);
  const reply = {
    ...list.get.input.db()[1]!,
    id: 'reply',
    role: 'assistant' as const,
    createdAt: new Date(Date.now() + 10),
  };
  await memory.persistMessages([...list.clear.input.db(), reply], [reply.id]);
  const store = await storage.getStore('memory');
  const saved = await store!.listMessages({ threadId: thread.id, orderBy: { field: 'createdAt', direction: 'ASC' } });
  assert.deepEqual(
    saved.messages.map(m => m.id),
    ['gap', 'resume', 'reply'],
  );
  assert.deepEqual(
    saved.messages.slice(0, 2).map(m => [m.id, new Date(m.createdAt).getTime()]),
    expected,
  );
  assert.deepEqual(list.get.input.db(), []);
});

test('a superseded approval recovers on the original card after poll and webhook delivery', async t => {
  const wire = await investigationWire();
  let closeRuntime: (() => Promise<void>) | undefined;
  t.after(async () => {
    try {
      await closeRuntime?.();
    } finally {
      await wire.close();
    }
  });
  const runtime = await investigationRuntime({ hybridSentry: true, sentryRemediation: 'direct' });
  closeRuntime = () => runtime.close();
  const snapshot = issue('waiting-incident');
  wire.handle(request => {
    if (request.url.hostname === 'de.sentry.io') return json(request.response, [snapshot]);
    repositoryResponse(request);
  });
  const receiver = await runtime.sentryReceiver();
  const store = runtime.integration.store;
  const poll = runtime.polling();
  await poll.start();
  try {
    await until(
      () => store.pollSchedule(receiver.connection),
      value => Boolean(value?.watermark),
      'first poll',
    );
  } finally {
    await poll.stop();
  }
  const payload = { installation: { uuid: 'installation' }, action: 'updated', data: { issue: snapshot } };
  assert.equal((await receiver.send(payload, 'webhook')).status, 202);
  assert.equal((await receiver.send(payload, 'webhook')).body.duplicate, true);
  const { incidentId } = await runtime.forward(receiver.connection);
  await runtime.worker().tick();
  const id = (await store.cardBinding(incidentId))!.cardId;
  const card = () => runtime.ctx.runtime!.workItems.get({ orgId: 'local', id });
  const investigator = await runtime.bind((await card())!);
  await report(investigator);
  assert.equal((await runtime.move(id, 'awaiting-approval')).status, 'accepted');
  assert.equal((await runtime.move(id, 'investigating')).status, 'rejected');
  await runtime.ctx.runtime!.workItems.revokeRunBinding({
    orgId: 'local',
    factoryProjectId: runtime.project.id,
    bindingId: investigator.binding.id,
    revokedAt: new Date(),
  });
  await runtime.completeInvokedPhase();
  await receiver.send(
    { ...payload, data: { issue: { ...snapshot, title: 'New observed symptom', lastSeen: new Date().toISOString() } } },
    'changed',
  );
  await runtime.forward(receiver.connection);
  await runtime.worker().tick();
  assert.equal((await runtime.move(id, 'building')).status, 'rejected');
  assert.equal(
    (await runtime.move(id, 'investigating', { type: 'agent', bindingId: investigator.binding.id })).status,
    'rejected',
  );
  assert.equal((await runtime.move(id, 'investigating')).status, 'accepted');
  const fresh = await runtime.bind((await card())!);
  await report(fresh);
  assert.equal((await runtime.move(id, 'awaiting-approval')).status, 'accepted');
  await runtime.completeInvokedPhase();
  assert.equal((await runtime.move(id, 'building')).status, 'accepted');
  assert.equal((await buildIntents(store, incidentId))[0].version, (await store.incident(incidentId))!.version);
  const state = await store.snapshot(receiver.connection.id);
  assert.equal(state.incidents.length, 1);
  assert.equal(state.bindings.length, 1);
  assert.equal((await store.cardBinding(incidentId))!.cardId, id);
});

test('delivering an incident preserves earlier queued work and other projects’ pending decisions', async t => {
  for (const backend of backends)
    await t.test(backend, async subtest => {
      const cleanup = cleanupStack(subtest);
      const runtime = await investigationRuntime({ backend });
      cleanup(() => runtime.close());
      const connection = runtime.config.connections.find(value => value.id.endsWith('-report-only'))!;
      const store = runtime.integration.store;
      const earlier = await store.receive(connection, connection.provider, 'earlier', signal('earlier'));
      const next = await runtime.deliver('next');
      assert.equal(next.incidentId, next.received.incidentId);
      assert.equal(next.card.externalSource?.externalId, next.received.incidentId);
      assert.equal((await runtime.forward(connection)).incidentId, earlier.incidentId);
      if (backend === 'postgres') {
        const other = await investigationRuntime({ backend });
        cleanup(() => other.close());
        const pending = await other.deliver('next');
        const decisions = () =>
          other.ctx.runtime!.workItems.listDeferredDecisions('local', other.project.id, {
            workItemId: pending.card.id,
          });
        const before = await decisions();
        assert.equal(before[0]?.status, 'pending');
        await runtime.completeInvokedPhase();
        assert.deepEqual(await decisions(), before);
        await other.completeInvokedPhase();
      }
    });
});

test('a connection claim failure isolates both workers and the original items recover', async t => {
  const cleanup = cleanupStack(t);
  const runtime = await investigationRuntime();
  cleanup(() => runtime.close());
  const model = await fixtureModel();
  cleanup(() => model.close());
  const settings = {
    ...runtime.config.pretriage,
    model: 'openai/gpt-5-mini',
    endpoint: model.endpoint,
    intervalMs: 50,
  };
  const store = runtime.integration.store;
  const triage = new PretriageWorker(
    store,
    { ...runtime.config, pretriage: settings },
    createPretriageAgent(settings, 'fixture-key'),
  );
  cleanup(() => triage.stop());
  const [first, second] = runtime.config.connections;
  const a = await store.receive(first, first.provider, 'first-receipt', signal('first-connection'));
  const b = await store.receive(second, second.provider, 'second-receipt', signal('second-connection'));
  const guard = (await runtime.storage.ops.findOne(tables.guards, { id: first.id }))!;
  await runtime.storage.ops.deleteMany(tables.guards, { id: first.id });
  const handoff = runtime.worker();
  await triage.start();
  const waitForCard = (id: string) =>
    until(
      async () => {
        await handoff.tick();
        return store.cardBinding(id);
      },
      Boolean,
      'handoff after pre-triage',
    );
  await waitForCard(b.incidentId);
  await until(
    async () => {
      await handoff.tick();
      return store.workerHealth.forConnection(first.id);
    },
    failures =>
      failures.length === 2 && failures.every(failure => failure.operation === 'claim' && failure.attempts >= 2),
    'both workers retry the unavailable connection',
  );
  assert.equal(await store.cardBinding(a.incidentId), undefined);
  await runtime.storage.ops.insertOne(tables.guards, guard);
  await waitForCard(a.incidentId);
  assert.deepEqual(store.workerHealth.forConnection(first.id), []);
  assert.equal(model.requests.length, 2);
  assert.equal((await store.snapshot(second.id)).bindings.length, 1);
});

test('a registered provider polls its own origin and supplies scoped evidence to the session', async t => {
  const { genericProvider } = await import('../../src/extensions/observability/providers/generic.ts');
  const wire = await investigationWire();
  let closeRuntime: (() => Promise<void>) | undefined;
  t.after(async () => {
    try {
      await closeRuntime?.();
    } finally {
      await wire.close();
    }
  });
  const origin = 'https://monitor.example.test';
  wire.handle(request => {
    assert.equal(request.url.origin, origin);
    assert.equal(request.authorization, 'Bearer fixture-scoped-token');
    if (request.url.pathname === '/issues') return json(request.response, [signal('fixture-exception')]);
    assert.equal(request.url.pathname, '/issues/fixture-exception');
    json(request.response, { title: 'Inventory unavailable' });
  });
  const runtime = await investigationRuntime({
    hybridSentry: true,
    monitor: {
      ...genericProvider,
      id: 'inventory-monitor',
      pollingOrigins: [origin],
      capabilities: { polling: true, evidence: true, webhook: true },
      async poll(request) {
        const response = await fetch(new URL('/issues', request.origin), {
          signal: request.signal,
          redirect: 'error',
          headers: { authorization: 'Bearer ' + request.token },
        });
        return { signals: await response.json() };
      },
      async readEvidence({ kind, incident, settings, signal }) {
        assert.equal(kind, 'issue');
        const url = new URL('/issues/' + encodeURIComponent(incident.signal.incidentId), settings!.origin);
        const response = await fetch(url, {
          signal,
          redirect: 'error',
          headers: { authorization: 'Bearer ' + settings!.token },
        });
        return {
          status: 'available',
          findings: [(await response.json()).title],
          uncertainty: 'Current provider observation',
        };
      },
    },
  });
  closeRuntime = () => runtime.close();
  const connection = runtime.config.connections.find(c => c.provider === 'inventory-monitor')!;
  const poll = runtime.polling();
  await poll.start();
  try {
    await until(
      () => runtime.integration.store.pollSchedule(connection),
      state => Boolean(state?.watermark),
      'custom poll',
    );
  } finally {
    await poll.stop();
  }
  const { incidentId } = await runtime.forward(connection);
  await runtime.worker().tick();
  const id = (await runtime.integration.store.cardBinding(incidentId))!.cardId;
  const card = (await runtime.ctx.runtime!.workItems.get({ orgId: 'local', id }))!;
  const session = await runtime.bind(card);
  const evidence = await session.call('observability_evidence', { kind: 'issue' });
  assert.equal(evidence.status, 'available');
  assert.deepEqual(evidence.findings, ['Inventory unavailable']);
  assert.equal(evidence.citation, `observability:${incidentId}:v1:issue`);
});
