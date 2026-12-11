import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { unitCapture, unitCaptureWithSeparateDuplicateScenario } from './fixtures/capture.ts';
import {
  captureSchema,
  loadCapture,
  verifyProviderExtension,
  verifyReplay,
  verifyReview,
} from './helpers/capture-validation.ts';
import type { Capture } from './helpers/capture-validation.ts';

test('capture verifier calculates measured change and accepts complete linked unit data', () => {
  const capture = captureSchema.parse(unitCapture());
  assert.deepEqual(verifyReview(capture), { beforeMean: 187.5, afterMean: 37.5, delta: -150, unit: 'ms' });
  verifyProviderExtension(capture);
  verifyReplay(capture);
});

test('capture reader fails closed for absent, malformed and repository-local records', async () => {
  await assert.rejects(loadCapture(''), /F6_EVIDENCE_PATH/);
  await assert.rejects(loadCapture('relative.json'), /absolute path/);
  await assert.rejects(
    loadCapture(new URL('./fixtures/capture.ts', import.meta.url).pathname),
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
  const mutations: Record<string, (capture: Capture) => void> = {
    'wrong forward incident': value => {
      value.signals[0]!.decision.incidentId = 'unrelated';
    },
    'unrelated citation': value => {
      value.signals[0]!.investigation.citations = ['observability:other:summary'];
    },
    'wrong Factory destination': value => {
      value.signals[0]!.factoryProjectId = 'other-project';
    },
    'unrelated investigation': value => {
      value.repair.approval.investigationId = 'other-report';
    },
    'stale tested revision': value => {
      value.repair.verification.revision = 'e'.repeat(40);
    },
    'stale reviewed revision': value => {
      value.repair.review.revision = 'e'.repeat(40);
    },
    'unreviewed PR head': value => {
      value.repair.pullRequest.headRevision = 'e'.repeat(40);
    },
    'wrong PR destination': value => {
      value.repair.pullRequest.url = 'https://github.com/other/repo/pull/1';
    },
    'self review': value => {
      value.repair.review.actor = value.repair.implementationActor;
    },
    'different workload': value => {
      value.benchmark.after.inputs.workload = 1;
    },
    'different operation': value => {
      value.benchmark.after.operation = 'other';
    },
    'different sample count': value => {
      value.benchmark.after.samples.push(3);
    },
    'different units': value => {
      value.benchmark.after.unit = 's';
    },
  };
  for (const [name, mutate] of Object.entries(mutations))
    await t.test(name, () => {
      const capture = unitCapture();
      mutate(capture);
      assert.throws(() => verifyReview(capture));
    });
});

test('provider capture rejects cross-scope duplicates, core edits and source changes for an outage', async t => {
  const mutations: Record<string, (capture: Capture) => void> = {
    'webhook only': value => {
      value.duplicate.deliveries[1]!.transport = 'webhook';
    },
    'different installation': value => {
      value.duplicate.deliveries[1]!.installation = 'other';
    },
    'two cards': value => {
      value.duplicate.scopedWorkItemIds.push('duplicate-card');
    },
    'Sentry as second provider': value => {
      value.signals[2]!.provider = 'sentry';
    },
    'core edit': value => {
      value.extension.changedPaths.push('src/core/observability.ts');
    },
    'unrelated outage report': value => {
      value.dependency.reportId = 'other-report';
    },
    'outage source edit': value => {
      value.dependency.changedPaths.push('src/scenarios/external-dependency.mjs');
    },
    'outage commit change': value => {
      value.dependency.afterRevision = 'e'.repeat(40);
    },
  };
  for (const [name, mutate] of Object.entries(mutations))
    await t.test(name, () => {
      const capture = unitCapture();
      mutate(capture);
      assert.throws(() => verifyProviderExtension(capture));
    });
});

test('replay capture rejects reused occurrences and lost investigation history', async t => {
  const mutations: Record<string, (capture: Capture) => void> = {
    'same occurrence': value => {
      value.replay.occurrenceId = value.signals[0]!.occurrenceId;
    },
    'different issue': value => {
      value.replay.issueId = 'other-issue';
    },
    'different card': value => {
      value.replay.workItemId = 'other-card';
    },
    'not restored': value => {
      value.replay.replayRevision = value.replay.repairedRevision;
    },
    'before repair': value => {
      value.replay.observedAt = '2026-12-10T12:05:00Z';
    },
    'missing report': value => {
      value.replay.retainedInvestigationIds = ['unrelated-report'];
    },
    'lost findings': value => {
      value.replay.earlierFindings = 'replacement';
    },
  };
  for (const [name, mutate] of Object.entries(mutations))
    await t.test(name, () => {
      const capture = unitCapture();
      mutate(capture);
      assert.throws(() => verifyReplay(capture));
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
  const mutations: Record<string, (capture: Capture) => void> = {
    'wrong signal reference': value => {
      value.duplicate.signalId = value.signals[0]!.id;
    },
    'wrong Factory destination': value => {
      value.duplicate.scenario!.factoryProjectId = 'other-project';
    },
    'wrong repository': value => {
      value.duplicate.scenario!.repository = 'other/repo';
    },
    'wrong Sentry project': value => {
      value.duplicate.scenario!.project = 'other-project';
    },
    'mixed connection': value => {
      value.duplicate.deliveries[0]!.connection = value.signals[0]!.connection;
    },
    'mixed incident': value => {
      value.duplicate.deliveries[0]!.incidentId = value.signals[0]!.incidentId;
    },
    'mixed card': value => {
      value.duplicate.deliveries[0]!.workItemId = value.signals[0]!.workItemId;
    },
    'mixed installation': value => {
      value.duplicate.deliveries[1]!.installation = 'other-installation';
    },
    'mixed issue': value => {
      value.duplicate.deliveries[1]!.issueId = 'other-issue';
    },
    'two webhook receipts': value => {
      value.duplicate.deliveries[1]!.transport = 'webhook';
    },
    'repair card in scoped list': value => {
      value.duplicate.scopedWorkItemIds = [value.signals[0]!.workItemId];
    },
    'repeated scoped card': value => {
      value.duplicate.scopedWorkItemIds.push(value.duplicate.scenario!.workItemId);
    },
    'reused decision': value => {
      value.duplicate.scenario!.decision.id = value.signals[0]!.decision.id;
    },
    'reused investigation': value => {
      value.duplicate.scenario!.investigation.id = value.signals[0]!.investigation.id;
    },
    'unbound decision': value => {
      value.duplicate.scenario!.decision.incidentId = value.signals[0]!.incidentId;
    },
    'unbound investigation': value => {
      value.duplicate.scenario!.investigation.workItemId = value.signals[0]!.workItemId;
    },
    'unbound citation': value => {
      value.duplicate.scenario!.investigation.citations = value.signals[0]!.investigation.citations;
    },
    'missing scenario evidence': value => {
      value.duplicate.scenario!.evidence = '';
    },
    'missing decision evidence': value => {
      value.duplicate.scenario!.decision.evidence = '';
    },
    'missing investigation evidence': value => {
      value.duplicate.scenario!.investigation.evidence = '';
    },
    'missing transport evidence': value => {
      value.duplicate.deliveries[1]!.evidence = '';
    },
  };
  for (const [name, mutate] of Object.entries(mutations))
    await t.test(name, () => {
      const capture = unitCaptureWithSeparateDuplicateScenario();
      mutate(capture);
      assert.throws(() => verifyProviderExtension(captureSchema.parse(capture)));
    });
});

test('repair approval cannot borrow the separate report-only card or investigation', async t => {
  const mutations: Record<string, (capture: Capture) => void> = {
    'report-only approval card': value => {
      value.repair.approval.workItemId = value.duplicate.scenario!.workItemId;
    },
    'report-only approval investigation': value => {
      value.repair.approval.investigationId = value.duplicate.scenario!.investigation.id;
    },
    'report-only card relabeled as repair': value => {
      const card = value.duplicate.scenario!.workItemId;
      value.signals[0]!.workItemId = card;
      value.signals[0]!.investigation.workItemId = card;
      value.repair.workItemId = card;
      value.repair.approval.workItemId = card;
      value.repair.pullRequest.workItemId = card;
    },
  };
  for (const [name, mutate] of Object.entries(mutations))
    await t.test(name, () => {
      const capture = unitCaptureWithSeparateDuplicateScenario();
      mutate(capture);
      assert.throws(() => verifyReview(captureSchema.parse(capture)));
    });
});

test('performance proof preserves a substantiated confirmed-defect classification', () => {
  const capture = unitCapture();
  capture.signals[1]!.investigation.classification = 'confirmed_defect';
  assert.equal(verifyReview(captureSchema.parse(capture)).delta, -150);
  assert.equal(capture.signals[1]!.investigation.classification, 'confirmed_defect');
});

test('performance proof rejects an unsupported diagnosis, unapproved repair or misleading improvement', async t => {
  const mutations: Record<string, (capture: Capture) => void> = {
    'exception relabeled as performance': value => {
      value.signals[1]!.kind = 'exception';
    },
    'unsupported classification': value => {
      value.signals[1]!.investigation.classification = 'external_dependency';
    },
    'missing observation': value => {
      delete value.signals[1]!.measurement;
    },
    'zero observed duration': value => {
      value.signals[1]!.measurement!.current = 0;
    },
    'different observed time': value => {
      value.signals[1]!.measurement!.observedAt = '2026-12-10T11:00:00Z';
    },
    'uncited observation': value => {
      value.signals[1]!.measurement!.citation = 'observability:performance-incident:v2:summary';
    },
    'cross-incident observation': value => {
      const citation = 'observability:error-incident:v1:summary';
      value.signals[1]!.measurement!.citation = citation;
      value.signals[1]!.investigation.citations.push(citation);
    },
    'non-measurement citation': value => {
      const citation = 'observability:performance-incident:v1:release';
      value.signals[1]!.measurement!.citation = citation;
      value.signals[1]!.investigation.citations.push(citation);
    },
    'missing repository diagnosis': value => {
      delete value.signals[1]!.investigation.repositoryDiagnosis;
    },
    'diagnosis absent from actual report': value => {
      value.signals[1]!.investigation.repositoryDiagnosis!.finding = 'Unrecorded explanation';
    },
    'uncited repository diagnosis': value => {
      value.signals[1]!.investigation.repositoryDiagnosis!.citations = [
        'repository:example/shopping-list:unknown:other.mjs',
      ];
    },
    'different repository diagnosis': value => {
      const citation = 'repository:other/repo:unknown:latency.mjs';
      value.signals[1]!.investigation.repositoryDiagnosis!.citations = [citation];
      value.signals[1]!.investigation.citations.push(citation);
    },
    'wrong performance signal': value => {
      value.performanceRepair.signalId = value.signals[0]!.id;
    },
    'wrong performance card': value => {
      value.performanceRepair.workItemId = value.signals[0]!.workItemId;
    },
    'borrowed error approval': value => {
      value.performanceRepair.approval.workItemId = value.signals[0]!.workItemId;
    },
    'borrowed error investigation': value => {
      value.performanceRepair.approval.investigationId = value.signals[0]!.investigation.id;
    },
    'approval before observation': value => {
      value.performanceRepair.approval.approvedAt = '2026-12-10T11:00:00Z';
    },
    'approval after verification': value => {
      value.performanceRepair.approval.approvedAt = '2026-12-10T12:30:00Z';
    },
    'missing approval evidence': value => {
      value.performanceRepair.approval.evidence = '';
    },
    'no failing regression': value => {
      value.performanceRepair.regression.before.exitCode = 0;
    },
    'wrong failing baseline': value => {
      value.performanceRepair.regression.before.revision = 'e'.repeat(40);
    },
    'passing regression on different SHA': value => {
      value.performanceRepair.regression.after.revision = 'e'.repeat(40);
    },
    'review of different performance SHA': value => {
      value.performanceRepair.reviewedRevision = 'e'.repeat(40);
    },
    'different performance PR': value => {
      value.performanceRepair.pullRequestUrl = 'https://github.com/example/shopping-list/pull/2';
    },
    'wrong observed workload': value => {
      value.signals[1]!.measurement!.workload = 1;
    },
    'wrong observed unit': value => {
      value.signals[1]!.measurement!.unit = 's';
    },
    'no improvement': value => {
      value.benchmark.after.samples = [...value.benchmark.before.samples];
    },
    'slower after repair': value => {
      value.benchmark.after.samples = [210, 220];
    },
    'changed result': value => {
      value.benchmark.after.outcomes[0]!.result = 20;
    },
    'same incorrect result': value => {
      for (const row of [...value.benchmark.before.outcomes, ...value.benchmark.after.outcomes]) row.result = 20;
    },
    'missing sample outcome': value => {
      value.benchmark.after.outcomes.pop();
    },
    'missing expected-outcome evidence': value => {
      value.performanceRepair.expectedOutcome.evidence = '';
    },
  };
  for (const [name, mutate] of Object.entries(mutations))
    await t.test(name, () => {
      const capture = unitCapture();
      capture.signals[1]!.investigation.classification = 'confirmed_defect';
      mutate(capture);
      assert.throws(() => verifyReview(captureSchema.parse(capture)));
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

test('distinct defect referrals and approvals can share one reviewed PR and SHA', () => {
  const capture = unitCapture();
  assert.notEqual(capture.repair.approval.id, capture.performanceRepair.approval.id);
  assert.equal(capture.performanceRepair.pullRequestUrl, capture.repair.pullRequest.url);
  assert.equal(capture.performanceRepair.reviewedRevision, capture.repair.review.revision);
  assert.equal(verifyReview(captureSchema.parse(capture)).delta, -150);
});

test('each error and performance referral identity and approval must remain distinct', async t => {
  const mutations: Record<string, (capture: Capture) => void> = {
    'same occurrence': value => {
      value.signals[1]!.occurrenceId = value.signals[0]!.occurrenceId;
    },
    'same incident': value => {
      value.signals[1]!.incidentId = value.signals[0]!.incidentId;
    },
    'same card': value => {
      value.signals[1]!.workItemId = value.signals[0]!.workItemId;
    },
    'same forward decision': value => {
      value.signals[1]!.decision.id = value.signals[0]!.decision.id;
    },
    'same investigation': value => {
      value.signals[1]!.investigation.id = value.signals[0]!.investigation.id;
    },
    'same approval': value => {
      value.performanceRepair.approval.id = value.repair.approval.id;
    },
    'missing approval identity': value => {
      value.performanceRepair.approval.id = '';
    },
  };
  for (const [name, mutate] of Object.entries(mutations))
    await t.test(name, () => {
      const capture = unitCapture();
      mutate(capture);
      assert.throws(() => verifyReview(captureSchema.parse(capture)));
    });
});
