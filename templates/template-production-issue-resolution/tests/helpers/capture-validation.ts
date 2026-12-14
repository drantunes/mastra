import assert from 'node:assert/strict';
import { access, readFile, realpath } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';

const text = z.string().trim().min(1);
const sha = z.string().regex(/^[a-f0-9]{40}$/);
const sha256 = z.string().regex(/^[a-f0-9]{64}$/);
const timestamp = z.iso.datetime({ offset: true });

function normalizedInstant(value: string) {
  // Date normalizes the offset but truncates fractions to milliseconds.
  const fraction = /\.(\d+)/.exec(value)?.[1]?.replace(/0+$/, '') ?? '';
  return [Date.parse(value.replace(/\.\d+/, '')), fraction] as const;
}

function compareInstants(left: string, right: string) {
  const [leftSecond, leftFraction] = normalizedInstant(left);
  const [rightSecond, rightFraction] = normalizedInstant(right);
  return leftSecond === rightSecond
    ? Number(leftFraction > rightFraction) - Number(leftFraction < rightFraction)
    : leftSecond - rightSecond;
}
const sourcePath = text.refine(
  value => !value.startsWith('/') && !value.includes('\\') && !value.split('/').includes('..'),
  'Source paths must be relative without traversal',
);
const reference = z.object({ evidence: text });
const signal = reference.extend({
  id: text,
  role: z.enum(['error', 'performance', 'extension', 'dependency']),
  kind: text.optional(),
  measurement: reference
    .extend({
      current: z.number().finite().positive(),
      operation: text,
      unit: text,
      workload: z.number().int().positive(),
      observedAt: timestamp,
      citation: text,
    })
    .optional(),
  provider: text,
  connection: text,
  installation: text,
  project: text,
  issueId: text,
  occurrenceId: text,
  observedAt: timestamp,
  incidentId: text,
  factoryOrgId: text,
  factoryProjectId: text,
  repository: text,
  workItemId: text,
  decision: reference.extend({ id: text, disposition: z.literal('forward'), reason: text, incidentId: text }),
  investigation: reference.extend({
    id: text,
    incidentId: text,
    workItemId: text,
    classification: z.enum(['confirmed_defect', 'performance_regression', 'external_dependency']),
    findings: text,
    citations: z.array(text).min(1),
    repositoryDiagnosis: reference.extend({ finding: text, citations: z.array(text).min(1) }).optional(),
  }),
});
const duplicateScenario = signal.omit({ role: true }).extend({
  provider: z.literal('sentry'),
  remediation: z.literal('report-only'),
});
const measurement = reference.extend({
  revision: sha,
  operation: text,
  inputs: z.record(z.string(), z.json()),
  unit: text,
  samples: z.array(z.number().finite().nonnegative()).min(2),
  outcomes: z.array(z.object({ status: z.literal('ok'), result: z.json() })).min(2),
});
const delivery = reference.extend({
  transport: z.enum(['webhook', 'poll']),
  deliveryId: text,
  provider: text,
  connection: text,
  installation: text,
  project: text,
  issueId: text,
  incidentId: text,
  workItemId: text,
});

const approval = reference.extend({
  id: text,
  actor: text,
  workItemId: text,
  investigationId: text,
  approvedAt: timestamp,
});
const regression = z.object({
  command: text,
  before: reference.extend({ revision: sha, exitCode: z.number().int().min(1).max(255) }),
  after: reference.extend({ revision: sha, exitCode: z.literal(0) }),
});

/** Operator-written index of sanitized captures, never a substitute for the captures themselves. */
export const captureSchema = z.object({
  schemaVersion: z.literal(1),
  capturedAt: timestamp,
  destinations: z.object({
    sentryProject: text,
    factoryOrgId: text,
    factoryProjectId: text,
    repository: text,
    templateRevision: sha,
    appBaselineRevision: sha,
  }),
  signals: z.array(signal).length(4),
  repair: reference.extend({
    signalId: text,
    workItemId: text,
    implementationActor: text,
    approval,
    regression,
    verification: reference.extend({ revision: sha, exitCode: z.literal(0), verifiedAt: timestamp }),
    review: reference.extend({ actor: text, revision: sha, verdict: z.literal('approve'), reviewedAt: timestamp }),
    pullRequest: reference.extend({
      url: z.url(),
      repository: text,
      headRevision: sha,
      workItemId: text,
      issueId: text,
    }),
  }),
  performanceRepair: reference.extend({
    signalId: text,
    workItemId: text,
    approval,
    regression,
    reviewedRevision: sha,
    pullRequestUrl: z.url(),
    expectedOutcome: reference.extend({ status: z.literal('ok'), result: z.json() }),
  }),
  benchmark: z.object({ signalId: text, before: measurement, after: measurement }),
  duplicate: z.object({
    signalId: text,
    scenario: duplicateScenario.optional(),
    deliveries: z.array(delivery).length(2),
    scopedWorkItemIds: z.array(text),
  }),
  extension: reference.extend({ signalId: text, changedPaths: z.array(sourcePath) }),
  dependency: reference.extend({
    signalId: text,
    reportId: text,
    changedPaths: z.array(sourcePath),
    beforeRevision: sha,
    afterRevision: sha,
  }),
  replay: reference.extend({
    signalId: text,
    restoredFromRevision: sha,
    repairedRevision: sha,
    replayRevision: sha,
    faultRegion: reference.extend({
      path: sourcePath,
      baselineSha256: sha256,
      repairedSha256: sha256,
      replaySha256: sha256,
    }),
    observedAt: timestamp,
    provider: text,
    connection: text,
    installation: text,
    project: text,
    issueId: text,
    occurrenceId: text,
    incidentId: text,
    workItemId: text,
    retainedInvestigationIds: z.array(text).min(1),
    earlierFindings: text,
  }),
  productionRecovery: z.discriminatedUnion('status', [
    z.object({ status: z.literal('unknown') }),
    reference.extend({ status: z.literal('observed'), observedAt: timestamp, revision: sha }),
  ]),
});
export type Capture = z.infer<typeof captureSchema>;

export async function loadCapture(path = process.env.LIVE_CAPTURE_PATH): Promise<Capture> {
  assert.ok(
    path && isAbsolute(path),
    'LIVE_CAPTURE_PATH must be an absolute path to an external live capture JSON file',
  );
  const actual = await realpath(path);
  const packageRoot = await realpath(fileURLToPath(new URL('../../', import.meta.url)));
  let boundary = packageRoot;
  for (let directory = packageRoot; ; directory = dirname(directory)) {
    try {
      await access(join(directory, '.git'));
      boundary = directory;
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    if (dirname(directory) === directory) break;
  }
  const inside = relative(boundary, actual);
  assert.ok(inside.startsWith('..' + sep) || isAbsolute(inside), 'Keep live capture records outside the repository');
  return captureSchema.parse(JSON.parse(await readFile(resolve(actual), 'utf8')));
}

function getSignal(capture: Capture, role: Capture['signals'][number]['role']) {
  const matches = capture.signals.filter(value => value.role === role);
  assert.equal(matches.length, 1, `Capture exactly one ${role} signal`);
  assert.equal(new Set(capture.signals.map(value => value.id)).size, 4, 'Signal IDs must be distinct');
  const value = matches[0]!;
  validateSignal(capture, value);
  return value;
}

function validateSignal(capture: Capture, value: Omit<Capture['signals'][number], 'role'>) {
  for (const key of ['factoryOrgId', 'factoryProjectId', 'repository'] as const)
    assert.equal(value[key], capture.destinations[key], `Signal ${key} must match its trusted destination`);
  if (value.provider === 'sentry')
    assert.equal(value.project, capture.destinations.sentryProject, 'Sentry project must match the destination');
  assert.equal(value.decision.incidentId, value.incidentId, 'Forward decision must belong to the incident');
  assert.equal(value.investigation.incidentId, value.incidentId, 'Investigation must belong to the incident');
  assert.equal(value.investigation.workItemId, value.workItemId, 'Investigation must belong to the native work item');
  assert.ok(
    value.investigation.citations.some(citation => citation.startsWith(`observability:${value.incidentId}:`)),
    'Investigation must cite bound incident evidence',
  );
}

function getDuplicateSignal(capture: Capture) {
  const error = getSignal(capture, 'error');
  const scenario = capture.duplicate.scenario;
  const value = scenario || error;
  assert.equal(value.provider, 'sentry', 'Duplicate transport proof must use Sentry');
  assert.equal(capture.duplicate.signalId, value.id, 'Duplicate proof must identify its own signal');
  if (scenario) {
    validateSignal(capture, scenario);
    assert.ok(!capture.signals.some(signal => signal.id === scenario.id), 'Separate scenario needs its own signal ID');
    for (const key of ['connection', 'incidentId', 'workItemId'] as const)
      assert.notEqual(scenario[key], error[key], `Separate duplicate scenario must retain its own ${key}`);
    assert.notEqual(scenario.decision.id, error.decision.id, 'Separate scenario needs its own persisted decision');
    assert.notEqual(scenario.investigation.id, error.investigation.id, 'Separate scenario needs its own investigation');
  }
  return value;
}

export function verifyReview(capture: Capture) {
  const error = getSignal(capture, 'error');
  const performance = getSignal(capture, 'performance');
  assert.equal(error.provider, 'sentry');
  assert.equal(performance.provider, 'sentry');
  for (const key of ['occurrenceId', 'incidentId', 'workItemId'] as const)
    assert.notEqual(performance[key], error[key], `Error and performance need distinct ${key}`);
  assert.notEqual(performance.decision.id, error.decision.id, 'Error and performance need distinct forward decisions');
  assert.notEqual(
    performance.investigation.id,
    error.investigation.id,
    'Error and performance need distinct investigations',
  );
  assert.notEqual(
    capture.performanceRepair.approval.id,
    capture.repair.approval.id,
    'Error and performance need distinct repair approvals',
  );
  assert.equal(error.investigation.classification, 'confirmed_defect');
  assert.ok(
    ['performance', 'metric'].includes(performance.kind || ''),
    'Performance proof needs a normalized performance or metric signal',
  );
  assert.ok(
    ['performance_regression', 'confirmed_defect'].includes(performance.investigation.classification),
    'Performance proof needs an actionable diagnosis',
  );
  const observation = performance.measurement;
  const diagnosis = performance.investigation.repositoryDiagnosis;
  assert.ok(observation && diagnosis, 'Performance proof needs a cited observation and repository diagnosis');
  assert.equal(
    compareInstants(observation.observedAt, performance.observedAt),
    0,
    'Measurement must belong to the captured observation',
  );
  assert.ok(
    performance.investigation.citations.includes(observation.citation),
    'Observed duration must be cited by the investigation',
  );
  assert.ok(
    observation.citation.startsWith(`observability:${performance.incidentId}:`),
    'Observed duration citation must belong to this incident',
  );
  assert.match(observation.citation, /:(summary|metrics)$/, 'Observed duration must cite summary or metrics');
  assert.ok(
    performance.investigation.findings.includes(diagnosis.finding),
    'Repository diagnosis must be retained in the actual report',
  );
  for (const citation of diagnosis.citations) {
    assert.ok(
      citation.startsWith(`repository:${performance.repository}:`),
      'Repository diagnosis must cite the trusted repository',
    );
    assert.ok(
      performance.investigation.citations.includes(citation),
      'Repository diagnosis citation must be retained in the actual report',
    );
  }
  const repair = capture.repair;
  if (capture.duplicate.scenario) {
    const duplicate = getDuplicateSignal(capture);
    for (const workItemId of [repair.workItemId, capture.performanceRepair.workItemId])
      assert.notEqual(workItemId, duplicate.workItemId, 'Repair must not use the report-only duplicate card');
    for (const approval of [repair.approval, capture.performanceRepair.approval])
      assert.notEqual(
        approval.investigationId,
        duplicate.investigation.id,
        'Repair must not reuse the report-only investigation',
      );
  }
  assert.equal(repair.signalId, error.id);
  assert.equal(repair.workItemId, error.workItemId);
  assert.equal(repair.approval.workItemId, error.workItemId, 'Repair approval must identify the investigated card');
  assert.equal(
    repair.approval.investigationId,
    error.investigation.id,
    'Repair approval must identify the investigated report',
  );
  assert.ok(compareInstants(repair.approval.approvedAt, error.observedAt) >= 0, 'Approval must follow the signal');
  assert.equal(
    repair.regression.before.revision,
    capture.destinations.appBaselineRevision,
    'Regression must fail on the application baseline revision',
  );
  assert.notEqual(repair.regression.before.revision, repair.regression.after.revision);
  const revision = repair.regression.after.revision;
  assert.equal(repair.verification.revision, revision, 'Verification must cover the passing revision');
  assert.equal(repair.review.revision, revision, 'Review must cover the verified revision');
  assert.notEqual(repair.review.actor, repair.implementationActor, 'Capture an independent reviewer');
  assert.ok(compareInstants(repair.verification.verifiedAt, repair.approval.approvedAt) >= 0);
  assert.ok(compareInstants(repair.review.reviewedAt, repair.verification.verifiedAt) >= 0);
  assert.equal(repair.pullRequest.headRevision, revision, 'PR head must be the reviewed revision');
  assert.equal(repair.pullRequest.repository, capture.destinations.repository);
  const url = new URL(repair.pullRequest.url);
  assert.equal(url.origin, 'https://github.com');
  assert.match(url.pathname, /^\/[^/]+\/[^/]+\/pull\/\d+$/);
  assert.equal(
    url.pathname.split('/').slice(1, 3).join('/'),
    capture.destinations.repository,
    'PR URL must identify the destination repository',
  );
  assert.equal(repair.pullRequest.workItemId, error.workItemId);
  assert.equal(repair.pullRequest.issueId, error.issueId);
  const performanceRepair = capture.performanceRepair;
  assert.equal(performanceRepair.signalId, performance.id, 'Performance repair must bind to its signal');
  assert.equal(performanceRepair.workItemId, performance.workItemId, 'Performance repair must bind to its card');
  assert.equal(
    performanceRepair.approval.workItemId,
    performance.workItemId,
    'Performance approval must bind to its card',
  );
  assert.equal(
    performanceRepair.approval.investigationId,
    performance.investigation.id,
    'Performance approval must bind to its report',
  );
  assert.ok(
    compareInstants(performanceRepair.approval.approvedAt, performance.observedAt) >= 0,
    'Performance approval must follow its observation',
  );
  assert.ok(
    compareInstants(repair.verification.verifiedAt, performanceRepair.approval.approvedAt) >= 0,
    'Reviewed performance verification must follow approval',
  );
  assert.equal(
    performanceRepair.regression.before.revision,
    repair.regression.before.revision,
    'Performance regression must start on the same baseline',
  );
  assert.equal(
    performanceRepair.regression.after.revision,
    revision,
    'Performance regression must pass on the reviewed SHA',
  );
  assert.equal(
    performanceRepair.reviewedRevision,
    repair.review.revision,
    'Performance change must be reviewed on the verified SHA',
  );
  assert.equal(
    performanceRepair.pullRequestUrl,
    repair.pullRequest.url,
    'Reviewed PR must contain the performance repair',
  );
  assert.equal(capture.benchmark.signalId, performance.id);
  const { before, after } = capture.benchmark;
  assert.equal(before.revision, repair.regression.before.revision);
  assert.equal(after.revision, revision);
  assert.equal(before.operation, after.operation, 'Benchmark operations must match');
  assert.equal(before.operation, observation.operation, 'Benchmark operation must match the cited observation');
  assert.deepEqual(before.inputs, after.inputs, 'Benchmark inputs must match');
  assert.equal(before.unit, after.unit, 'Benchmark units must match');
  assert.equal(before.samples.length, after.samples.length, 'Benchmark sample counts must match');
  assert.equal(
    before.inputs.workload,
    observation.workload,
    'Benchmark workload must match the observed performance scenario',
  );
  assert.equal(before.unit, observation.unit, 'Benchmark unit must match the observed duration');
  assert.equal(before.outcomes.length, before.samples.length, 'Every before sample needs an outcome');
  assert.equal(after.outcomes.length, after.samples.length, 'Every after sample needs an outcome');
  assert.deepEqual(before.outcomes, after.outcomes, 'Performance improvement must preserve successful outcomes');
  const expectedOutcome = {
    status: performanceRepair.expectedOutcome.status,
    result: performanceRepair.expectedOutcome.result,
  };
  for (const outcome of before.outcomes)
    assert.deepEqual(outcome, expectedOutcome, 'Matched runs must preserve the authorized expected outcome');
  if (capture.productionRecovery.status === 'observed') {
    assert.equal(capture.productionRecovery.revision, revision);
    assert.ok(compareInstants(capture.productionRecovery.observedAt, repair.approval.approvedAt) > 0);
  }
  const mean = (samples: number[]) => samples.reduce((sum, value) => sum + value, 0) / samples.length;
  assert.ok(mean(after.samples) < mean(before.samples), 'Matched performance measurements must improve');
  return {
    beforeMean: mean(before.samples),
    afterMean: mean(after.samples),
    delta: mean(after.samples) - mean(before.samples),
    unit: before.unit,
  };
}

export function verifyProviderExtension(capture: Capture) {
  const duplicate = getDuplicateSignal(capture);
  assert.deepEqual(
    [...new Set(capture.duplicate.deliveries.map(value => value.transport))].sort(),
    ['poll', 'webhook'],
    'Duplicate proof requires both poll and webhook',
  );
  for (const value of capture.duplicate.deliveries)
    for (const key of [
      'provider',
      'connection',
      'installation',
      'project',
      'issueId',
      'incidentId',
      'workItemId',
    ] as const)
      assert.equal(value[key], duplicate[key], `Duplicate delivery must preserve scoped ${key}`);
  assert.deepEqual(
    capture.duplicate.scopedWorkItemIds,
    [duplicate.workItemId],
    'Both transports must leave exactly one scoped card',
  );
  const extension = getSignal(capture, 'extension');
  assert.notEqual(extension.provider, 'sentry', 'Extension must use a second provider');
  assert.equal(capture.extension.signalId, extension.id);
  assert.ok(
    capture.extension.changedPaths.every(
      path =>
        path === 'src/configs/observability.ts' ||
        path.startsWith('src/extensions/observability/providers/') ||
        path.startsWith('tests/'),
    ),
    'Provider extension must use public adapter/configuration boundaries without core changes',
  );
  const dependency = getSignal(capture, 'dependency');
  assert.equal(dependency.investigation.classification, 'external_dependency');
  assert.equal(capture.dependency.signalId, dependency.id);
  assert.equal(
    capture.dependency.reportId,
    dependency.investigation.id,
    'Outage report must identify the investigation',
  );
  assert.deepEqual(
    capture.dependency.changedPaths,
    [],
    'External dependency investigation must make zero source changes',
  );
  assert.equal(
    capture.dependency.beforeRevision,
    capture.dependency.afterRevision,
    'Outage must preserve the source revision',
  );
}

export function verifyReplay(capture: Capture) {
  const error = getSignal(capture, 'error');
  const replay = capture.replay;
  assert.equal(replay.signalId, error.id);
  assert.equal(replay.restoredFromRevision, capture.destinations.appBaselineRevision);
  assert.equal(
    replay.restoredFromRevision,
    capture.repair.regression.before.revision,
    'Replay must restore the regression baseline',
  );
  assert.equal(replay.repairedRevision, capture.repair.regression.after.revision);
  assert.notEqual(replay.replayRevision, replay.repairedRevision, 'Replay must restore the faulty revision');
  assert.ok(
    error.investigation.citations.some(citation => {
      const [, repository, path] = /^repository:([^:]+):[a-f0-9]{40}:(.+)$/i.exec(citation) ?? [];
      return repository === capture.destinations.repository && path === replay.faultRegion.path;
    }),
    'Replay must identify the original faulty source cited by the investigation',
  );
  assert.notEqual(
    replay.faultRegion.repairedSha256,
    replay.faultRegion.baselineSha256,
    'The repair must change the faulty region',
  );
  assert.equal(
    replay.faultRegion.replaySha256,
    replay.faultRegion.baselineSha256,
    'Replay must restore the original faulty region',
  );
  assert.notEqual(replay.occurrenceId, error.occurrenceId, 'Replay requires a distinct provider occurrence');
  assert.ok(
    compareInstants(replay.observedAt, capture.repair.verification.verifiedAt) > 0,
    'Replay observation must follow verified repair',
  );
  assert.ok(compareInstants(replay.observedAt, error.observedAt) > 0);
  for (const key of [
    'provider',
    'connection',
    'installation',
    'project',
    'issueId',
    'incidentId',
    'workItemId',
  ] as const)
    assert.equal(replay[key], error[key], `Replay must preserve original scoped ${key}`);
  assert.ok(
    replay.retainedInvestigationIds.includes(error.investigation.id),
    'Original investigation must remain on the card',
  );
  assert.equal(replay.earlierFindings, error.investigation.findings, 'Earlier findings must remain readable');
}
