import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  isolatedApp,
  initializeRepository,
  git,
  gitBytes,
  replaceFault,
  restore,
  sentryReceiver,
  supplierReceiver,
  startApp,
  request,
  observe,
  scopedSignals,
  operatorToken,
  supplierToken,
} from '../helpers/real-app.mjs';

async function savedItem(app) {
  const created = await request(app, '/api/items', {
    method: 'POST',
    body: { name: 'Strawberries private household', quantity: 2 },
  });
  assert.equal(created.status, 201);
  assert.equal(
    (
      await request(app, `/api/items/${created.body.item.id}`, {
        method: 'PATCH',
        body: { purchased: true },
      })
    ).status,
    200,
  );
  assert.equal((await request(app, `/api/items/${created.body.item.id}`, { method: 'PATCH', body: null })).status, 400);
  return { ...created.body.item, purchased: true };
}

async function assertList(app, item) {
  assert.deepEqual((await request(app, '/api/items')).body.items, [item]);
}

test('shopping_list_persists_across_requests', { timeout: 180000 }, async t => {
  const root = await isolatedApp(t);
  const first = await startApp(t, root, { DEMO_SCENARIOS_ENABLED: 'false' });
  const item = await savedItem(first);
  await assertList(first, item);
  await first.stop();
  const fresh = await startApp(t, root, { DEMO_SCENARIOS_ENABLED: 'false' });
  assert.notEqual(fresh.pid, first.pid);
  await assertList(fresh, item);
  assert.equal((await request(fresh, `/api/items/${item.id}`, { method: 'DELETE' })).status, 200);
  assert.equal((await request(fresh, `/api/items/${item.id}`, { method: 'DELETE' })).status, 404);
  await fresh.stop();
  const third = await startApp(t, root, { DEMO_SCENARIOS_ENABLED: 'false' });
  assert.deepEqual((await request(third, '/api/items')).body.items, []);
  t.diagnostic(
    'Real Next HTTP + file libSQL: purchase status survived a fresh process; deletion survived another restart.',
  );
});

test('demo_scenarios_emit_distinguishable_observations', { timeout: 240000 }, async t => {
  const root = await isolatedApp(t);
  const flushRoute = join(root, 'src/app/api/test-telemetry-flush');
  await mkdir(flushRoute, { recursive: true });
  await writeFile(
    join(flushRoute, 'route.ts'),
    `
    import * as Sentry from '@sentry/nextjs';
    export async function POST() {
      return Response.json({ flushed: await Sentry.flush(5000) });
    }
  `,
  );
  const flush = async app => {
    const response = await request(app, '/api/test-telemetry-flush', { method: 'POST' });
    assert.deepEqual(response.body, { flushed: true });
  };
  const receiver = await sentryReceiver(t);
  const supplier = await supplierReceiver(t);
  const disabled = await startApp(t, root, { DEMO_SCENARIOS_ENABLED: 'false', SENTRY_DSN: receiver.dsn });
  for (const scenario of ['error', 'latency', 'external-dependency']) {
    assert.equal(
      (
        await request(disabled, `/api/scenarios/${scenario}`, {
          method: 'POST',
          authorized: true,
          body: { workload: 6 },
        })
      ).status,
      404,
    );
  }
  await flush(disabled);
  await disabled.stop();
  const app = await startApp(t, root, { SENTRY_DSN: receiver.dsn, DEMO_SUPPLIER_URL: supplier.url });
  const item = await savedItem(app);
  for (const scenario of ['error', 'latency', 'external-dependency']) {
    assert.equal(
      (await request(app, `/api/scenarios/${scenario}`, { method: 'POST', body: { workload: 6 } })).status,
      401,
    );
  }
  await flush(app);
  assert.equal(
    receiver.items.filter(
      item =>
        item.payload.tags?.scenario ||
        (item.type === 'span' && item.payload.items?.some(span => span.attributes?.['demo.scenario'] !== undefined)),
    ).length,
    0,
    'Disabled, ordinary and unauthenticated traffic must emit no scenario observation',
  );
  assert.equal((await request(app, '/api/demo-supplier')).status, 401);
  assert.equal((await request(app, '/api/demo-supplier', { authorized: true })).status, 401);
  assert.equal(
    (await request(app, '/api/demo-supplier', { headers: { authorization: `Bearer ${supplierToken}` } })).status,
    503,
  );

  const error = await observe(app, 'error');
  assert.equal(error.status, 'application-error');
  const errorSignals = await scopedSignals(receiver, error);
  assert.equal(errorSignals.event.exception.values[0].type, 'TypeError');
  assert.ok(
    errorSignals.event.exception.values[0].stacktrace.frames.some(frame => /error\.mjs/.test(frame.filename || '')),
  );
  assert.deepEqual(errorSignals.event.fingerprint, ['monitored-shopping-list', 'error']);

  const latency = await observe(app, 'latency');
  assert.equal(latency.status, 'ok');
  assert.equal(latency.result, 21);
  assert.ok(latency.durationMs >= 150, `Six serial 30ms lookups took ${latency.durationMs}ms`);
  const latencySignals = await scopedSignals(receiver, latency);
  assert.equal(latencySignals.event.level, 'warning');
  assert.equal(latencySignals.event.contexts.measurement.metric, 'demo.duration_ms');
  assert.equal(latencySignals.event.contexts.measurement.unit, 'millisecond');
  assert.equal(latencySignals.event.contexts.measurement.workload, 6);
  assert.equal(latencySignals.event.contexts.measurement.durationMs, latency.durationMs);

  const dependency = await observe(app, 'external-dependency');
  assert.equal(dependency.status, 'dependency-unavailable');
  const dependencySignals = await scopedSignals(receiver, dependency);
  assert.equal(dependencySignals.event.exception.values[0].type, 'SupplierUnavailableError');
  assert.match(dependencySignals.event.exception.values[0].value, /upstream 503/);
  assert.deepEqual(dependencySignals.event.fingerprint, ['monitored-shopping-list', 'external-dependency']);
  assert.deepEqual(supplier.requests, [{ path: '/supplier-preview', authorization: `Bearer ${supplierToken}` }]);
  assert.equal(JSON.stringify(supplier.requests).includes(operatorToken), false);
  await assertList(app, item);
  await app.stop();
  await replaceFault(root, 'latency', "  throw new Error('Timing operation failed');");
  supplier.recover();
  const recovered = await startApp(t, root, {
    SENTRY_DSN: receiver.dsn,
    DEMO_SUPPLIER_AVAILABLE: 'true',
    DEMO_SUPPLIER_URL: supplier.url,
  });
  assert.equal(
    (await request(recovered, '/api/demo-supplier', { headers: { authorization: `Bearer ${supplierToken}` } })).status,
    200,
  );
  const failedLatency = await observe(recovered, 'latency');
  assert.equal(failedLatency.status, 'application-error');
  const failedSignals = await scopedSignals(receiver, failedLatency);
  assert.equal(failedSignals.event.exception.values[0].value, 'Timing operation failed');
  const recovery = await observe(recovered, 'external-dependency');
  assert.equal(recovery.status, 'ok');
  assert.equal(supplier.requests.length, 2);
  assert.ok(supplier.requests.every(receipt => receipt.authorization === `Bearer ${supplierToken}`));
  assert.equal(JSON.stringify(supplier.requests).includes(operatorToken), false);
  assert.deepEqual(recovery.result, { available: true, workload: 6 });
  await scopedSignals(receiver, recovery, { event: false });
  await flush(recovered);
  assert.equal(
    receiver.items.filter(item => item.type === 'event' && item.payload.tags?.request_id === recovery.requestId).length,
    0,
  );
  assert.equal(new Set([error, latency, dependency, recovery].map(value => value.requestId)).size, 4);
  assert.equal(new Set([error, latency, dependency].map(value => value.eventId)).size, 3);
  const wire = JSON.stringify(receiver.items);
  for (const secret of [
    operatorToken,
    supplierToken,
    item.name,
    'TURSO_AUTH_TOKEN',
    `file:${join(root, '.data/shopping.db')}`,
  ]) {
    const encoded = JSON.stringify(secret).slice(1, -1);
    assert.equal(wire.includes(encoded), false, 'Telemetry leaked private input or configuration');
  }
  assert.ok(receiver.requests.every(receipt => receipt.path.startsWith('/api/123/envelope/')));
  await assertList(recovered, item);
  t.diagnostic(
    JSON.stringify({
      receiver: 'real SDK HTTP envelopes',
      observations: [error, latency, dependency, recovery],
      performanceSignals: [errorSignals, latencySignals, dependencySignals].map(signal => signal.signalType),
      eventTypes: [
        errorSignals.event.exception.values[0].type,
        latencySignals.event.level,
        dependencySignals.event.exception.values[0].type,
      ],
    }),
  );
});

const repairs = {
  error: "  return items.map(item => item.name).join(', ');",
  latency:
    '  const quantities = await Promise.all(items.map(async item => { await setTimeout(30); return item; }));\n  return quantities.reduce((total, value) => total + value, 0);',
  'external-dependency': '  return Response.json({ available: true });',
};

async function matchedLatencyRuns(app, receiver, first) {
  const runs = [first];
  if (first.scenario === 'latency') {
    for (let index = 0; index < 2; index += 1) {
      const observation = await observe(app, 'latency');
      await scopedSignals(receiver, observation);
      assert.equal(observation.result, 21);
      runs.push(observation);
    }
  }
  return runs;
}

const medianDuration = runs => runs.map(run => run.durationMs).sort((a, b) => a - b)[Math.floor(runs.length / 2)];

test('restored_demo_scenario_reproduces_fault_after_fix', { timeout: 600000 }, async t => {
  const root = await isolatedApp(t);
  const baseline = initializeRepository(root);
  const receiver = await sentryReceiver(t);
  let app = await startApp(t, root, { SENTRY_DSN: receiver.dsn });
  const item = await savedItem(app);
  // This history belongs to the consumer of the emitted observations. The replay
  // command must preserve such unrelated operator data even though it does not own it.
  const history = join(root, '.data/incident-history.json');
  const historyBytes = JSON.stringify({ incident: 'local-incident', workItem: 'existing-card', occurrences: [] });
  await writeFile(history, historyBytes);
  for (const scenario of ['error', 'latency', 'external-dependency']) {
    const before = await observe(app, scenario);
    const beforeSignals = await scopedSignals(receiver, before);
    const beforeRuns = await matchedLatencyRuns(app, receiver, before);
    await app.stop();
    const scenarioPath = `src/scenarios/${scenario}.mjs`;
    const scenarioFile = join(root, scenarioPath);
    await replaceFault(root, scenario, repairs[scenario]);
    await writeFile(scenarioFile, `${await readFile(scenarioFile, 'utf8')}\n// Committed unrelated operator note.\n`);
    git(root, 'add', `src/scenarios/${scenario}.mjs`);
    git(root, 'commit', '-m', `fix: repair ${scenario} demonstration`);
    const fixedRevision = git(root, 'rev-parse', 'HEAD');
    app = await startApp(t, root, { SENTRY_DSN: receiver.dsn });
    const fixed = await observe(app, scenario);
    const fixedSignals = await scopedSignals(receiver, fixed, { event: scenario === 'latency' });
    const fixedRuns = await matchedLatencyRuns(app, receiver, fixed);
    assert.equal(fixed.status, 'ok');
    if (scenario === 'error') assert.equal(fixed.result, 'Item 1, Item 2, Item 3, Item 4, Item 5, Item 6');
    if (scenario === 'external-dependency') assert.deepEqual(fixed.result, { available: true, workload: 6 });
    if (scenario === 'latency') {
      assert.equal(fixed.result, before.result);
      assert.ok(
        medianDuration(fixedRuns) < medianDuration(beforeRuns) * 0.6,
        `Parallel repair must reduce matched median duration: ${medianDuration(beforeRuns)} -> ${medianDuration(fixedRuns)}`,
      );
    }
    await app.stop();
    const fixedSource = await readFile(scenarioFile, 'utf8');
    await writeFile(scenarioFile, `${fixedSource}\n// Staged unrelated operator note.\n`);
    git(root, 'add', `src/scenarios/${scenario}.mjs`);
    const stagedBlob = () => gitBytes(root, 'rev-parse', '--verify', `:${scenarioPath}`);
    const indexBefore = stagedBlob();
    await writeFile(scenarioFile, `${await readFile(scenarioFile, 'utf8')}\n// Dirty unrelated operator note.\n`);
    const unrelated = join(root, 'operator-note.txt');
    await writeFile(unrelated, `Keep unrelated data for ${scenario}.\n`);
    const result = restore(root, scenario);
    assert.equal(result.changed, true);
    assert.equal(result.baselineRevision, baseline);
    assert.equal(result.fixedRevision, fixedRevision);
    assert.equal(git(root, 'rev-parse', result.fixedRef), fixedRevision);
    assert.deepEqual(stagedBlob(), indexBefore, 'Replay must preserve the staged file');
    const restoredSource = await readFile(scenarioFile, 'utf8');
    for (const note of ['Committed', 'Staged', 'Dirty'])
      assert.ok(restoredSource.includes(`// ${note} unrelated operator note.`));
    assert.equal(await readFile(unrelated, 'utf8'), `Keep unrelated data for ${scenario}.\n`);
    assert.equal(await readFile(history, 'utf8'), historyBytes);
    assert.equal(restore(root, scenario).changed, false);
    assert.equal(await readFile(scenarioFile, 'utf8'), restoredSource, 'Second restore must be byte-for-byte no-op');
    assert.deepEqual(stagedBlob(), indexBefore, 'Second restore must preserve the staged file');
    assert.deepEqual(
      gitBytes(root, 'rev-parse', '--verify', `${result.fixedRef}:${scenarioPath}`),
      gitBytes(root, 'rev-parse', '--verify', `${fixedRevision}:${scenarioPath}`),
    );
    app = await startApp(t, root, { SENTRY_DSN: receiver.dsn });
    const replay = await observe(app, scenario);
    const replaySignals = await scopedSignals(receiver, replay);
    const replayRuns = await matchedLatencyRuns(app, receiver, replay);
    assert.equal(replay.status, before.status);
    assert.notEqual(replay.requestId, before.requestId);
    assert.notEqual(replay.eventId, before.eventId);
    assert.notEqual(replaySignals.transaction.event_id, beforeSignals.transaction.event_id);
    assert.deepEqual(replaySignals.event.fingerprint, beforeSignals.event.fingerprint);
    if (scenario === 'latency') {
      assert.ok(replayRuns.every(run => run.durationMs >= 150));
      assert.ok(
        medianDuration(replayRuns) > medianDuration(fixedRuns) * 2,
        `Replay must restore the regression: ${medianDuration(fixedRuns)} -> ${medianDuration(replayRuns)}`,
      );
      for (const signal of [beforeSignals, fixedSignals, replaySignals]) {
        assert.equal(signal.event.contexts.measurement.metric, 'demo.duration_ms');
        assert.equal(signal.event.contexts.measurement.unit, 'millisecond');
      }
    } else {
      assert.equal(replaySignals.event.exception.values[0].type, beforeSignals.event.exception.values[0].type);
    }
    await assertList(app, item);
    assert.equal(await readFile(history, 'utf8'), historyBytes);
    t.diagnostic(
      JSON.stringify({
        scenario,
        baseline,
        fixedRevision,
        fixedRef: result.fixedRef,
        before: {
          requestId: before.requestId,
          eventId: before.eventId,
          durationMs: before.durationMs,
          status: before.status,
        },
        fixed: { requestId: fixed.requestId, durationMs: fixed.durationMs, status: fixed.status },
        replay: {
          requestId: replay.requestId,
          eventId: replay.eventId,
          durationMs: replay.durationMs,
          status: replay.status,
        },
        matchedWorkload: 6,
        durationSamplesMs: {
          before: beforeRuns.map(run => run.durationMs),
          fixed: fixedRuns.map(run => run.durationMs),
          replay: replayRuns.map(run => run.durationMs),
        },
        secondRestoreChanged: false,
      }),
    );
    // Keep each subsequent repair committed over the prior replay and unrelated edits.
    await app.stop();
    git(root, 'add', `src/scenarios/${scenario}.mjs`);
    git(root, 'commit', '-m', `test: retain ${scenario} replay`);
    assert.equal(git(root, 'rev-parse', result.fixedRef), fixedRevision);
    if (scenario !== 'external-dependency') app = await startApp(t, root, { SENTRY_DSN: receiver.dsn });
  }
});
