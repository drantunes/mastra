import { z } from 'zod';
import { isSentryOrigin, sentryOrigins } from './sentry-contracts.ts';
import { identifier, kindSchema, severitySchema } from './signal-contracts.ts';

/** Maps a provider project and service to a Factory project, repository and permitted repairs. */
export const applicationSchema = z
  .object({
    project: identifier,
    service: identifier,
    orgId: identifier,
    userId: identifier,
    factoryProjectId: identifier,
    repository: z.string().min(1).max(500),
    branch: identifier,
    path: z
      .string()
      .max(500)
      .refine(
        value => !value.startsWith('/') && !value.includes('\\') && !value.split('/').includes('..'),
        'Application path must stay within the repository',
      )
      .default('.'),
    language: identifier,
    applicationType: identifier,
    board: identifier.default('observability'),
    remediation: z.enum(['report-only', 'issue-driven', 'direct']).default('report-only'),
    issueCreationAuthorized: z.boolean().optional(),
    verificationCommands: z
      .array(
        z
          .object({
            command: z.string().regex(/^[A-Za-z0-9_./-]+$/),
            args: z.array(z.string().max(500)).max(30).default([]),
          })
          .strict(),
      )
      .max(10)
      .optional(),
  })
  .strict()
  .refine(app => app.remediation !== 'direct' || Boolean(app.verificationCommands?.length), {
    path: ['verificationCommands'],
    message: 'Direct remediation requires at least one verification command',
  });

/** Sets the filters, thresholds and budget that determine which incidents reach triage. */
export const policySchema = z
  .object({
    environments: z.array(identifier).max(50).default(['production']),
    services: z.array(identifier).max(50).default([]),
    severities: z.array(severitySchema).default(['warning', 'error', 'fatal']),
    ignore: z.array(z.string().min(1).max(200)).max(50).default([]),
    minimumCount: z.number().int().min(1).default(1),
    minimumSamples: z.number().int().min(0).default(0),
    minimumRegressionRatio: z.number().min(1).optional(),
    cooldownMs: z.number().int().min(0).default(300_000),
    budget: z.number().int().min(0).max(10000).default(30),
    budgetWindowMs: z.number().int().min(1000).default(3_600_000),
    allowSelfObservation: z.boolean().default(false),
  })
  .strict();

/** Validates the polling scope and timing, and converts the interval to milliseconds. */
export const pollingSchema = z
  .object({
    origin: z
      .url({ protocol: /^https$/ })
      .refine(value => URL.canParse(value) && new URL(value).origin === value, 'Expected a HTTPS origin'),
    organization: identifier.regex(/^[A-Za-z0-9_-]+$/),
    quotaIdentity: identifier.optional(),
    tokenEnv: z.string().regex(/^[A-Z][A-Z0-9_]*$/),
    interval: z
      .union([z.enum(['minute', 'hour', 'day']), z.number().min(0.5).max(1440)])
      .default('minute')
      .transform(value =>
        typeof value === 'number' ? value * 60000 : { minute: 60000, hour: 3600000, day: 86400000 }[value],
      ),
    lookbackMs: z.number().int().min(30000).max(604800000).default(3600000),
    overlapMs: z.number().int().min(1000).max(86400000).default(60000),
    pageSize: z.number().int().min(1).max(100).default(50),
    timeoutMs: z.number().int().min(100).max(120000).default(15000),
    leaseMs: z.number().int().min(1000).max(300000).default(30000),
  })
  .strict()
  .refine(value => value.leaseMs > value.timeoutMs, 'Poll lease must exceed request timeout')
  .refine(value => value.overlapMs < value.lookbackMs, 'Overlap must be smaller than lookback');

/** Limits which Sentry issues the integration can resolve or archive after a Factory decision. */
export const reconciliationSchema = z
  .object({
    origin: z.enum(sentryOrigins),
    organization: identifier.regex(/^[A-Za-z0-9_-]+$/),
    writeTokenEnv: z.string().regex(/^[A-Z][A-Z0-9_]*$/),
    resolve: z.boolean().default(false),
    archive: z.boolean().default(false),
    archivePolicy: z
      .discriminatedUnion('kind', [
        z.object({ kind: z.literal('forever') }).strict(),
        z.object({ kind: z.literal('duration'), minutes: z.number().int().min(1).max(525600) }).strict(),
      ])
      .default({ kind: 'forever' }),
  })
  .strict();
/** Binds a provider installation to its authorized projects and checks each application mapping. */
export const connectionSchema = z
  .object({
    configurationRevision: z.number().int().nonnegative().optional(),
    id: identifier.regex(/^[A-Za-z0-9_-]+$/),
    orgId: identifier,
    provider: identifier,
    installation: identifier,
    projects: z.array(identifier).min(1).max(100),
    sentryProjectSlugs: z.record(z.string().regex(/^[A-Za-z0-9_-]+$/), z.string().regex(/^\d+$/)).optional(),
    secretEnv: z.string().regex(/^[A-Z][A-Z0-9_]*$/),
    enabled: z.boolean().default(true),
    mode: z.enum(['webhook', 'poll', 'both']).default('webhook'),
    polling: pollingSchema.optional(),
    reconciliation: reconciliationSchema.optional(),
    signals: z.array(kindSchema).min(1).default(kindSchema.options),
    applications: z.array(applicationSchema).max(100),
    policy: policySchema.default(() => policySchema.parse({})),
  })
  .strict()
  .superRefine((connection, context) => {
    if (
      connection.sentryProjectSlugs &&
      (connection.provider !== 'sentry' ||
        Object.entries(connection.sentryProjectSlugs).some(
          ([slug, id]) => connection.projects.includes(slug) || !connection.projects.includes(id),
        ))
    )
      context.addIssue({ code: 'custom', message: 'Sentry slugs must map to authorized numeric project IDs' });
    if (connection.provider === 'sentry' && connection.polling && !isSentryOrigin(connection.polling.origin))
      context.addIssue({ code: 'custom', message: 'Unsupported Sentry region' });
    if (connection.mode !== 'webhook' && (!connection.polling || !connection.policy.environments.length))
      context.addIssue({ code: 'custom', message: 'Polling requires scoped provider settings and environments' });
    if (connection.mode !== 'webhook' && connection.projects.includes('-1'))
      context.addIssue({ code: 'custom', message: 'Polling cannot select all provider projects' });
    if (
      new Set(connection.applications.map(app => `${app.project}\0${app.service}`)).size !==
      connection.applications.length
    ) {
      context.addIssue({ code: 'custom', message: 'Application mappings must be unique per project and service' });
    }
    if (connection.applications.some(app => app.orgId !== connection.orgId)) {
      context.addIssue({ code: 'custom', message: 'Application mappings must belong to the connection organization' });
    }
    if (connection.applications.some(app => !connection.projects.includes(app.project))) {
      context.addIssue({ code: 'custom', message: 'Application mapping project must be authorized' });
    }
  });

/** Selects the triage models and bounds the time and retries allowed for each task. */
export const pretriageSchema = z
  .object({
    model: identifier.default('openai/gpt-6.2-sol'),
    fallbackModel: identifier
      .regex(/^openai\/[^/]+$/)
      .nullable()
      .default('openai/gpt-6-luna'),
    endpoint: z.url().optional(),
    timeoutMs: z.number().int().min(100).max(120000).default(30000),
    leaseMs: z.number().int().min(1000).max(300000).default(60000),
    retryMs: z.number().int().min(100).max(3600000).default(5000),
    maxAttempts: z.number().int().min(1).max(10).default(3),
    intervalMs: z.number().int().min(100).max(60000).default(1000),
  })
  .strict();

/** Combines connections and triage settings, requiring unique IDs and leases that outlast model calls. */
export const configurationSchema = z
  .object({
    connections: z.array(connectionSchema).max(100).default([]),
    pretriage: pretriageSchema.default(() => pretriageSchema.parse({})),
  })
  .strict()
  .superRefine((config, context) => {
    if (new Set(config.connections.map(connection => connection.id)).size !== config.connections.length)
      context.addIssue({ code: 'custom', message: 'Connection IDs must be unique' });
    if (config.pretriage.leaseMs <= config.pretriage.timeoutMs)
      context.addIssue({ code: 'custom', message: 'Pre-triage lease must exceed its model timeout' });
  });
export type PollingOrigin = z.input<typeof reconciliationSchema>['origin'];
// These fields can also come from dotted environment keys before validation.
type WithDefaults<T, K extends keyof T> = Omit<T, K> & Partial<Pick<T, K>>;
type ApplicationInput = WithDefaults<z.input<typeof applicationSchema>, 'factoryProjectId' | 'repository'>;
export type ConnectionInput = Omit<WithDefaults<z.input<typeof connectionSchema>, 'installation'>, 'applications'> & {
  applications: ApplicationInput[];
};
export type Connection = z.infer<typeof connectionSchema>;
export type Application = z.infer<typeof applicationSchema>;
export type ObservabilityConfiguration = z.infer<typeof configurationSchema>;
export type ObservabilityConfigurationInput = Omit<z.input<typeof configurationSchema>, 'connections'> & {
  connections?: ConnectionInput[];
};
