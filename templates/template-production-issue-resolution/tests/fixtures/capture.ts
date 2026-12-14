import type { Capture } from '../../src/core/contracts/live-capture-contracts.ts';

/** Unit fixture: never use this as evidence of a live journey. */
export function unitCapture(): Capture {
  const baseline = 'a'.repeat(40);
  const repaired = 'b'.repeat(40);
  const baselineBlobSha = 'e'.repeat(40);
  const evidence = 'unit-only:example-record';
  const destinations = {
    sentryProject: 'project',
    factoryOrgId: 'org',
    factoryProjectId: 'factory-project',
    repository: 'example/shopping-list',
    templateRevision: 'd'.repeat(40),
    appBaselineRevision: baseline,
  };
  const signals: Capture['signals'] = (['error', 'performance', 'extension', 'dependency'] as const).map(role => ({
    id: role,
    role,
    provider: role === 'extension' ? 'generic' : 'sentry',
    connection: role === 'extension' ? 'shopping-list-generic' : 'shopping-list-sentry',
    installation: 'installation',
    project: 'project',
    issueId: `${role}-issue`,
    occurrenceId: `${role}-event`,
    observedAt: '2026-12-10T12:00:00Z',
    incidentId: `${role}-incident`,
    factoryOrgId: destinations.factoryOrgId,
    factoryProjectId: destinations.factoryProjectId,
    repository: destinations.repository,
    workItemId: `${role}-card`,
    evidence,
    decision: {
      id: `${role}-decision`,
      disposition: 'forward',
      reason: 'Plausible application symptom',
      incidentId: `${role}-incident`,
      evidence,
    },
    investigation: {
      id: `${role}-report`,
      incidentId: `${role}-incident`,
      workItemId: `${role}-card`,
      evidence,
      classification:
        role === 'performance'
          ? 'performance_regression'
          : role === 'dependency'
            ? 'external_dependency'
            : 'confirmed_defect',
      findings: `${role} findings with stated uncertainty`,
      citations: [`observability:${role}-incident:v1:summary`],
    },
  }));
  const error = signals[0]!;
  error.investigation.citations.push(
    `repository:${destinations.repository}:${baselineBlobSha}:src/scenarios/error.mjs`,
  );
  const performance = signals[1]!;
  performance.kind = 'performance';
  performance.measurement = {
    current: 188.97,
    operation: 'demo.latency',
    unit: 'ms',
    workload: 6,
    observedAt: performance.observedAt,
    citation: 'observability:performance-incident:v1:summary',
    evidence,
  };
  const diagnosis = 'Six independent 30 ms lookups run serially and return 21.';
  const repositoryCitation = `repository:${destinations.repository}:${baseline}:src/scenarios/latency.mjs`;
  performance.investigation.findings = diagnosis + ' Deployment correspondence remains uncertain.';
  performance.investigation.citations.push(repositoryCitation);
  performance.investigation.repositoryDiagnosis = { finding: diagnosis, citations: [repositoryCitation], evidence };
  const measure = { operation: 'demo.latency', inputs: { workload: 6 }, unit: 'ms', evidence };
  return {
    schemaVersion: 1,
    capturedAt: '2026-12-10T13:00:00Z',
    destinations,
    signals,
    repair: {
      signalId: error.id,
      workItemId: error.workItemId,
      implementationActor: 'builder-session',
      evidence,
      approval: {
        id: 'error-approval',
        actor: 'operator',
        workItemId: error.workItemId,
        investigationId: error.investigation.id,
        approvedAt: '2026-12-10T12:10:00Z',
        evidence,
      },
      regression: {
        command: 'npm test -- regression',
        before: { revision: baseline, exitCode: 1, evidence },
        after: { revision: repaired, exitCode: 0, evidence },
      },
      verification: { revision: repaired, exitCode: 0, verifiedAt: '2026-12-10T12:20:00Z', evidence },
      review: {
        actor: 'review-session',
        revision: repaired,
        verdict: 'approve',
        reviewedAt: '2026-12-10T12:25:00Z',
        evidence,
      },
      pullRequest: {
        url: 'https://github.com/example/shopping-list/pull/1',
        repository: destinations.repository,
        headRevision: repaired,
        workItemId: error.workItemId,
        issueId: error.issueId,
        evidence,
      },
    },
    performanceRepair: {
      signalId: performance.id,
      workItemId: performance.workItemId,
      evidence,
      approval: {
        id: 'performance-approval',
        actor: 'operator',
        workItemId: performance.workItemId,
        investigationId: performance.investigation.id,
        approvedAt: '2026-12-10T12:15:00Z',
        evidence,
      },
      regression: {
        command: 'node --test tests/unit/latency.test.mjs',
        before: { revision: baseline, exitCode: 1, evidence },
        after: { revision: repaired, exitCode: 0, evidence },
      },
      reviewedRevision: repaired,
      pullRequestUrl: 'https://github.com/example/shopping-list/pull/1',
      expectedOutcome: { status: 'ok', result: 21, evidence },
    },
    benchmark: {
      signalId: 'performance',
      before: {
        ...measure,
        revision: baseline,
        samples: [190, 185],
        outcomes: [
          { status: 'ok', result: 21 },
          { status: 'ok', result: 21 },
        ],
      },
      after: {
        ...measure,
        inputs: { ...measure.inputs },
        revision: repaired,
        samples: [35, 40],
        outcomes: [
          { status: 'ok', result: 21 },
          { status: 'ok', result: 21 },
        ],
      },
    },
    duplicate: {
      signalId: 'error',
      scopedWorkItemIds: [error.workItemId],
      deliveries: (['webhook', 'poll'] as const).map(transport => ({
        transport,
        deliveryId: `${transport}-receipt`,
        provider: error.provider,
        connection: error.connection,
        installation: error.installation,
        project: error.project,
        issueId: error.issueId,
        incidentId: error.incidentId,
        workItemId: error.workItemId,
        evidence,
      })),
    },
    extension: { signalId: 'extension', changedPaths: ['src/configs/observability.ts'], evidence },
    dependency: {
      signalId: 'dependency',
      reportId: 'dependency-report',
      changedPaths: [],
      beforeRevision: baseline,
      afterRevision: baseline,
      evidence,
    },
    replay: {
      signalId: 'error',
      restoredFromRevision: baseline,
      repairedRevision: repaired,
      replayRevision: 'c'.repeat(40),
      faultRegion: {
        path: 'src/scenarios/error.mjs',
        baselineBlobSha,
        baselineSha256: 'a'.repeat(64),
        repairedSha256: 'b'.repeat(64),
        replaySha256: 'a'.repeat(64),
        evidence,
      },
      observedAt: '2026-12-10T12:40:00Z',
      provider: error.provider,
      connection: error.connection,
      installation: error.installation,
      project: error.project,
      issueId: error.issueId,
      occurrenceId: 'replay-event',
      incidentId: error.incidentId,
      workItemId: error.workItemId,
      retainedInvestigationIds: [error.investigation.id],
      earlierFindings: error.investigation.findings,
      evidence,
    },
    productionRecovery: { status: 'unknown' },
  };
}

/** Unit fixture for independent report-only duplicate and authorized repair journeys. */
export function unitCaptureWithSeparateDuplicateScenario(): Capture {
  const capture = unitCapture();
  const { role: _role, ...original } = structuredClone(capture.signals[0]!);
  const evidence = 'unit-only:report-only-example-record';
  const scenario: NonNullable<Capture['duplicate']['scenario']> = {
    ...original,
    id: 'duplicate-error',
    remediation: 'report-only',
    provider: 'sentry',
    connection: 'shopping-list-report-only',
    incidentId: 'duplicate-incident',
    workItemId: 'duplicate-card',
    occurrenceId: 'duplicate-occurrence',
    evidence,
    decision: { ...original.decision, id: 'duplicate-decision', incidentId: 'duplicate-incident', evidence },
    investigation: {
      ...original.investigation,
      id: 'duplicate-report',
      incidentId: 'duplicate-incident',
      workItemId: 'duplicate-card',
      findings: 'Report-only investigation retained on the original card',
      citations: ['observability:duplicate-incident:v1:summary'],
      evidence,
    },
  };
  capture.duplicate = {
    signalId: scenario.id,
    scenario,
    scopedWorkItemIds: [scenario.workItemId],
    deliveries: capture.duplicate.deliveries.map(delivery => ({
      ...delivery,
      connection: scenario.connection,
      incidentId: scenario.incidentId,
      workItemId: scenario.workItemId,
      evidence,
    })),
  };
  return capture;
}
