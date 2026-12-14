import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { unitCapture, unitCaptureWithSeparateDuplicateScenario } from './fixtures/capture.ts';
import { captureSchema, type Capture } from '../src/core/contracts/live-capture-contracts.ts';
import { loadCapture, verifyProviderExtension, verifyReplay, verifyReview } from './helpers/capture-validation.ts';

type Failure = string | { field: string };
type Mutation = [Failure, (capture: Capture) => void];

function expectRejection(value: Capture, expected: Failure, verify: (capture: Capture) => unknown) {
  if (typeof expected !== 'string') {
    const parsed = captureSchema.safeParse(value);
    assert.ok(!parsed.success);
    assert.ok(
      parsed.error.issues.some(issue => issue.path.join('.') === expected.field),
      expected.field,
    );
    return;
  }
  const valid = captureSchema.parse(value);
  assert.throws(
    () => verify(valid),
    error => error instanceof assert.AssertionError && error.message.startsWith(expected),
  );
}

test('capture verifier calculates measured change and accepts complete linked unit data', () => {
  const capture = captureSchema.parse(unitCapture());
  assert.notEqual(capture.repair.approval.id, capture.performanceRepair.approval.id);
  assert.equal(capture.performanceRepair.pullRequestUrl, capture.repair.pullRequest.url);
  assert.equal(capture.performanceRepair.reviewedRevision, capture.repair.review.revision);
  assert.deepEqual(verifyReview(capture), { beforeMean: 187.5, afterMean: 37.5, delta: -150, unit: 'ms' });
  verifyProviderExtension(capture);
  verifyReplay(capture);
});

test('replay matches a repository file cited by the original investigation', () => {
  const capture = unitCapture();
  const path = 'jobs/indexer/worker.py';
  capture.replay.faultRegion.path = path;
  capture.signals[0]!.investigation.citations.push(
    `repository:${capture.destinations.repository}:${capture.replay.faultRegion.baselineBlobSha}:${path}`,
  );
  verifyReplay(captureSchema.parse(capture));
  capture.replay.faultRegion.path = 'worker.py';
  assert.throws(() => verifyReplay(captureSchema.parse(capture)), /original faulty source/);
});

test('performance evidence compares the full observation instant across timezone offsets', () => {
  const input = unitCapture();
  const performance = input.signals[1]!;
  performance.observedAt = '2026-12-10T12:00:00.00001Z';
  performance.measurement!.observedAt = '2026-12-10T09:00:00.000010-03:00';
  verifyReview(captureSchema.parse(input));

  performance.measurement!.observedAt = '2026-12-10T09:00:00.00002-03:00';
  assert.throws(() => verifyReview(captureSchema.parse(input)), /Measurement must belong to the captured observation/);
});

test('capture causality preserves strict ordering within one millisecond', () => {
  const input = unitCapture();
  input.signals[0]!.observedAt = '2026-12-10T12:00:00.00002Z';
  input.repair.approval.approvedAt = '2026-12-10T09:00:00.000020-03:00';
  input.repair.verification.verifiedAt = '2026-12-10T12:20:00.00001Z';
  input.replay.observedAt = '2026-12-10T09:20:00.00002-03:00';
  verifyReview(captureSchema.parse(input));
  verifyReplay(captureSchema.parse(input));

  input.replay.observedAt = '2026-12-10T09:20:00.000010-03:00';
  assert.throws(() => verifyReplay(captureSchema.parse(input)), /Replay observation must follow verified repair/);
  input.repair.approval.approvedAt = '2026-12-10T09:00:00.000019-03:00';
  assert.throws(() => verifyReview(captureSchema.parse(input)), /Approval must follow the signal/);
});

test('capture reader fails closed for absent, malformed and repository-local records', async () => {
  await assert.rejects(loadCapture(''), /LIVE_CAPTURE_PATH/);
  await assert.rejects(loadCapture('relative.json'), /absolute path/);
  await assert.rejects(
    loadCapture(fileURLToPath(new URL('./fixtures/capture.ts', import.meta.url))),
    /outside the repository/,
  );
  const traversal = unitCapture();
  traversal.extension.changedPaths = ['src/extensions/observability/providers/../../core/observability.ts'];
  assert.equal(captureSchema.safeParse(traversal).success, false);
  const root = await mkdtemp(join(tmpdir(), 'capture-reader-'));
  try {
    const path = join(root, 'capture.json');
    await assert.rejects(loadCapture(path), /ENOENT/);
    await writeFile(path, '{broken');
    await assert.rejects(loadCapture(path), SyntaxError);
    await writeFile(path, '{}');
    await assert.rejects(loadCapture(path), /schemaVersion/);
    await writeFile(path, JSON.stringify(unitCapture()));
    assert.deepEqual(await loadCapture(path), unitCapture());
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('review capture rejects broken causality, stale review and incomparable benchmarks', async t => {
  const mutations: Record<string, Mutation> = {
    'wrong forward incident': [
      'Forward decision must belong to the incident',
      value => {
        value.signals[0]!.decision.incidentId = 'unrelated';
      },
    ],
    'unrelated citation': [
      'Investigation must cite bound incident evidence',
      value => {
        value.signals[0]!.investigation.citations = ['observability:other:summary'];
      },
    ],
    'wrong Factory destination': [
      'Signal factoryProjectId must match its trusted destination',
      value => {
        value.signals[0]!.factoryProjectId = 'other-project';
      },
    ],
    'unrelated investigation': [
      'Repair approval must identify the investigated report',
      value => {
        value.repair.approval.investigationId = 'other-report';
      },
    ],
    'regression against the template revision': [
      'Regression must fail on the application baseline revision',
      value => {
        const wrongBaseline = value.destinations.templateRevision;
        value.repair.regression.before.revision = wrongBaseline;
        value.performanceRepair.regression.before.revision = wrongBaseline;
        value.benchmark.before.revision = wrongBaseline;
      },
    ],
    'stale tested revision': [
      'Verification must cover the passing revision',
      value => {
        value.repair.verification.revision = 'e'.repeat(40);
      },
    ],
    'stale reviewed revision': [
      'Review must cover the verified revision',
      value => {
        value.repair.review.revision = 'e'.repeat(40);
      },
    ],
    'unreviewed PR head': [
      'PR head must be the reviewed revision',
      value => {
        value.repair.pullRequest.headRevision = 'e'.repeat(40);
      },
    ],
    'wrong PR destination': [
      'PR URL must identify the destination repository',
      value => {
        value.repair.pullRequest.url = 'https://github.com/other/repo/pull/1';
      },
    ],
    'self review': [
      'Capture an independent reviewer',
      value => {
        value.repair.review.actor = value.repair.implementationActor;
      },
    ],
    'different workload': [
      'Benchmark inputs must match',
      value => {
        value.benchmark.after.inputs.workload = 1;
      },
    ],
    'different operation': [
      'Benchmark operations must match',
      value => {
        value.benchmark.after.operation = 'other';
      },
    ],
    'different sample count': [
      'Benchmark sample counts must match',
      value => {
        value.benchmark.after.samples.push(3);
      },
    ],
    'different units': [
      'Benchmark units must match',
      value => {
        value.benchmark.after.unit = 's';
      },
    ],
  };
  for (const [name, [expected, mutate]] of Object.entries(mutations))
    await t.test(name, () => {
      const capture = unitCapture();
      mutate(capture);
      expectRejection(capture, expected, verifyReview);
    });
});

test('provider capture rejects cross-scope duplicates, core edits and source changes for an outage', async t => {
  const mutations: Record<string, Mutation> = {
    'webhook only': [
      'Duplicate proof requires both poll and webhook',
      value => {
        value.duplicate.deliveries[1]!.transport = 'webhook';
      },
    ],
    'different installation': [
      'Duplicate delivery must preserve scoped installation',
      value => {
        value.duplicate.deliveries[1]!.installation = 'other';
      },
    ],
    'two cards': [
      'Both transports must leave exactly one scoped card',
      value => {
        value.duplicate.scopedWorkItemIds.push('duplicate-card');
      },
    ],
    'Sentry as second provider': [
      'Extension must use a second provider',
      value => {
        value.signals[2]!.provider = 'sentry';
      },
    ],
    'core edit': [
      'Provider extension must use public adapter/configuration boundaries without core changes',
      value => {
        value.extension.changedPaths.push('src/core/observability.ts');
      },
    ],
    'unrelated outage report': [
      'Outage report must identify the investigation',
      value => {
        value.dependency.reportId = 'other-report';
      },
    ],
    'outage source edit': [
      'External dependency investigation must make zero source changes',
      value => {
        value.dependency.changedPaths.push('src/scenarios/external-dependency.mjs');
      },
    ],
    'outage commit change': [
      'Outage must preserve the source revision',
      value => {
        value.dependency.afterRevision = 'e'.repeat(40);
      },
    ],
  };
  for (const [name, [expected, mutate]] of Object.entries(mutations))
    await t.test(name, () => {
      const capture = unitCapture();
      mutate(capture);
      expectRejection(capture, expected, verifyProviderExtension);
    });
});

test('replay capture rejects a mismatched baseline, reused occurrences and lost investigation history', async t => {
  const mutations: Record<string, Mutation> = {
    'different regression baseline': [
      'Replay must restore the regression baseline',
      value => {
        value.repair.regression.before.revision = value.destinations.templateRevision;
      },
    ],
    'same occurrence': [
      'Replay requires a distinct provider occurrence',
      value => {
        value.replay.occurrenceId = value.signals[0]!.occurrenceId;
      },
    ],
    'different issue': [
      'Replay must preserve original scoped issueId',
      value => {
        value.replay.issueId = 'other-issue';
      },
    ],
    'different card': [
      'Replay must preserve original scoped workItemId',
      value => {
        value.replay.workItemId = 'other-card';
      },
    ],
    'not restored': [
      'Replay must restore the faulty revision',
      value => {
        value.replay.replayRevision = value.replay.repairedRevision;
      },
    ],
    'citation points to the repair': [
      'Replay must identify the original faulty source',
      value => {
        const { repairedRevision, faultRegion } = value.replay;
        value.signals[0]!.investigation.citations = [
          value.signals[0]!.investigation.citations[0]!,
          `repository:${value.destinations.repository}:${repairedRevision}:${faultRegion.path}`,
        ];
      },
    ],
    'different file at the same path': [
      'Replay must identify the original faulty source',
      value => {
        value.replay.faultRegion.baselineBlobSha = 'f'.repeat(40);
      },
    ],
    'commit used as a blob': [
      'The faulty file must be identified by its Git blob SHA',
      value => {
        value.replay.faultRegion.baselineBlobSha = value.replay.repairedRevision;
      },
    ],
    'different faulty source': [
      'Replay must restore the original faulty region',
      value => {
        value.replay.faultRegion.replaySha256 = 'd'.repeat(64);
      },
    ],
    'before repair': [
      'Replay observation must follow verified repair',
      value => {
        value.replay.observedAt = '2026-12-10T12:05:00Z';
      },
    ],
    'missing report': [
      'Original investigation must remain on the card',
      value => {
        value.replay.retainedInvestigationIds = ['unrelated-report'];
      },
    ],
    'lost findings': [
      'Earlier findings must remain readable',
      value => {
        value.replay.earlierFindings = 'replacement';
      },
    ],
  };
  for (const [name, [expected, mutate]] of Object.entries(mutations))
    await t.test(name, () => {
      const capture = unitCapture();
      mutate(capture);
      expectRejection(capture, expected, verifyReplay);
    });
});

test('report-only duplicate proof can retain its own card beside the authorized repair journey', () => {
  const capture = captureSchema.parse(unitCaptureWithSeparateDuplicateScenario());
  verifyProviderExtension(capture);
  assert.equal(verifyReview(capture).delta, -150);
  verifyReplay(capture);
  assert.notEqual(capture.duplicate.scenario!.workItemId, capture.repair.approval.workItemId);
});

test('separate duplicate proof rejects mixed delivery identities and unbound evidence', async t => {
  const mutations: Record<string, Mutation> = {
    'wrong signal reference': [
      'Duplicate proof must identify its own signal',
      value => {
        value.duplicate.signalId = value.signals[0]!.id;
      },
    ],
    'wrong Factory destination': [
      'Signal factoryProjectId must match its trusted destination',
      value => {
        value.duplicate.scenario!.factoryProjectId = 'other-project';
      },
    ],
    'wrong repository': [
      'Signal repository must match its trusted destination',
      value => {
        value.duplicate.scenario!.repository = 'other/repo';
      },
    ],
    'wrong Sentry project': [
      'Sentry project must match the destination',
      value => {
        value.duplicate.scenario!.project = 'other-project';
      },
    ],
    'mixed connection': [
      'Duplicate delivery must preserve scoped connection',
      value => {
        value.duplicate.deliveries[0]!.connection = value.signals[0]!.connection;
      },
    ],
    'mixed incident': [
      'Duplicate delivery must preserve scoped incidentId',
      value => {
        value.duplicate.deliveries[0]!.incidentId = value.signals[0]!.incidentId;
      },
    ],
    'mixed card': [
      'Duplicate delivery must preserve scoped workItemId',
      value => {
        value.duplicate.deliveries[0]!.workItemId = value.signals[0]!.workItemId;
      },
    ],
    'mixed installation': [
      'Duplicate delivery must preserve scoped installation',
      value => {
        value.duplicate.deliveries[1]!.installation = 'other-installation';
      },
    ],
    'mixed issue': [
      'Duplicate delivery must preserve scoped issueId',
      value => {
        value.duplicate.deliveries[1]!.issueId = 'other-issue';
      },
    ],
    'two webhook receipts': [
      'Duplicate proof requires both poll and webhook',
      value => {
        value.duplicate.deliveries[1]!.transport = 'webhook';
      },
    ],
    'repair card in scoped list': [
      'Both transports must leave exactly one scoped card',
      value => {
        value.duplicate.scopedWorkItemIds = [value.signals[0]!.workItemId];
      },
    ],
    'repeated scoped card': [
      'Both transports must leave exactly one scoped card',
      value => {
        value.duplicate.scopedWorkItemIds.push(value.duplicate.scenario!.workItemId);
      },
    ],
    'reused decision': [
      'Separate scenario needs its own persisted decision',
      value => {
        value.duplicate.scenario!.decision.id = value.signals[0]!.decision.id;
      },
    ],
    'reused investigation': [
      'Separate scenario needs its own investigation',
      value => {
        value.duplicate.scenario!.investigation.id = value.signals[0]!.investigation.id;
      },
    ],
    'unbound decision': [
      'Forward decision must belong to the incident',
      value => {
        value.duplicate.scenario!.decision.incidentId = value.signals[0]!.incidentId;
      },
    ],
    'unbound investigation': [
      'Investigation must belong to the native work item',
      value => {
        value.duplicate.scenario!.investigation.workItemId = value.signals[0]!.workItemId;
      },
    ],
    'unbound citation': [
      'Investigation must cite bound incident evidence',
      value => {
        value.duplicate.scenario!.investigation.citations = value.signals[0]!.investigation.citations;
      },
    ],
    'missing scenario evidence': [
      { field: 'duplicate.scenario.evidence' },
      value => {
        value.duplicate.scenario!.evidence = '';
      },
    ],
    'missing decision evidence': [
      { field: 'duplicate.scenario.decision.evidence' },
      value => {
        value.duplicate.scenario!.decision.evidence = '';
      },
    ],
    'missing investigation evidence': [
      { field: 'duplicate.scenario.investigation.evidence' },
      value => {
        value.duplicate.scenario!.investigation.evidence = '';
      },
    ],
    'missing transport evidence': [
      { field: 'duplicate.deliveries.1.evidence' },
      value => {
        value.duplicate.deliveries[1]!.evidence = '';
      },
    ],
  };
  for (const [name, [expected, mutate]] of Object.entries(mutations))
    await t.test(name, () => {
      const capture = unitCaptureWithSeparateDuplicateScenario();
      mutate(capture);
      expectRejection(capture, expected, verifyProviderExtension);
    });
});

test('repair approval cannot borrow the separate report-only card or investigation', async t => {
  const mutations: Record<string, Mutation> = {
    'report-only approval card': [
      'Repair approval must identify the investigated card',
      value => {
        value.repair.approval.workItemId = value.duplicate.scenario!.workItemId;
      },
    ],
    'report-only approval investigation': [
      'Repair must not reuse the report-only investigation',
      value => {
        value.repair.approval.investigationId = value.duplicate.scenario!.investigation.id;
      },
    ],
    'report-only card relabeled as repair': [
      'Separate duplicate scenario must retain its own workItemId',
      value => {
        const card = value.duplicate.scenario!.workItemId;
        value.signals[0]!.workItemId = card;
        value.signals[0]!.investigation.workItemId = card;
        value.repair.workItemId = card;
        value.repair.approval.workItemId = card;
        value.repair.pullRequest.workItemId = card;
      },
    ],
  };
  for (const [name, [expected, mutate]] of Object.entries(mutations))
    await t.test(name, () => {
      const capture = unitCaptureWithSeparateDuplicateScenario();
      mutate(capture);
      expectRejection(capture, expected, verifyReview);
    });
});

test('performance proof preserves a substantiated confirmed-defect classification', () => {
  const capture = unitCapture();
  capture.signals[1]!.investigation.classification = 'confirmed_defect';
  assert.equal(verifyReview(captureSchema.parse(capture)).delta, -150);
});

test('performance proof rejects an unsupported diagnosis, unapproved repair or misleading improvement', async t => {
  const mutations: Record<string, Mutation> = {
    'exception relabeled as performance': [
      'Performance proof needs a normalized performance or metric signal',
      value => {
        value.signals[1]!.kind = 'exception';
      },
    ],
    'unsupported classification': [
      'Performance proof needs an actionable diagnosis',
      value => {
        value.signals[1]!.investigation.classification = 'external_dependency';
      },
    ],
    'missing observation': [
      'Performance proof needs a cited observation and repository diagnosis',
      value => {
        delete value.signals[1]!.measurement;
      },
    ],
    'zero observed duration': [
      { field: 'signals.1.measurement.current' },
      value => {
        value.signals[1]!.measurement!.current = 0;
      },
    ],
    'different observed time': [
      'Measurement must belong to the captured observation',
      value => {
        value.signals[1]!.measurement!.observedAt = '2026-12-10T11:00:00Z';
      },
    ],
    'uncited observation': [
      'Observed duration must be cited by the investigation',
      value => {
        value.signals[1]!.measurement!.citation = 'observability:performance-incident:v2:summary';
      },
    ],
    'cross-incident observation': [
      'Observed duration citation must belong to this incident',
      value => {
        const citation = 'observability:error-incident:v1:summary';
        value.signals[1]!.measurement!.citation = citation;
        value.signals[1]!.investigation.citations.push(citation);
      },
    ],
    'non-measurement citation': [
      'Observed duration must cite summary or metrics',
      value => {
        const citation = 'observability:performance-incident:v1:release';
        value.signals[1]!.measurement!.citation = citation;
        value.signals[1]!.investigation.citations.push(citation);
      },
    ],
    'missing repository diagnosis': [
      'Performance proof needs a cited observation and repository diagnosis',
      value => {
        delete value.signals[1]!.investigation.repositoryDiagnosis;
      },
    ],
    'diagnosis absent from actual report': [
      'Repository diagnosis must be retained in the actual report',
      value => {
        value.signals[1]!.investigation.repositoryDiagnosis!.finding = 'Unrecorded explanation';
      },
    ],
    'uncited repository diagnosis': [
      'Repository diagnosis citation must be retained in the actual report',
      value => {
        value.signals[1]!.investigation.repositoryDiagnosis!.citations = [
          'repository:example/shopping-list:unknown:other.mjs',
        ];
      },
    ],
    'different repository diagnosis': [
      'Repository diagnosis must cite the trusted repository',
      value => {
        const citation = 'repository:other/repo:unknown:latency.mjs';
        value.signals[1]!.investigation.repositoryDiagnosis!.citations = [citation];
        value.signals[1]!.investigation.citations.push(citation);
      },
    ],
    'wrong performance signal': [
      'Performance repair must bind to its signal',
      value => {
        value.performanceRepair.signalId = value.signals[0]!.id;
      },
    ],
    'wrong performance card': [
      'Performance repair must bind to its card',
      value => {
        value.performanceRepair.workItemId = value.signals[0]!.workItemId;
      },
    ],
    'borrowed error approval': [
      'Performance approval must bind to its card',
      value => {
        value.performanceRepair.approval.workItemId = value.signals[0]!.workItemId;
      },
    ],
    'borrowed error investigation': [
      'Performance approval must bind to its report',
      value => {
        value.performanceRepair.approval.investigationId = value.signals[0]!.investigation.id;
      },
    ],
    'approval before observation': [
      'Performance approval must follow its observation',
      value => {
        value.performanceRepair.approval.approvedAt = '2026-12-10T11:00:00Z';
      },
    ],
    'approval after verification': [
      'Reviewed performance verification must follow approval',
      value => {
        value.performanceRepair.approval.approvedAt = '2026-12-10T12:30:00Z';
      },
    ],
    'missing approval evidence': [
      { field: 'performanceRepair.approval.evidence' },
      value => {
        value.performanceRepair.approval.evidence = '';
      },
    ],
    'no failing regression': [
      { field: 'performanceRepair.regression.before.exitCode' },
      value => {
        value.performanceRepair.regression.before.exitCode = 0;
      },
    ],
    'wrong failing baseline': [
      'Performance regression must start on the same baseline',
      value => {
        value.performanceRepair.regression.before.revision = 'e'.repeat(40);
      },
    ],
    'passing regression on different SHA': [
      'Performance regression must pass on the reviewed SHA',
      value => {
        value.performanceRepair.regression.after.revision = 'e'.repeat(40);
      },
    ],
    'review of different performance SHA': [
      'Performance change must be reviewed on the verified SHA',
      value => {
        value.performanceRepair.reviewedRevision = 'e'.repeat(40);
      },
    ],
    'different performance PR': [
      'Reviewed PR must contain the performance repair',
      value => {
        value.performanceRepair.pullRequestUrl = 'https://github.com/example/shopping-list/pull/2';
      },
    ],
    'wrong observed workload': [
      'Benchmark workload must match the observed performance scenario',
      value => {
        value.signals[1]!.measurement!.workload = 1;
      },
    ],
    'wrong observed unit': [
      'Benchmark unit must match the observed duration',
      value => {
        value.signals[1]!.measurement!.unit = 's';
      },
    ],
    'no improvement': [
      'Matched performance measurements must improve',
      value => {
        value.benchmark.after.samples = [...value.benchmark.before.samples];
      },
    ],
    'slower after repair': [
      'Matched performance measurements must improve',
      value => {
        value.benchmark.after.samples = [210, 220];
      },
    ],
    'changed result': [
      'Performance improvement must preserve successful outcomes',
      value => {
        value.benchmark.after.outcomes[0]!.result = 20;
      },
    ],
    'same incorrect result': [
      'Matched runs must preserve the authorized expected outcome',
      value => {
        for (const row of [...value.benchmark.before.outcomes, ...value.benchmark.after.outcomes]) row.result = 20;
      },
    ],
    'missing sample outcome': [
      { field: 'benchmark.after.outcomes' },
      value => {
        value.benchmark.after.outcomes.pop();
      },
    ],
    'missing expected-outcome evidence': [
      { field: 'performanceRepair.expectedOutcome.evidence' },
      value => {
        value.performanceRepair.expectedOutcome.evidence = '';
      },
    ],
  };
  for (const [name, [expected, mutate]] of Object.entries(mutations))
    await t.test(name, () => {
      const capture = unitCapture();
      capture.signals[1]!.investigation.classification = 'confirmed_defect';
      mutate(capture);
      expectRejection(capture, expected, verifyReview);
    });
});

test('coordinated error identity cannot stand in for the separate performance referral and approval', () => {
  const capture = unitCapture();
  const error = capture.signals[0]!;
  const performance = capture.signals[1]!;
  for (const key of ['issueId', 'occurrenceId', 'incidentId', 'workItemId', 'observedAt'] as const)
    performance[key] = error[key];
  performance.decision = structuredClone(error.decision);
  Object.assign(performance.investigation, {
    id: error.investigation.id,
    incidentId: error.incidentId,
    workItemId: error.workItemId,
    classification: 'confirmed_defect',
  });
  performance.investigation.citations[0] = error.investigation.citations[0]!;
  performance.measurement!.observedAt = error.observedAt;
  performance.measurement!.citation = error.investigation.citations[0]!;
  capture.performanceRepair.workItemId = error.workItemId;
  capture.performanceRepair.approval = structuredClone(capture.repair.approval);
  assert.throws(() => verifyReview(captureSchema.parse(capture)), /distinct/);
});

test('each error and performance referral identity and approval must remain distinct', async t => {
  const mutations: Record<string, Mutation> = {
    'same occurrence': [
      'Error and performance need distinct occurrenceId',
      value => {
        value.signals[1]!.occurrenceId = value.signals[0]!.occurrenceId;
      },
    ],
    'same incident': [
      'Error and performance need distinct incidentId',
      value => {
        const performance = value.signals[1]!;
        performance.incidentId = value.signals[0]!.incidentId;
        performance.investigation.incidentId = performance.decision.incidentId = performance.incidentId;
        performance.investigation.citations.push(value.signals[0]!.investigation.citations[0]!);
      },
    ],
    'same card': [
      'Error and performance need distinct workItemId',
      value => {
        value.signals[1]!.investigation.workItemId = value.signals[1]!.workItemId = value.signals[0]!.workItemId;
      },
    ],
    'same forward decision': [
      'Error and performance need distinct forward decisions',
      value => {
        value.signals[1]!.decision.id = value.signals[0]!.decision.id;
      },
    ],
    'same investigation': [
      'Error and performance need distinct investigations',
      value => {
        value.signals[1]!.investigation.id = value.signals[0]!.investigation.id;
      },
    ],
    'same approval': [
      'Error and performance need distinct repair approvals',
      value => {
        value.performanceRepair.approval.id = value.repair.approval.id;
      },
    ],
    'missing approval identity': [
      { field: 'performanceRepair.approval.id' },
      value => {
        value.performanceRepair.approval.id = '';
      },
    ],
  };
  for (const [name, [expected, mutate]] of Object.entries(mutations))
    await t.test(name, () => {
      const capture = unitCapture();
      mutate(capture);
      expectRejection(capture, expected, verifyReview);
    });
});
