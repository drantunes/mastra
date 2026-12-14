import { z } from 'zod';
import { classification } from './investigation-contracts.ts';
import { signalSchema } from './signal-contracts.ts';

const text = z.string().trim().min(1);
const sha = z.string().regex(/^[a-f0-9]{40}$/);
const sha256 = z.string().regex(/^[a-f0-9]{64}$/);
const timestamp = signalSchema.shape.observedAt;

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
    classification: classification.extract(['confirmed_defect', 'performance_regression', 'external_dependency']),
    findings: text,
    citations: z.array(text).min(1),
    repositoryDiagnosis: reference.extend({ finding: text, citations: z.array(text).min(1) }).optional(),
  }),
});
const duplicateScenario = signal.omit({ role: true }).extend({
  provider: z.literal('sentry'),
  remediation: z.literal('report-only'),
});
const successfulOutcome = z.object({ status: z.literal('ok'), result: z.json() });
const measurement = reference.extend({
  revision: sha,
  operation: text,
  inputs: z.record(z.string(), z.json()),
  unit: text,
  samples: z.array(z.number().finite().nonnegative()).min(2),
  outcomes: z.array(successfulOutcome).min(2),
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
    expectedOutcome: reference.extend(successfulOutcome.shape),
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
      baselineBlobSha: sha,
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
