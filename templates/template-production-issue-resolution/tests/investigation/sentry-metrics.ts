import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Evidence } from '../../src/core/contracts/evidence-contracts.ts';
import { currentCard } from '../helpers/approval-scenario.ts';
import { backends } from '../helpers/investigation-backends.ts';
import type { WireRequest } from '../helpers/investigation-wire.ts';
import { investigationRuntime } from '../helpers/investigation-runtime.ts';
import { investigationWire } from '../helpers/investigation-wire.ts';
import { json } from '../helpers/sentry-server.ts';

test('sentry_metric_evidence_matches_the_alert_population', { timeout: 120000 }, async t => {
  for (const backend of backends)
    await t.test(backend, async subtest => {
      const wire = await investigationWire();
      let closeRuntime: (() => Promise<void>) | undefined;
      subtest.after(async () => {
        try {
          await closeRuntime?.();
        } finally {
          await wire.close();
        }
      });
      const runtime = await investigationRuntime({
        backend,
        reconciliation: true,
        sentryEnvironments: ['production', 'unknown'],
      });
      closeRuntime = () => runtime.close();
      const receiver = await runtime.sentryReceiver();
      const store = runtime.integration.store;
      const end = new Date().toISOString();
      const time = (minutes: number) => new Date(Date.parse(end) - minutes * 60000).toISOString();
      const errorRule = { dataset: 'events', aggregate: 'count()', query: 'level:error' };
      const durationRule = {
        dataset: 'events_analytics_platform',
        aggregate: 'p95(span.duration)',
        query: 'span.op:db.query',
        event_types: ['trace_item_span'],
        query_type: 1,
        extrapolation_mode: 'unknown',
        comparison_delta: null,
        original_alert_rule_id: null,
        snooze: false,
      };
      const sendAlert = (id: string, rule: Record<string, unknown>, environment?: string, projects = ['checkout']) =>
        receiver.send(
          {
            installation: { uuid: 'installation' },
            action: 'critical',
            data: {
              web_url: 'https://untrusted.example.invalid/orgs/other/alerts/1/',
              metric_alert: {
                id,
                title: 'Checkout metric exceeded its threshold',
                projects,
                environment,
                date_created: time(1),
                date_detected: end,
                alert_rule: {
                  id: `rule-${id}`,
                  name: 'Checkout metric exceeds its threshold',
                  organization_id: '42',
                  date_modified: time(60),
                  date_created: time(60),
                  projects: ['checkout'],
                  environment: 'production',
                  resolution: 1,
                  time_window: 5,
                  threshold_period: 1,
                  threshold_type: 0,
                  include_all_projects: false,
                  triggers: [
                    { label: 'warning', alert_threshold: 8 },
                    { label: 'critical', alert_threshold: 10 },
                  ],
                  ...rule,
                },
              },
            },
          },
          id,
          'metric_alert',
        );
      for (const [label, projects] of [
        ['no-project', []],
        ['multiple-projects', ['checkout', 'inventory']],
      ] as const) {
        const rejected = await sendAlert(label, errorRule, undefined, [...projects]);
        assert.equal(rejected.status, 400, label);
      }
      const openAlert = async (id: string, rule: Record<string, unknown>, environment?: string) => {
        const receipt = await sendAlert(id, rule, environment);
        assert.equal(receipt.status, 202);
        assert.equal((await runtime.forward(receiver.connection)).incidentId, receipt.body.incidentId);
        await runtime.worker().tick();
        const incident = (await store.incident(receipt.body.incidentId))!;
        const owned = (await store.cardBinding(incident.id))!;
        const bound = await runtime.bind(await currentCard(runtime, owned.cardId));
        return {
          incident,
          read: () => bound.call('observability_evidence', { kind: 'metrics' }),
        };
      };
      const pair = async (read: () => Promise<Evidence>, current: unknown, baseline: unknown) => {
        const first = wire.requests.length;
        let reads = 0;
        wire.handle(request => {
          const data = reads++ === 0 ? current : baseline;
          if (data === 'paginated')
            return json(
              request.response,
              { data: [{ 'count()': 19 }] },
              {
                link: '<https://untrusted.example.invalid/?cursor=more>; rel="next"; results="true"; cursor="more"',
              },
            );
          json(request.response, { data }, {}, data === 'denied' ? 403 : 200);
        });
        const result = await read();
        return { result, requests: wire.requests.slice(first) };
      };
      const count = await openAlert('checkout-error-count', errorRule);
      const currentEvents = [
        { type: 'error', level: 'error' },
        { type: 'default', level: 'error' },
        { type: 'csp', level: 'error' },
        { type: 'error', level: 'warning' },
      ];
      const baselineEvents = [
        { type: 'default', level: 'error' },
        { type: 'default', level: 'error' },
        { type: 'error', level: 'warning' },
      ];
      wire.handle(({ url, response }) => {
        const isCurrent = url.searchParams.get('end') === end;
        if (url.searchParams.get('dataset') === 'spans')
          return json(response, { data: [{ 'p95(span.duration)': isCurrent ? 127.5 : 61.25 }] });
        const query = url.searchParams.get('query') || '';
        const types = [...query.matchAll(/event\.type:([a-z]+)/g)].map(match => match[1]);
        const events = isCurrent ? currentEvents : baselineEvents;
        const matching = events.filter(
          event =>
            (!types.length || types.includes(event.type)) &&
            (!query.includes('level:error') || event.level === 'error'),
        );
        json(response, { data: [{ 'count()': matching.length }] });
      });
      const supported = [
        {
          alert: count,
          dataset: 'errors',
          field: 'count()',
          query: '(event.type:error) AND (level:error)',
          current: 1,
          baseline: 0,
        },
        {
          alert: await openAlert('checkout-error-count-with-explicit-error-type', {
            ...errorRule,
            event_types: ['error'],
          }),
          dataset: 'errors',
          field: 'count()',
          query: '(event.type:error) AND (level:error)',
          current: 1,
          baseline: 0,
        },
        {
          alert: await openAlert('checkout-span-duration', durationRule),
          dataset: 'spans',
          field: 'p95(span.duration)',
          query: 'span.op:db.query',
          current: 127.5,
          baseline: 61.25,
        },
        {
          alert: await openAlert('checkout-error-count-with-types', {
            ...errorRule,
            event_types: ['default', 'error'],
          }),
          dataset: 'errors',
          field: 'count()',
          query: '(event.type:default OR event.type:error) AND (level:error)',
          current: 2,
          baseline: 2,
        },
      ];
      for (const { alert, dataset, field, query, current, baseline } of supported) {
        const first = wire.requests.length;
        const result = await alert.read();
        const requests = wire.requests.slice(first);
        assert.deepEqual(
          requests.map(request => ({
            origin: request.url.origin,
            path: request.url.pathname,
            method: request.method,
            authorization: request.authorization,
            parameters: [...request.url.searchParams].sort(),
          })),
          [0, 5].map(minutes => ({
            origin: 'https://de.sentry.io',
            path: '/api/0/organizations/checkout/events/',
            method: 'GET',
            authorization: 'Bearer fixture-scoped-token',
            parameters: Object.entries({
              project: 'checkout',
              environment: 'production',
              dataset,
              field,
              query,
              start: time(minutes + 5),
              end: time(minutes),
              per_page: '2',
              allowAggregateConditions: 'false',
            }).sort(),
          })),
          'Both API reads must use the same population as the signed rule',
        );
        assert.equal(result.status, 'available');
        assert.equal(result.citation, `observability:${alert.incident.id}:v${alert.incident.version}:metrics`);
        assert.match(result.uncertainty, /Comparable aggregates/);
        assert.deepEqual(result.findings, [
          `current window ${field}: ${current}`,
          `baseline window ${field}: ${baseline}`,
        ]);
        assert.doesNotMatch(
          JSON.stringify(alert.incident.signal),
          /untrusted\.example\.invalid|include_all_projects|event_types|event\.type:|level:error|span\.op:/,
        );
      }

      for (const { current, baseline, status, findings, limitation } of [
        {
          current: [{ 'count()': 3 }],
          baseline: [{ 'p95(span.duration)': 100 }],
          status: 'available',
          findings: ['current window count(): 3'],
          limitation: /Baseline.*selected aggregate/i,
        },
        {
          current: [],
          baseline: [{ 'count()': 0 }],
          status: 'available',
          findings: ['baseline window count(): 0'],
          limitation: /Current.*missing/i,
        },
        {
          current: [{ 'count()': 3 }, { 'count()': 10 }],
          baseline: [{ 'count()': 2, project: 'other-project' }],
          status: 'empty',
          findings: [],
          limitation: /Current.*Baseline/i,
        },
        {
          current: [{ 'count()': 1.5 }],
          baseline: [{ 'count()': Number.MAX_SAFE_INTEGER + 1 }],
          status: 'empty',
          findings: [],
          limitation: /Current.*Baseline/i,
        },
        {
          current: 'paginated',
          baseline: [{ 'count()': 4 }],
          status: 'available',
          findings: ['baseline window count(): 4'],
          limitation: /Current.*more than one row/i,
        },
        {
          current: [{ 'count()': 3 }],
          baseline: 'denied',
          status: 'denied',
          findings: ['current window count(): 3'],
          limitation: /Baseline.*denied/i,
        },
      ]) {
        const measured = await pair(count.read, current, baseline);
        assert.equal(measured.requests.length, 2);
        assert.equal(measured.result.status, status);
        assert.deepEqual(measured.result.findings, findings);
        assert.match(measured.result.uncertainty, limitation);
        assert.doesNotMatch(measured.result.uncertainty, /Comparable aggregates/);
      }

      const reads = wire.requests.length;
      const legacy = await runtime.deliver('legacy-metric-reference', 'sentry', {
        kind: 'performance',
        references: [{ kind: 'alert', id: 'legacy-metric-reference' }],
        metric: { measure: 'count()', windowStart: time(5), windowEnd: end },
      });
      const unsupported = [
        () => runtime.bind(legacy.card).then(session => session.call('observability_evidence', { kind: 'metrics' })),
      ];
      for (const [id, rule] of Object.entries({
        'unsafe-query': { ...errorRule, query: 'level:error OR project:other' },
        'unproven-event-types': { ...errorRule, event_types: ['default', 'error', 'csp'] },
        'grouped-count': { ...errorRule, group_by: ['project'] },
        'relative-change': { ...errorRule, comparison_delta: 60 },
        'all-projects': { ...errorRule, include_all_projects: true },
        'no-rule-project': { ...errorRule, projects: undefined },
        'conflicting-project': { ...errorRule, projects: ['other'] },
        'no-environment': { ...errorRule, environment: null },
        'unscoped-spans': { ...durationRule, query: '' },
        'wrong-span-types': { ...durationRule, event_types: ['trace_item_span', 'transaction'] },
        'wildcard-span-filter': { ...durationRule, query: 'span.op:db.*' },
      })) {
        const alert = await openAlert(id, rule);
        assert.doesNotMatch(JSON.stringify(alert.incident.signal), /OR project:other|span\.op:db\.\*/);
        unsupported.push(alert.read);
      }
      unsupported.push((await openAlert('conflicting-environment', errorRule, 'staging')).read);
      for (const read of unsupported) {
        const metric = await read();
        assert.equal(metric.status, 'unsupported');
        assert.deepEqual(metric.findings, []);
        assert.match(metric.uncertainty, /alert population/i);
      }
      assert.equal(wire.requests.length, reads, 'An unproven alert population must not reach the provider');
    });
});

test('metric periods and delayed reads preserve the current investigation', { timeout: 30000 }, async t => {
  const wire = await investigationWire();
  let closeRuntime: (() => Promise<void>) | undefined;
  t.after(async () => {
    try {
      await closeRuntime?.();
    } finally {
      await wire.close();
    }
  });
  const runtime = await investigationRuntime();
  closeRuntime = () => runtime.close();
  const incident = await runtime.deliver('measurement', 'sentry', {
    references: [{ kind: 'issue', id: 'measurement' }],
    metric: {
      measure: 'count()',
      current: 10,
      baseline: 3,
      windowStart: '2026-01-01T00:00:00Z',
      windowEnd: '2026-01-01T00:05:00Z',
    },
  });
  const session = await runtime.bind(incident.card);
  for (const [current, baseline, expected] of [
    [null, null, 'empty'],
    [8, null, 'available'],
    [null, 3, 'available'],
    [8, 3, 'available'],
    [8, 'count', 'available'],
    [8, 'denied', 'denied'],
  ] as const) {
    let reads = 0;
    wire.handle(request => {
      const value = reads++ === 0 ? current : baseline;
      if (value === 'denied') return json(request.response, {}, {}, 403);
      const row = value === 'count' ? { 'count()': 7 } : { 'p95(span.duration)': value };
      json(request.response, { data: value === null ? [] : [row] });
    });
    const metric = await session.call('observability_evidence', { kind: 'metrics' });
    assert.equal(metric.status, expected);
    assert.equal(
      metric.findings.length,
      Number(current !== null) + Number(typeof baseline === 'number' || baseline === 'count'),
    );
    assert.equal(
      metric.uncertainty.includes('Comparable aggregates'),
      current !== null && typeof baseline === 'number',
    );
    assert.equal(reads, 2);
  }
  const held = new Promise<WireRequest>(resolve => wire.handle(request => resolve(request)));
  const delayed = session.call('observability_evidence', { kind: 'issue' });
  const providerRequest = await Promise.race([
    held,
    delayed.then(
      () => assert.fail('Evidence resolved before reaching the provider'),
      (error: unknown) => {
        throw new Error('Evidence failed before reaching the provider', { cause: error });
      },
    ),
  ]);
  const store = runtime.integration.store;
  const old = (await store.incident(incident.incidentId))!;
  await store.receive(incident.connection, 'sentry', 'changed-release', {
    ...old.signal,
    release: 'new',
    occurrenceId: 'new',
    observedAt: new Date(Date.parse(old.signal.observedAt) + 1000).toISOString(),
  });
  const summary = await session.call('observability_evidence', { kind: 'summary' });
  await session.call('observability_record_investigation', {
    classification: 'expected_behavior',
    findings: 'Updated findings',
    uncertainty: 'Await traffic',
    citations: [summary.citation],
  });
  const saved = await store.investigation(incident.incidentId);
  json(providerRequest.response, { id: 'measurement', title: 'Earlier facts' });
  await assert.rejects(delayed, /version changed/);
  assert.deepEqual(await store.investigation(incident.incidentId), saved);
});
