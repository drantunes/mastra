import type { IncidentEvidenceRequest, ProviderEvidence } from './evidence.ts';
import { z } from 'zod';
import { createHash } from 'node:crypto';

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

export const signalSchema = z.object({
  incidentId: opaqueIdentifier,
  occurrenceId: opaqueIdentifier,
  countMode: z.enum(['event', 'snapshot']).default('event'),
  count: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER).default(1),
  // Total across all environments and time windows, when supplied by the provider.
  issueCount: z.number().int().positive().max(Number.MAX_SAFE_INTEGER).optional(),
  kind: kindSchema,
  status: z.enum(['open', 'resolved', 'ignored']).default('open'),
  severity: z.enum(['debug', 'info', 'warning', 'error', 'fatal']),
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
export type EvidenceResult = { status: 'unsupported' | 'unavailable' | 'denied' | 'expired' | 'empty'; reason: string };
export type PollRequest = {
  deadline?: number;
  origin: string;
  organization: string;
  token: string;
  projects: string[];
  environments: string[];
  start: string;
  end: string;
  captureIssueCounts?: boolean;
  cursor?: string;
  limit: number;
  signal: AbortSignal;
};
export type PollPage = { signals: Signal[]; nextCursor?: string; retainedFrom?: string; quotaRetryAt?: number };
export class ProviderReadError extends Error {
  readonly status: 'denied' | 'unavailable' | 'throttled' | 'invalid' | 'expired';
  readonly retryAt?: number;
  constructor(status: ProviderReadError['status'], retryAt?: number) {
    super(`Provider read ${status}`);
    this.status = status;
    this.retryAt = retryAt;
  }
}
export type IssueRequest = {
  origin: string;
  organization: string;
  project: string;
  issueId: string;
  token: string;
  signal: AbortSignal;
};
export type IssueState = {
  status: 'open' | 'resolved' | 'ignored';
  lastSeen: string;
  count: number;
  substatus?: string;
  ignoreDuration?: number;
};
export type IssueMutation = {
  status: 'resolved' | 'ignored';
  archivePolicy?: { kind: 'forever' } | { kind: 'duration'; minutes: number };
};
export interface ProviderAdapter {
  readonly id: string;
  readonly capabilities: {
    webhook: boolean;
    polling: boolean;
    evidence: boolean;
    resolve?: boolean;
    archive?: boolean;
  };
  readonly pollingOrigins?: readonly string[];
  readEvidence?(request: IncidentEvidenceRequest): Promise<ProviderEvidence>;
  readIssue?(request: IssueRequest): Promise<IssueState>;
  updateIssue?(request: IssueRequest, mutation: IssueMutation): Promise<void>;
  poll?(request: PollRequest): Promise<PollPage>;
  healthCheck(): Promise<{ status: 'configured' }>;
  verifyWebhook(bytes: Buffer, headers: Headers, secret: string, now: number): string;
  normalizeWebhook(payload: unknown, headers: Headers): { installation: string; signal: Signal };
  getEvidence(reference?: { kind: string; id: string }): Promise<EvidenceResult>;
}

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

/** Scrub the entire input before taking any excerpt. */
export function redactSensitiveText(value: string, onTruncate?: () => void): string {
  // Credential text can be quoted, escaped, nested or truncated. Keep the
  // symptom prefix and discard the remainder of a credential assignment rather
  // than risk retaining a suffix after a misleading quote or delimiter.
  const assignment =
    /[\\"']*\b(?:password|passwd|pwd|secret|token|access[ _-]?token|refresh[ _-]?token|api[ _-]?key|authorization|client[ _-]?secret|private[ _-]?key|credentials?|cookie|set[ _-]?cookie)\b[\\"']*\s*[:=]\s*/i.exec(
      value,
    );
  if (assignment) onTruncate?.();
  const safe = assignment ? value.slice(0, assignment.index) + '[redacted]' : value;
  return safe
    .replace(/-----BEGIN[^\n]*PRIVATE KEY-----[\s\S]*?(?:(-----END[^\n]*PRIVATE KEY-----)|$)/gi, (_match, end) => {
      if (!end) onTruncate?.();
      return '[redacted]';
    })
    .replace(/\b(?:Bearer\s+|sk-)[A-Za-z0-9_.\-]+/gi, '[redacted]')
    .replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, '[redacted-email]')
    .replace(/https?:\/\/[^\s]+/gi, '[provider-link]');
}
export function redact(value: string): string {
  return redactSensitiveText(value).slice(0, 2000);
}

export function safeSignal(signal: Signal): Signal {
  return signalSchema.parse({ ...signal, summary: redact(signal.summary) });
}
