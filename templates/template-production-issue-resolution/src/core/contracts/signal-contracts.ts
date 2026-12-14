import { createHash } from 'node:crypto';
import { z } from 'zod';
import { redact } from '../../helpers/redact-sensitive-text.ts';

export const identifier = z.string().min(1).max(200);
// Provider identifiers are tokens, never arbitrary text. Unsafe opaque IDs stay
// correlatable without retaining credentials, URLs or personal data in them.
const opaqueIdentifier = identifier.transform(value =>
  /^[A-Za-z0-9][A-Za-z0-9_.:@/+()-]*$/.test(value) && redact(value) === value
    ? value
    : `opaque:${createHash('sha256').update(value).digest('hex')}`,
);
const providerLabel = identifier.refine(
  value => /^[A-Za-z0-9][A-Za-z0-9_.:/-]*$/.test(value) && redact(value) === value,
  'Provider scope labels must be identifiers',
);
export const kindSchema = z.enum(['exception', 'runtime_error', 'performance', 'metric', 'availability', 'quality']);
export const referenceSchema = z.object({
  kind: z.enum(['issue', 'event', 'trace', 'release', 'alert']),
  id: opaqueIdentifier,
});
export const sentryAlertPopulationSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('error-count'),
    eventTypes: z.enum(['error-only', 'default-and-error']),
  }),
  z.strictObject({
    kind: z.literal('span-duration-p95'),
    spanOperation: z
      .string()
      .regex(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,79}$/)
      .refine(value => !/^(?:and|or|not)$/i.test(value))
      .refine(value => redact(value) === value),
  }),
]);
export const metricSchema = z
  .object({
    measure: identifier.refine(
      value =>
        /^[A-Za-z][A-Za-z0-9_.-]*(?:\([A-Za-z0-9_.-]*(?:,\d+(?:\.\d+)?)?\))?$/.test(value) && redact(value) === value,
      'Metric measure must be a name or aggregate expression',
    ),
    unit: z
      .string()
      .min(1)
      .max(80)
      .refine(value => /^[A-Za-z%][A-Za-z0-9%_./-]*$/.test(value) && redact(value) === value)
      .optional(),
    current: z.number().finite().optional(),
    baseline: z.number().finite().optional(),
    threshold: z.number().finite().optional(),
    sampleCount: z.number().int().nonnegative().optional(),
    windowStart: z.iso.datetime({ offset: true }),
    windowEnd: z.iso.datetime({ offset: true }),
    sentryAlertPopulation: sentryAlertPopulationSchema.optional().catch(undefined),
  })
  .refine(
    value => Date.parse(value.windowStart) < Date.parse(value.windowEnd),
    'Metric window must have a positive duration',
  );

export const severitySchema = z.enum(['debug', 'info', 'warning', 'error', 'fatal']);
export const signalSchema = z.object({
  incidentId: opaqueIdentifier,
  occurrenceId: opaqueIdentifier,
  countMode: z.enum(['event', 'snapshot']).default('event'),
  count: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER).default(1),
  // Total across all environments and time windows, when supplied by the provider.
  issueCount: z.number().int().positive().max(Number.MAX_SAFE_INTEGER).optional(),
  kind: kindSchema,
  status: z.enum(['open', 'resolved', 'ignored']).default('open'),
  severity: severitySchema,
  summary: z.string().min(1).max(2000),
  project: providerLabel,
  service: providerLabel,
  environment: providerLabel,
  observedAt: z.iso.datetime({ offset: true }),
  firstSeen: z.iso.datetime({ offset: true }).optional(),
  lastSeen: z.iso.datetime({ offset: true }).optional(),
  release: opaqueIdentifier.optional(),
  origin: z.enum(['application', 'observability-extension']).default('application'),
  references: z.array(referenceSchema).max(20).default([]),
  metric: metricSchema.optional(),
});
export type Signal = z.infer<typeof signalSchema>;
export const decisionSchema = z
  .object({
    disposition: z.enum(['forward', 'dismiss', 'await_evidence']),
    symptom: z.string().min(1).max(1000),
    category: kindSchema,
    impact: z.string().min(1).max(1000),
    reason: z.string().min(1).max(1500),
    supportingFacts: z.array(z.string().min(1).max(500)).min(1).max(10),
  })
  .strict();
export type Decision = z.infer<typeof decisionSchema>;
