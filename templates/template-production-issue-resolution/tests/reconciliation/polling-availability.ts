import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setTimeout } from 'node:timers/promises';
import { tables } from '../../src/core/contracts/intake-collection-contracts.ts';
import type { Incident } from '../../src/core/contracts/intake-storage-contracts.ts';
import { providerRegistry } from '../../src/extensions/observability/providers/index.ts';
import { PollingWorker } from '../../src/extensions/observability/workers/polling-worker.ts';
import { investigationRuntime } from '../helpers/investigation-runtime.ts';
import { investigationWire } from '../helpers/investigation-wire.ts';
import { issue, json } from '../helpers/sentry-server.ts';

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
      retryDeadline = Math.ceil(Date.now() / 1000) * 1000 + 3000;
      return json(
        request.response,
        {},
        { 'Retry-After': '1', 'X-Sentry-Rate-Limit-Reset': String(retryDeadline / 1000) },
        429,
      );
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
