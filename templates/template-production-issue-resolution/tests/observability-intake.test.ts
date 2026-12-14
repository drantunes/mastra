import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { test } from 'node:test';
import { setTimeout } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { tables } from '../src/core/contracts/intake-collection-contracts.ts';
import { safeSignal } from '../src/helpers/safe-signal.ts';
import { fixtureModel, runtime, signal, until } from './helpers/intake-runtime.ts';

const diagnostics = fileURLToPath(new URL('../scripts/observability-diagnostics.mjs', import.meta.url));

test('diagnostics reject remote HTTP before sending an admin cookie', () => {
  assert.throws(
    () =>
      execFileSync(process.execPath, [diagnostics, 'http://127.0.0.1.example.invalid/observability/connections/demo'], {
        env: { OBSERVABILITY_ADMIN_COOKIE: 'session=placeholder' },
        stdio: 'pipe',
        timeout: 5000,
      }),
    /require HTTPS/,
  );
});

test('incident summaries retain symptoms without PostgreSQL credentials', () => {
  for (const scheme of ['postgres', 'postgresql']) {
    const password = 'example_only'.repeat(200);
    const summary = `Checkout failed at ${scheme}://demo_user:${password}@db.example.test/orders during payment`;
    const saved = safeSignal(signal('database', { summary }));
    assert.doesNotMatch(saved.summary, /demo_user|example_only/);
    assert.match(saved.summary, /Checkout failed.*during payment/);
  }
});

for (const backend of ['libsql', 'postgres'] as const)
  test(`${backend} authenticated intake`, { timeout: 240000 }, async t => {
    const model = await fixtureModel();
    t.after(() => model.close());
    const app = await runtime(backend, model.endpoint);
    t.after(() => app.close());
    const send = async (
      connection: string,
      id: string,
      overrides: Parameters<typeof signal>[1] = {},
      delivery?: string,
    ) => {
      const response = await app.send(
        connection,
        { installation: 'installation', signal: signal(id, overrides), repository: 'https://attacker.invalid/repo' },
        delivery,
      );
      assert.equal(response.status, 202, await response.text());
    };
    await t.test('webhook_replay_and_stale_updates_preserve_incidents', async () => {
      await assert.rejects(app.start(), /Runtime already started/);
      const observedAt = new Date(Date.now() - 10000).toISOString();
      const issue = {
        installation: { uuid: 'installation' },
        action: 'created',
        data: {
          issue: {
            id: 'sentry-issue',
            project: { id: 'checkout', slug: 'checkout' },
            title: 'Checkout exception token=fixture-sensitive',
            level: 'error',
            status: 'unresolved',
            count: '7',
            environment: 'production',
            firstSeen: observedAt,
            lastSeen: observedAt,
            metadata: { private: 'fixture-private-stack' },
            stacktrace: { frames: ['fixture-private-stack'] },
          },
        },
      };
      assert.equal((await app.send('sentry', issue, 'sentry-first')).status, 202);
      assert.equal((await app.send('sentry', issue, 'sentry-first')).status, 202);
      assert.equal((await app.send('sentry', issue, 'sentry-redelivery')).status, 202);
      const resolved = structuredClone(issue);
      resolved.action = 'resolved';
      resolved.data.issue.status = 'resolved';
      resolved.data.issue.lastSeen = new Date(Date.now() - 5000).toISOString();
      resolved.data.issue.count = '9';
      assert.equal((await app.send('sentry', resolved)).status, 202);
      assert.equal((await app.send('sentry', issue, 'sentry-stale')).status, 202);
      await send('replay', 'metric', {
        kind: 'performance',
        metric: {
          measure: 'p95',
          unit: 'ms',
          current: 900,
          baseline: 100,
          sampleCount: 200,
          windowStart: observedAt,
          windowEnd: new Date().toISOString(),
        },
      });
      let state = await app.snapshot('sentry');
      assert.equal(state.incidents.length, 1);
      assert.equal(state.incidents[0].data.count, 9);
      assert.equal(state.incidents[0].data.signal.status, 'resolved');
      assert.ok(!JSON.stringify(state).includes('fixture-private-stack'));
      assert.ok(!JSON.stringify(state).includes('fixture-sensitive'));
      await app.stop();
      await app.start();
      state = await app.snapshot('sentry');
      assert.equal(state.incidents[0].data.count, 9);
      assert.equal(state.incidents[0].data.signal.status, 'resolved');
      const metric = (await app.snapshot('replay')).incidents[0].data.signal.metric!;
      assert.equal(metric.unit, 'ms');
      assert.equal(metric.current, 900);
      assert.equal(metric.windowStart, observedAt);
      await send('replay', 'count', { summary: 'Same grouped symptom' }, 'event-first');
      await send('replay', 'count', { summary: 'Same grouped symptom' }, 'event-redelivery');
      await send('replay', 'count', { occurrenceId: 'count-2', summary: 'Same grouped symptom' });
      state = await app.snapshot('replay');
      assert.equal(state.incidents.find(row => row.data.signal.incidentId === 'count')!.data.count, 2);
      const before = state.tasks.filter(
        row => row.data.incidentId === state.incidents.find(row => row.data.signal.incidentId === 'count')!.id,
      ).length;
      assert.equal(before, 1, 'Repeated facts reuse their evidence version');
    });
    await t.test('generic_provider_enters_shared_intake', async () => {
      await send('generic', 'generic-example');
      const state = await until(
        () => app.snapshot('generic'),
        state => state.incidents[0]?.data.decision?.brief.disposition === 'forward',
        'Generic incident must traverse the actual agent',
      );
      assert.equal(state.tasks[0].data.status, 'complete');
      assert.equal(state.handoffs.length, 1);
      assert.equal((await app.operator('/observability/connections/generic/evidence')).status, 'unsupported');
      assert.equal(state.incidents[0].data.provider, 'generic');
      assert.ok(
        model.requests.some(request => JSON.stringify(request).includes('generic-example')),
        'The actual Agent sends normalized facts to the HTTP model boundary',
      );
    });
    await t.test('operator_summary_and_capture_use_bounded_collection_pages', async () => {
      await send('pages', 'generic-example');
      await send('pages', 'generic-second-page');
      const summary = await app.operator('/observability/connections/pages');
      assert.equal(summary.format, 'summary-v2');
      assert.equal(summary.incidents, undefined);
      assert.ok(summary.collections.includes('incidents'));
      const page = await app.operator('/observability/connections/pages/collections/incidents?limit=1');
      assert.equal(page.rows.length, 1);
      assert.equal(page.rows[0].data.provider, 'generic');
      assert.ok(page.nextCursor);
      const next = await app.operator(
        `/observability/connections/pages/collections/incidents?limit=1&cursor=${encodeURIComponent(page.nextCursor)}`,
      );
      assert.equal(next.rows.length, 1);
      assert.notEqual(next.rows[0].id, page.rows[0].id);
      assert.deepEqual([page.rows[0].data.signal.incidentId, next.rows[0].data.signal.incidentId].sort(), [
        'generic-example',
        'generic-second-page',
      ]);
      assert.equal(next.nextCursor, null);
      await assert.rejects(app.operator('/observability/connections/pages/collections/incidents?limit=101'), /400/);
      await assert.rejects(app.operator('/observability/connections/pages/collections/incidents?cursor=broken'), /400/);
      const legacy = await app.operator('/observability/connections/pages?format=legacy');
      assert.equal(legacy.incidents[0].id, page.rows[0].id);
      const address = app.base + summary.detail.split('/collections/')[0];
      const capture = execFileSync(process.execPath, [diagnostics, address, 'incidents'], {
        encoding: 'utf8',
        timeout: 10000,
      });
      assert.deepEqual(
        capture
          .trim()
          .split('\n')
          .map(line => JSON.parse(line).id),
        [page.rows[0].id, next.rows[0].id],
      );
    });
    await t.test('invalid_deliveries_leave_no_state', async () => {
      for (const [body, headers, status] of [
        [{ installation: 'installation', signal: signal('unauth') }, { 'webhook-signature': 'v1,invalid' }, 401],
        [{ installation: 'wrong', signal: signal('wrong-installation') }, {}, 403],
        [{ installation: 'installation', signal: signal('wrong-project', { project: 'not-authorized' }) }, {}, 403],
        ['{not json', {}, 400],
        ['x'.repeat(1024 * 1024 + 1), {}, 413],
        [{ installation: 'installation', signal: signal('stale-signature') }, { 'webhook-timestamp': '1' }, 401],
      ] as const)
        assert.equal((await app.send('invalid', body, undefined, { ...headers })).status, status);
      // Streaming input has no content length: the receiver must enforce the limit while reading.
      const body = new ReadableStream({
        start(controller) {
          controller.enqueue(new Uint8Array(1024 * 1024));
          controller.enqueue(new Uint8Array(1));
          controller.close();
        },
      });
      assert.equal(
        (
          await fetch(app.receiver('invalid'), {
            method: 'POST',
            body,
            duplex: 'half',
          } as RequestInit)
        ).status,
        413,
      );
      const state = await app.snapshot('invalid');
      assert.equal(state.receipts.length, 0);
      assert.equal(state.incidents.length, 0);
      assert.equal(state.tasks.length, 0);
      assert.equal(state.handoffs.length, 0);
      assert.ok(
        [401, 403].includes(
          (
            await fetch(`${app.base}/observability/connections/generic`, {
              headers: { Origin: 'https://foreign.invalid' },
            })
          ).status,
        ),
        'Provider auth exception must not apply to operator reads',
      );
    });
    await t.test('only_eligible_durable_receipts_produce_work', async () => {
      await send('eligible', 'unmapped', { service: 'unknown' });
      await send('eligible', 'environment', { environment: 'development' });
      await send('eligible', 'severity', { severity: 'info' });
      await send('eligible', 'recursive', { origin: 'observability-extension' });
      await send('eligible', 'minimum');
      await send('eligible', 'allowed');
      await send('eligible', 'allowed', { occurrenceId: 'allowed-2' });
      const state = await until(
        () => app.snapshot('eligible'),
        state => state.handoffs.length === 1,
        'Only an eligible mapped incident may be forwarded',
      );
      assert.equal(state.tasks.length, 1);
      const allowed = state.incidents.find(row => row.data.signal.incidentId === 'allowed');
      assert.ok(allowed);
      assert.equal(state.handoffs[0].data.incidentId, allowed.id);
      assert.equal(state.handoffs[0].data.application.repository, 'https://github.com/example/checkout');
      assert.equal(
        state.incidents.find(row => row.data.signal.incidentId === 'minimum')!.data.eligibility,
        'minimum_count',
      );
      await send('budget', 'budget-one');
      await send('budget', 'budget-two');
      assert.equal((await app.snapshot('budget')).tasks.length, 1);
      await send('cooldown', 'cooldown');
      await send('cooldown', 'cooldown', {
        occurrenceId: 'cooldown-2',
        summary: 'Materially changed checkout defect',
        observedAt: new Date(Date.now() + 1000).toISOString(),
      });
      assert.equal((await app.snapshot('cooldown')).tasks.length, 1);
      const metric = {
        measure: 'p95',
        unit: 'ms',
        current: 300,
        baseline: 100,
        sampleCount: 10,
        windowStart: new Date(Date.now() - 60000).toISOString(),
        windowEnd: new Date().toISOString(),
      };
      await send('samples', 'too-few', { kind: 'performance', metric });
      await send('samples', 'too-small', {
        kind: 'performance',
        metric: { ...metric, sampleCount: 200, current: 110 },
      });
      await send('samples', 'regression', { kind: 'performance', metric: { ...metric, sampleCount: 200 } });
      assert.equal((await app.snapshot('samples')).tasks.length, 1);
      await send('other-scope', 'allowed', { occurrenceId: 'allowed-2' });
      assert.equal((await app.snapshot('other-scope')).incidents[0].data.count, 1, 'Connection scopes cannot merge');
      await app.faultPersistence(async () => {
        assert.equal(
          (await app.send('eligible', { installation: 'installation', signal: signal('storage-outage') }, 'outage'))
            .status,
          503,
        );
      });
      await send('eligible', 'storage-outage', {}, 'outage');
      assert.equal(
        (await app.snapshot('eligible')).incidents.find(row => row.data.signal.incidentId === 'storage-outage')!.data
          .count,
        1,
      );
    });
    await t.test('pretriage_routes_only_actionable_incident_briefs', async () => {
      for (const id of ['plausible-defect', 'expected-validation', 'ambiguous-signal'])
        await send('routes', id, { summary: `${id} token=fixture-model-secret email=operator@example.org` });
      const state = await until(
        () => app.snapshot('routes'),
        state => state.incidents.every(row => row.data.decision) && state.incidents.length === 3,
        'All three labeled incidents must receive validated agent decisions',
      );
      const disposition = (id: string) =>
        state.incidents.find(row => row.data.signal.incidentId === id)!.data.decision!.brief.disposition;
      assert.equal(disposition('plausible-defect'), 'forward');
      assert.equal(disposition('expected-validation'), 'dismiss');
      assert.equal(disposition('ambiguous-signal'), 'await_evidence');
      assert.equal(state.handoffs.length, 1);
      const requests = JSON.stringify(model.requests);
      assert.ok(!requests.includes('fixture-model-secret'));
      assert.ok(!requests.includes('operator@example.org'));
      assert.ok(!requests.includes('fixture-private-stack'));
      const handoff = state.handoffs[0].data;
      assert.equal(handoff.application.factoryProjectId, 'trusted-project');
      assert.equal(handoff.application.remediation, 'report-only');
      assert.equal(handoff.brief.disposition, 'forward');

      const primary = 'gpt-6.2-sol';
      const fallback = 'gpt-6-luna';
      assert.deepEqual(
        model.requests
          .filter(request => JSON.stringify(request.messages).includes('plausible-defect'))
          .map(request => request.model),
        [primary],
      );
      try {
        for (const [index, status] of [404, 500].entries()) {
          const id = `fallback-defect-${status}`;
          model.setModelError(primary, status);
          await send('routes', id);
          const recovered = await until(
            () => app.snapshot('routes'),
            result =>
              result.handoffs.length === 2 + index &&
              result.incidents.some(row => row.data.signal.incidentId === id && row.data.decision),
            `Primary model HTTP ${status} must fall back and create one handoff`,
          );
          const incident = recovered.incidents.find(row => row.data.signal.incidentId === id)!;
          assert.equal(incident.data.decision?.brief.disposition, 'forward');
          assert.equal(recovered.tasks.find(row => row.data.incidentId === incident.id)?.data.attempts, 1);
          assert.deepEqual(
            model.requests
              .filter(request => JSON.stringify(request.messages).includes(id))
              .map(request => request.model),
            [primary, fallback],
          );
        }
      } finally {
        model.setModelError(primary);
      }
    });
    await t.test('pretriage_retries_without_premature_or_stale_handoff', async subtest => {
      subtest.after(() => {
        model.setInvalid(false);
        model.setTimeout(false);
        model.setHold(false);
        model.release();
      });
      model.setInvalid(true);
      await send('retry', 'invalid-output');
      await until(
        () => app.snapshot('retry'),
        state => state.tasks.some(row => row.data.status === 'exhausted'),
        'Invalid output must exhaust visibly',
      );
      assert.equal((await app.snapshot('retry')).handoffs.length, 0);
      model.setInvalid(false);
      await app.operator('/observability/connections/retry/replay', 'POST');
      await until(
        () => app.snapshot('retry'),
        state => state.handoffs.length === 1,
        'Replay after correction must accept one valid decision',
      );
      model.setTimeout(true);
      await send('retry', 'timed-out');
      await until(
        () => app.snapshot('retry'),
        state =>
          state.tasks.some(
            row =>
              row.data.reason &&
              row.data.incidentId === state.incidents.find(row => row.data.signal.incidentId === 'timed-out')?.id,
          ),
        'Timeout must leave retryable work',
      );
      assert.equal((await app.snapshot('retry')).handoffs.length, 1);
      model.setTimeout(false);
      model.release();
      await until(
        () => app.snapshot('retry'),
        state => state.handoffs.length === 2,
        'Timeout retry must recover without premature handoff',
      );
      model.setHold(true);
      await send('retry', 'late', { summary: 'late-original' });
      await until(
        async () => model.requests,
        requests => requests.some(request => JSON.stringify(request).includes('late-original')),
        'Original request must cross HTTP',
      );
      await send('retry', 'late', {
        occurrenceId: 'late-new',
        summary: 'expected-validation newer evidence',
        observedAt: new Date(Date.now() + 1000).toISOString(),
      });
      model.setHold(false);
      model.release();
      const current = await until(
        () => app.snapshot('retry'),
        state =>
          state.incidents.find(row => row.data.signal.incidentId === 'late')?.data.decision?.brief.disposition ===
          'dismiss',
        'New evidence must fence the late forward completion',
      );
      const late = current.incidents.find(row => row.data.signal.incidentId === 'late')!;
      assert.equal(late.data.decision!.version, late.data.version);
      assert.ok(!current.handoffs.some(row => row.id === late.id));
      // Crash with a durable claim, then recover after its lease; no JS queue survives this restart.
      model.setHold(true);
      await send('retry', 'restart-pending');
      await until(
        () => app.snapshot('retry'),
        state =>
          state.tasks.some(
            row =>
              row.data.status === 'running' &&
              row.data.incidentId === state.incidents.find(row => row.data.signal.incidentId === 'restart-pending')?.id,
          ),
        'Claim must persist before restart',
      );
      await app.crash();
      model.setHold(false);
      model.release();
      await setTimeout(1600);
      await app.start();
      const recovered = await until(
        () => app.snapshot('retry'),
        state =>
          state.incidents.find(row => row.data.signal.incidentId === 'restart-pending')?.data.decision?.brief
            .disposition === 'forward',
        'Restart must recover durable pending work',
      );
      const restarted = recovered.incidents.find(row => row.data.signal.incidentId === 'restart-pending')!;
      assert.equal(recovered.handoffs.filter(row => row.id === restarted.id).length, 1);
      const before = recovered.handoffs.length;
      await Promise.all(Array.from({ length: 8 }, () => send('retry', 'restart-pending', {}, 'concurrent-duplicate')));
      assert.equal((await app.snapshot('retry')).handoffs.length, before);
      const replica = await app.startReplica();
      const baseline = await app.snapshot('retry');
      // Each burst races a new durable receipt across independent processes, including their workers.
      // Immediate adapter retries alone exhaust under PostgreSQL's serializable guard contention.
      for (let round = 0; round < 24; round++) {
        const payload = {
          installation: 'installation',
          signal: signal('replica-concurrency', { occurrenceId: `replica-${round}` }),
        };
        const responses = await Promise.all(
          Array.from({ length: 8 }, (_, index) =>
            (index % 2 ? replica : app).send('retry', payload, `replica-delivery-${round}`),
          ),
        );
        for (const response of responses) assert.equal(response.status, 202, await response.text());
      }
      let concurrent = await until(
        () => app.snapshot('retry'),
        state => state.handoffs.length === before + 1,
        'Replicas must accept one current handoff',
      );
      const concurrentIncident = () =>
        concurrent.incidents.find(row => row.data.signal.incidentId === 'replica-concurrency')!;
      assert.equal(concurrent.receipts.length, baseline.receipts.length + 24);
      assert.equal(concurrent.occurrences.length, baseline.occurrences.length + 24);
      assert.equal(concurrentIncident().data.count, 24);
      assert.equal(concurrent.tasks.filter(row => row.data.incidentId === concurrentIncident().id).length, 1);
      // Distinct occurrences must survive the same contention; retrying must not lose or double-count them.
      await Promise.all(
        Array.from({ length: 8 }, async (_, index) => {
          const response = await (index % 2 ? replica : app).send(
            'retry',
            {
              installation: 'installation',
              signal: signal('replica-concurrency', { occurrenceId: `distinct-${index}` }),
            },
            `distinct-delivery-${index}`,
          );
          assert.equal(response.status, 202, await response.text());
        }),
      );
      await replica.stop();
      await app.stop();
      await app.start();
      concurrent = await app.snapshot('retry');
      assert.equal(concurrentIncident().data.count, 32);
      assert.equal(concurrent.receipts.length, baseline.receipts.length + 32);
      assert.equal(concurrent.occurrences.length, baseline.occurrences.length + 32);
      assert.equal(concurrent.handoffs.filter(row => row.id === concurrentIncident().id).length, 1);
      assert.equal(concurrent.handoffs.find(row => row.id === concurrentIncident().id)!.data.count, 32);
      await Promise.all(
        Array.from({ length: 8 }, async () => {
          const response = await app.send(
            'retry',
            { installation: 'installation', signal: signal('replica-concurrency') },
            'replica-delivery-0',
          );
          const text = await response.text();
          assert.equal(response.status, 202, text);
          assert.equal(JSON.parse(text).duplicate, true);
        }),
      );
      assert.equal((await app.snapshot('retry')).handoffs.length, concurrent.handoffs.length);
    });
    await t.test('trusted_mapping_changes_hold_prior_handoffs_and_inflight_work', async () => {
      const observed = Date.now() - 10000;
      await send('mapping', 'service-change', { observedAt: new Date(observed).toISOString() });
      const original = await until(
        () => app.snapshot('mapping'),
        state => state.handoffs.length === 1,
        'The original trusted application must receive a handoff',
      );
      await send('mapping', 'service-change', {
        occurrenceId: 'unmapped-service',
        service: 'unknown',
        observedAt: new Date(observed + 1000).toISOString(),
      });
      await app.operator('/observability/connections/mapping/replay', 'POST');
      let state = await app.snapshot('mapping');
      assert.equal(state.handoffs.length, 0);
      assert.equal(state.incidents[0].data.eligibility, 'unmapped');
      assert.equal(state.incidents[0].data.application, undefined);
      assert.ok(state.incidents[0].data.version > original.incidents[0].data.version);
      await send('mapping', 'service-change', {
        occurrenceId: 'different-repository',
        service: 'inventory',
        observedAt: new Date(observed + 2000).toISOString(),
      });
      await app.operator('/observability/connections/mapping/replay', 'POST');
      state = await app.snapshot('mapping');
      assert.equal(state.incidents[0].data.eligibility, 'routing_changed');
      assert.equal(state.handoffs.length, 0);
      assert.equal(state.tasks.filter(row => ['pending', 'running'].includes(row.data.status)).length, 0);

      model.setHold(true);
      try {
        await send('mapping', 'inflight-mapping', { observedAt: new Date(observed).toISOString() });
        await until(
          async () => model.requests,
          requests => requests.some(request => JSON.stringify(request).includes('inflight-mapping')),
          'An actual agent request must be in flight before the routing change',
        );
        await send('mapping', 'inflight-mapping', {
          occurrenceId: 'inflight-new-service',
          service: 'inventory',
          observedAt: new Date(observed + 1000).toISOString(),
        });
      } finally {
        model.setHold(false);
        model.release();
      }
      await send('mapping', 'settled-mapping');
      state = await until(
        () => app.snapshot('mapping'),
        state => Boolean(state.incidents.find(row => row.data.signal.incidentId === 'settled-mapping')?.data.decision),
        'A later agent request must complete after releasing the stale response',
      );
      const inflight = state.incidents.find(row => row.data.signal.incidentId === 'inflight-mapping')!;
      assert.equal(inflight.data.eligibility, 'routing_changed');
      assert.equal(inflight.data.decision, undefined);
      assert.ok(!state.handoffs.some(row => row.id === inflight.id));
      assert.equal(state.tasks.filter(row => row.data.incidentId === inflight.id)[0].data.status, 'obsolete');
    });
    await t.test('self_observation_invalidates_prior_and_inflight_handoffs', async () => {
      const observed = Date.now() - 10000;
      await send('origin', 'origin-change', { observedAt: new Date(observed).toISOString() });
      const original = await until(
        () => app.snapshot('origin'),
        state => state.handoffs.length === 1,
        'The application-origin signal must first be forwarded',
      );
      await send('origin', 'origin-change', {
        occurrenceId: 'self-origin',
        origin: 'observability-extension',
        observedAt: new Date(observed + 1000).toISOString(),
      });
      await app.operator('/observability/connections/origin/replay', 'POST');
      let state = await app.snapshot('origin');
      assert.equal(state.incidents[0].data.eligibility, 'self_observation');
      assert.ok(state.incidents[0].data.version > original.incidents[0].data.version);
      assert.equal(state.handoffs.length, 0);
      model.setHold(true);
      try {
        await send('origin', 'inflight-origin', { observedAt: new Date(observed).toISOString() });
        await until(
          async () => model.requests,
          requests => requests.some(request => JSON.stringify(request).includes('inflight-origin')),
          'The original application signal must reach the real agent',
        );
        await send('origin', 'inflight-origin', {
          occurrenceId: 'inflight-self-origin',
          origin: 'observability-extension',
          observedAt: new Date(observed + 1000).toISOString(),
        });
      } finally {
        model.setHold(false);
        model.release();
      }
      await send('origin', 'settled-origin');
      state = await until(
        () => app.snapshot('origin'),
        state => Boolean(state.incidents.find(row => row.data.signal.incidentId === 'settled-origin')?.data.decision),
        'The worker must settle the stale model response',
      );
      const inflight = state.incidents.find(row => row.data.signal.incidentId === 'inflight-origin')!;
      assert.equal(inflight.data.decision, undefined);
      assert.ok(!state.handoffs.some(row => row.id === inflight.id));
      assert.equal(state.tasks.filter(row => row.data.incidentId === inflight.id)[0].data.status, 'obsolete');
    });
    await t.test('configuration_replay_and_old_replicas_cannot_change_incident_authority', async () => {
      // Keep the old model request live throughout the second process's startup.
      // Its eventual denial must come from authority fencing, not its timeout.
      await app.stop();
      await app.configurePretriage({ timeoutMs: 10000, leaseMs: 15000 });
      await app.start();
      await send('config-map', 'configuration-original');
      await until(
        () => app.snapshot('config-map'),
        state => state.handoffs.length === 1,
        'A trusted original destination must be established',
      );
      const application = (await app.snapshot('config-map')).incidents[0].data.application!;
      model.setHold(true);
      let replica: Awaited<ReturnType<typeof app.startReplica>> | undefined;
      try {
        await send('config-map', 'configuration-inflight');
        await until(
          async () => model.requests,
          requests => requests.some(request => JSON.stringify(request).includes('configuration-inflight')),
          'An old replica must have a real in-flight classification',
        );
        await app.configure('config-map', {
          applications: [{ ...application, repository: 'https://github.com/example/changed-checkout' }],
        });
        replica = await app.startReplica();
        await replica.operator('/observability/connections/config-map/replay', 'POST');
        assert.equal(model.heldRequests(), 1, 'The old model response must still be live when authority changes');
        const held = await app.snapshot('config-map');
        const inflight = held.incidents.find(row => row.data.signal.incidentId === 'configuration-inflight')!;
        assert.equal(held.tasks.find(row => row.data.incidentId === inflight.id)!.data.status, 'obsolete');
      } finally {
        model.setHold(false);
        model.release();
      }
      assert.ok(replica);
      assert.equal(
        (await app.snapshot('config-map')).handoffs.length,
        0,
        'Configuration changes revoke prior handoffs',
      );
      const response = await replica.send('config-map', {
        installation: 'installation',
        signal: signal('configuration-current'),
      });
      assert.equal(response.status, 202, await response.text());
      let state = await until(
        () => app.snapshot('config-map'),
        state => state.handoffs.length === 1,
        'New incidents may use the new explicitly configured destination',
      );
      for (const id of ['configuration-original', 'configuration-inflight']) {
        const incident = state.incidents.find(row => row.data.signal.incidentId === id)!;
        assert.equal(incident.data.eligibility, 'routing_changed');
        assert.equal(incident.data.decision, undefined);
        assert.ok(!state.handoffs.some(row => row.id === incident.id));
      }
      assert.equal(state.handoffs[0].data.application.repository, 'https://github.com/example/changed-checkout');
      await replica.stop();
      await app.stop();
      await app.configure('config-map', { policy: { environments: ['staging'], cooldownMs: 0 } });
      await app.start();
      await app.operator('/observability/connections/config-map/replay', 'POST');
      state = await app.snapshot('config-map');
      assert.equal(state.handoffs.length, 0);
      assert.equal(
        state.incidents.find(row => row.data.signal.incidentId === 'configuration-current')!.data.eligibility,
        'environment_filtered',
      );
      assert.equal(state.tasks.filter(row => ['pending', 'running'].includes(row.data.status)).length, 0);
      await send('scope-change', 'original-installation', {}, 'scope-delivery');
      await until(
        () => app.snapshot('scope-change'),
        state => state.handoffs.length === 1,
        'The initial provider installation must have a pending handoff',
      );
      await app.stop();
      await app.configure('scope-change', { installation: 'different-installation' });
      await app.start();
      await app.operator('/observability/connections/scope-change/replay', 'POST');
      state = await app.snapshot('scope-change');
      assert.equal(state.incidents[0].data.eligibility, 'scope_changed');
      assert.equal(state.handoffs.length, 0);
      const scoped = await app.send(
        'scope-change',
        { installation: 'different-installation', signal: signal('new-installation') },
        'scope-delivery',
      );
      assert.equal(scoped.status, 202);
      assert.equal((await scoped.json()).duplicate, false);
      state = await app.snapshot('scope-change');
      assert.equal(state.receipts.length, 2, 'Delivery identities cannot cross installation scope');
      assert.ok(state.incidents.every(row => row.data.eligibility === 'scope_changed'));
      assert.equal(state.tasks.filter(row => ['pending', 'running'].includes(row.data.status)).length, 0);
      await app.stop();
      await app.configure('scope-change', { provider: 'sentry' });
      await app.start();
      await app.operator('/observability/connections/scope-change/replay', 'POST');
      assert.equal((await app.snapshot('scope-change')).handoffs.length, 0);
    });
    await t.test('structured_credentials_never_cross_persistence_or_model_boundaries', async () => {
      const secrets = [
        'fixture-summary secret with spaces',
        'fixture-id-secret',
        'fixture-occurrence-secret',
        'fixture-reference-secret',
        'fixture-release-secret',
        'fixture-agent-password',
        'fixture-agent-secret',
        'fixture-agent-token',
        'fixture-agent-key',
      ];
      model.setBriefFields({
        symptom: 'Checkout {"password":"fixture-agent-password"}',
        impact: "Unknown {'secret':'fixture-agent-secret with spaces'}",
        reason: 'Plausible defect \\"token\\":\\"fixture-agent-token\\"',
        supportingFacts: ['Observed failure {"credentials":{"api_key":"fixture-agent-key"}}'],
      });
      try {
        await send('sensitive', '{"password":"fixture-id-secret"}', {
          occurrenceId: 'Bearer fixture-occurrence-secret',
          summary: 'Checkout structured signal {"password":"fixture-summary secret with spaces"}',
          release: 'token="fixture-release-secret"',
          references: [{ kind: 'issue', id: '{"api_key":"fixture-reference-secret"}' }],
        });
        const state = await until(
          () => app.snapshot('sensitive'),
          state => state.handoffs.length === 1,
          'Sanitized structured facts must still traverse the real agent',
        );
        for (const secret of secrets) {
          assert.ok(!JSON.stringify(state).includes(secret), `Persisted state must exclude ${secret}`);
          assert.ok(!JSON.stringify(model.requests).includes(secret), `Outbound model input must exclude ${secret}`);
        }
        const facts = state.incidents[0].data.signal;
        for (const id of [facts.incidentId, facts.occurrenceId, facts.release, facts.references[0].id])
          assert.match(id!, /^opaque:[a-f0-9]{64}$/);
        const metric = {
          measure: 'count()',
          unit: 'ms',
          windowStart: new Date(Date.now() - 1000).toISOString(),
          windowEnd: new Date().toISOString(),
        };
        for (const unsafe of [
          { service: '{"password":"fixture-rejected-service"}' },
          { project: '{"password":"fixture-rejected-project"}' },
          { environment: '{"password":"fixture-rejected-environment"}' },
          { kind: 'metric' as const, metric: { ...metric, measure: '{"password":"fixture-rejected-measure"}' } },
          { kind: 'metric' as const, metric: { ...metric, unit: 'password="fixture-rejected-unit"' } },
        ]) {
          const response = await app.send('sensitive', {
            installation: 'installation',
            signal: signal('rejected-sensitive-field', unsafe),
          });
          assert.equal(response.status, 400, await response.text());
        }
        assert.equal((await app.snapshot('sensitive')).receipts.length, 1);
        assert.ok(!JSON.stringify(model.requests).includes('fixture-rejected-'));
        await send('sensitive', 'safe-metric-aggregate', { kind: 'metric', metric });
        assert.equal((await app.snapshot('sensitive')).receipts.length, 2);
      } finally {
        model.setBriefFields({});
      }
    });
    await t.test('cumulative_snapshots_include_new_events_without_recounting_overlap', async () => {
      const start = Date.now() - 60000;
      const at = (offset: number) => new Date(start + offset).toISOString();
      const firstSeen = at(0);
      await send('counts', 'mixed-count', {
        countMode: 'snapshot',
        count: 7,
        occurrenceId: 'snapshot-7',
        firstSeen,
        lastSeen: at(10000),
        observedAt: at(10000),
      });
      await send('counts', 'mixed-count', { occurrenceId: 'event-after', observedAt: at(20000) });
      assert.equal((await app.snapshot('counts')).incidents[0].data.count, 8);
      await send('counts', 'mixed-count', { occurrenceId: 'event-overlap', observedAt: at(5000) });
      await send('counts', 'mixed-count', { occurrenceId: 'event-after', observedAt: at(20000) });
      assert.equal((await app.snapshot('counts')).incidents[0].data.count, 8);
      await send('counts', 'mixed-count', {
        countMode: 'snapshot',
        count: 8,
        occurrenceId: 'snapshot-8',
        firstSeen,
        lastSeen: at(20000),
        observedAt: at(20000),
      });
      await send('counts', 'mixed-count', { occurrenceId: 'event-new', observedAt: at(30000) });
      await send('counts', 'mixed-count', {
        countMode: 'snapshot',
        count: 7,
        occurrenceId: 'snapshot-stale',
        firstSeen,
        lastSeen: at(10000),
        observedAt: at(10000),
      });
      assert.equal((await app.snapshot('counts')).incidents[0].data.count, 9);
      await send('counts', 'mixed-count', {
        countMode: 'snapshot',
        count: 9,
        occurrenceId: 'snapshot-9',
        firstSeen,
        lastSeen: at(30000),
        observedAt: at(30000),
      });
      await send('counts', 'mixed-count', { occurrenceId: 'event-covered-late', observedAt: at(25000) });
      await app.stop();
      await app.start();
      await send('counts', 'mixed-count', { occurrenceId: 'event-after-restart', observedAt: at(40000) });
      const state = await until(
        () => app.snapshot('counts'),
        state => state.handoffs[0]?.data.count === 10,
        'Restart must preserve coverage and add the next distinct event once',
      );
      assert.equal(state.incidents[0].data.count, 10);
      assert.equal(state.incidents[0].data.distinctEvents, 5);
      assert.equal(state.incidents[0].data.snapshotCount, 9);
      assert.equal(state.handoffs.length, 1);
    });
  });

test('trace changes and aggregate snapshots retain one task and the applicable event', async t => {
  const { connectionSchema } = await import('../src/core/contracts/observability-config-contracts.ts');
  const { createFactoryStorage } = await import('../src/core/storage.ts');
  const { IntakeStorage } = await import('../src/extensions/observability/storage.ts');
  const { mkdtemp, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const root = await mkdtemp(join(tmpdir(), 'trace-merge-'));
  let db: ReturnType<typeof createFactoryStorage> | undefined;
  t.after(async () => {
    try {
      await db?.close();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
  db = createFactoryStorage({ provider: 'local', url: 'file:' + join(root, 'intake.db') });
  const store = new IntakeStorage(db);
  const connection = connectionSchema.parse({
    id: 'merge',
    orgId: 'local',
    provider: 'sentry',
    installation: 'install',
    projects: ['checkout'],
    secretEnv: 'UNUSED',
    applications: [
      {
        project: 'checkout',
        service: 'checkout',
        orgId: 'local',
        userId: 'reader',
        factoryProjectId: 'demo',
        repository: 'example/checkout',
        branch: 'main',
        language: 'TypeScript',
        applicationType: 'web',
      },
    ],
  });
  await store.init([connection]);
  for (const order of ['event-first', 'snapshot-first']) {
    const event = signal(order, {
      release: 'v1',
      references: [
        { kind: 'issue', id: order },
        { kind: 'event', id: 'evt' },
        { kind: 'trace', id: 'trace' },
      ],
    });
    const snapshot = {
      ...event,
      countMode: 'snapshot' as const,
      occurrenceId: 'snap',
      release: undefined,
      references: event.references.slice(0, 1),
    };
    const ordered = order === 'event-first' ? [event, snapshot] : [snapshot, event];
    const { incidentId } = await store.receive(connection, 'sentry', order + '-1', ordered[0]!);
    const old = (await store.incident(incidentId))!;
    await db.ops.updateMany(
      tables.incidents,
      { id: incidentId },
      { data: { ...old, fingerprint: 'legacy', latestOccurrence: undefined } },
    );
    await store.receive(connection, 'sentry', order + '-2', ordered[1]!);
    assert.ok((await store.incident(incidentId))!.signal.references.some(ref => ref.id === 'evt'));
    const next = {
      ...event,
      occurrenceId: 'two',
      observedAt: new Date(Date.parse(event.observedAt) + 1000).toISOString(),
      references: [
        { kind: 'trace' as const, id: 'new-trace' },
        { kind: 'event' as const, id: 'new-event' },
        ...snapshot.references,
      ],
    };
    await store.receive(connection, 'sentry', order + '-3', next);
    const state = (await store.incident(incidentId))!;
    assert.equal(state.version, old.version);
    assert.equal(state.count, 2);
    assert.equal(state.eligibility, 'eligible');
    assert.ok(state.signal.references.some(ref => ref.id === 'new-event'));
    assert.equal((await db.ops.findMany(tables.tasks, { incident: incidentId })).length, 1);
    for (const [delivery, offset, environment] of [
      ['current-snapshot', 3000, 'production'],
      ['late-event', 2000, 'staging'],
      ['next-snapshot', 4000, 'production'],
    ] as const) {
      const observation =
        delivery === 'late-event'
          ? {
              ...event,
              references: [{ kind: 'event' as const, id: 'staging-event' }],
            }
          : snapshot;
      await store.receive(connection, 'sentry', order + delivery, {
        ...observation,
        environment,
        occurrenceId: delivery,
        observedAt: new Date(Date.parse(event.observedAt) + offset).toISOString(),
      });
    }
    const retained = (await store.incident(incidentId))!;
    assert.equal(retained.latestOccurrence?.environment, 'production');
    assert.ok(retained.signal.references.some(ref => ref.id === 'new-event'));
    await store.receive(connection, 'sentry', order + '-4', {
      ...snapshot,
      release: 'v2',
      occurrenceId: 'new-snapshot',
      observedAt: new Date(Date.parse(next.observedAt) + 4000).toISOString(),
    });
    const newer = (await store.incident(incidentId))!;
    assert.ok(newer.version > old.version);
    assert.equal(newer.latestOccurrence?.release, 'v1');
    assert.ok(!newer.signal.references.some(ref => ref.kind === 'event'));
  }
});

for (const backend of ['libsql', 'postgres'] as const)
  test(`${backend} resume_requeues_only_work_held_by_pause`, { timeout: 60000 }, async t => {
    const model = await fixtureModel();
    t.after(() => model.close());
    const app = await runtime(backend, model.endpoint);
    t.after(() => app.close());
    const send = async (connection: string, id: string) => {
      const response = await app.send(connection, { installation: 'installation', signal: signal(id) });
      assert.equal(response.status, 202, await response.text());
    };
    const action = (connection: string, name: string) =>
      app.operator(`/observability/connections/${connection}/${name}`, 'POST');
    const requestCount = (id: string) =>
      model.requests.filter(request => JSON.stringify(request.messages).includes(id)).length;

    await app.stop();
    await app.configurePretriage({ timeoutMs: 5000, leaseMs: 7000 });
    await app.start();
    model.setHold(true);
    await send('replay', 'pause-in-flight');
    await until(
      async () => requestCount('pause-in-flight'),
      count => count === 1,
      'An active claim reached the model',
    );
    await send('generic', 'pending-before-pause');
    const pending = await app.snapshot('generic');
    assert.equal(pending.tasks[0].data.status, 'pending');
    const reserved = pending.tasks[0].id;
    const version = pending.incidents[0].data.version;
    await action('generic', 'pause');
    await action('replay', 'pause');
    await send('generic', 'arrived-during-pause');
    await send('generic', 'filtered-during-pause');
    const paused = await app.snapshot('generic');
    assert.equal(paused.tasks.length, 1, 'Arrivals do not reserve a task while paused');
    assert.equal(paused.tasks[0].id, reserved);
    assert.equal(
      paused.incidents.find(row => row.data.signal.incidentId === 'pending-before-pause')!.data.version,
      version,
      'Administrative pause preserves the incident version',
    );
    assert.equal(paused.tasks[0].data.status, 'pause_held');
    assert.equal(paused.handoffs.length, 0);
    model.setHold(false);
    model.release();
    await send('routes', 'pause-observer');
    await until(
      () => app.snapshot('routes'),
      state => state.handoffs.length === 1,
      'The model worker completes another incident',
    );
    const interrupted = await app.snapshot('replay');
    assert.equal(interrupted.incidents[0].data.decision, undefined, 'A revoked model claim cannot publish on pause');
    assert.equal(interrupted.handoffs.length, 0);
    assert.equal(interrupted.tasks[0].data.status, 'pause_held');
    assert.equal(interrupted.tasks[0].data.attempts, 0, 'A revoked live claim preserves the retry budget');

    await app.stop();
    await app.configure('generic', { policy: { budget: 2, cooldownMs: 60000, ignore: ['filtered-during-pause'] } });
    await app.start();
    await action('generic', 'resume');
    const complete = await until(
      () => app.snapshot('generic'),
      state =>
        state.handoffs.length === 2 &&
        state.tasks.filter(row => row.data.status === 'complete').length === 2 &&
        state.incidents.filter(row => row.data.decision).length === 2,
      'The reserved task and one new arrival both complete after resume',
    );
    assert.equal(complete.tasks.length, 2);
    assert.ok(
      complete.tasks.some(row => row.id === reserved),
      'Resume reuses the original budget reservation',
    );
    assert.ok(complete.tasks.every(row => row.data.status === 'complete' && row.data.attempts === 1));
    const recovered = complete.incidents.filter(row => row.data.decision);
    assert.equal(recovered.length, 2);
    assert.ok(recovered.every(row => row.data.history.length === 1));
    assert.deepEqual(complete.handoffs.map(row => row.data.incidentId).sort(), recovered.map(row => row.id).sort());
    assert.equal(
      complete.incidents.find(row => row.data.signal.incidentId === 'filtered-during-pause')!.data.eligibility,
      'ignored',
    );
    await action('generic', 'resume');
    await action('generic', 'pause');
    await action('generic', 'resume');
    const repeated = await app.snapshot('generic');
    assert.deepEqual(repeated.incidents, complete.incidents, 'Completed decisions and history survive another pause');
    assert.deepEqual(repeated.tasks, complete.tasks);
    assert.deepEqual(
      repeated.handoffs.map(row => row.id),
      complete.handoffs.map(row => row.id),
    );

    model.setInvalid(true);
    await send('retry', 'exhausted-before-pause');
    const exhausted = await until(
      () => app.snapshot('retry'),
      state => state.tasks[0]?.data.status === 'exhausted',
      'Exhausted work is durably visible',
    );
    model.setInvalid(false);
    const exhaustedRequests = requestCount('exhausted-before-pause');
    await action('retry', 'pause');
    await action('retry', 'resume');
    const resumed = await app.snapshot('retry');
    assert.deepEqual(resumed.tasks, exhausted.tasks);
    assert.equal(resumed.handoffs.length, 0);
    assert.equal(requestCount('exhausted-before-pause'), exhaustedRequests);
    await action('retry', 'replay');
    const replayed = await until(
      () => app.snapshot('retry'),
      state => state.handoffs.length === 1 && state.tasks[0]?.data.status === 'complete',
      'Explicit replay retries the exhausted task',
    );
    assert.equal(replayed.tasks.length, 1);
    assert.equal(replayed.tasks[0].id, exhausted.tasks[0].id);
    assert.equal(replayed.tasks[0].data.status, 'complete');
    assert.equal(requestCount('exhausted-before-pause'), exhaustedRequests + 1);
    assert.equal(requestCount('pending-before-pause'), 1);
    assert.equal(requestCount('arrived-during-pause'), 1);
    assert.equal(requestCount('filtered-during-pause'), 0);
  });
