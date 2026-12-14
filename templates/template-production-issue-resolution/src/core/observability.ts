import { sentryOrigins } from '../extensions/observability/providers/sentry-origins.ts';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { z } from 'zod';
import { identifier, kindSchema } from '../extensions/observability/contracts.ts';

const applicationSchema = z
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
const policySchema = z
  .object({
    environments: z.array(identifier).max(50).default(['production']),
    services: z.array(identifier).max(50).default([]),
    severities: z.array(z.enum(['debug', 'info', 'warning', 'error', 'fatal'])).default(['warning', 'error', 'fatal']),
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
const pollingSchema = z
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
const reconciliationSchema = z
  .object({
    origin: z.enum(['https://sentry.io', 'https://us.sentry.io', 'https://de.sentry.io']),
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
export const connectionSchema = z
  .object({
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
    signals: z
      .array(kindSchema)
      .min(1)
      .default(['exception', 'runtime_error', 'performance', 'metric', 'availability', 'quality']),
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
    if (connection.provider === 'sentry' && connection.polling && !sentryOrigins.includes(connection.polling.origin))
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
const pretriageSchema = z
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
const configurationSchema = z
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
export type ConnectionInput = z.input<typeof connectionSchema>;
export type Connection = z.infer<typeof connectionSchema>;
export type Application = z.infer<typeof applicationSchema>;
export type ObservabilityConfiguration = z.infer<typeof configurationSchema>;
export type ObservabilityConfigurationInput = z.input<typeof configurationSchema>;

/** Factory's native project keys are UUIDs; unresolved intake mappings remain valid configuration. */
export function isFactoryProjectId(value: string): boolean {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);
}

/** Interpret operator-owned GitHub mappings without rewriting their persisted shape. */
export function githubRepository(value: string): string {
  let slug = value;
  if (value.startsWith('https://')) {
    let url: URL;
    try {
      url = new URL(value);
    } catch {
      throw new Error('Invalid configured GitHub repository');
    }
    if (
      url.origin !== 'https://github.com' ||
      url.username ||
      url.password ||
      url.port ||
      url.search ||
      url.hash ||
      url.href !== value ||
      /[%\\]/.test(value)
    )
      throw new Error('Invalid configured GitHub repository origin');
    slug = url.pathname
      .slice(1)
      .replace(/\/$/, '')
      .replace(/\.git$/, '');
  }
  if (
    !/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})\/[A-Za-z0-9_][A-Za-z0-9_.-]{0,99}$/.test(slug) ||
    slug.split('/').some(part => part === '.' || part === '..') ||
    slug.endsWith('.git')
  )
    throw new Error('Invalid configured GitHub repository slug');
  return slug;
}

// These schemas own both defaults and the types accepted by environment overrides.
// No separate defaults table can drift from runtime validation.
const environmentGroups = {
  APPLICATION: applicationSchema,
  CONNECTION: connectionSchema,
  POLICY: policySchema,
  POLLING: pollingSchema,
  PRETRIAGE: pretriageSchema,
};
function environmentKey(group: string, field: string): string {
  return `${group}.${field.replace(/[A-Z]/g, character => `_${character}`).toUpperCase()}`;
}
const arrayFields = new Set([
  'CONNECTION.projects',
  'CONNECTION.signals',
  'POLICY.environments',
  'POLICY.services',
  'POLICY.severities',
  'POLICY.ignore',
]);
const booleanFields = new Set([
  'CONNECTION.enabled',
  'POLICY.allowSelfObservation',
  'APPLICATION.issueCreationAuthorized',
]);
const numberFields = new Set([
  'POLICY.minimumCount',
  'POLICY.minimumSamples',
  'POLICY.minimumRegressionRatio',
  'POLICY.cooldownMs',
  'POLICY.budget',
  'POLICY.budgetWindowMs',
  'POLLING.lookbackMs',
  'POLLING.overlapMs',
  'POLLING.pageSize',
  'POLLING.timeoutMs',
  'POLLING.leaseMs',
  'PRETRIAGE.timeoutMs',
  'PRETRIAGE.leaseMs',
  'PRETRIAGE.retryMs',
  'PRETRIAGE.maxAttempts',
  'PRETRIAGE.intervalMs',
]);
function environmentValue(group: string, name: string, raw: string): unknown {
  const field = `${group}.${name}`;
  if (field === 'CONNECTION.sentryProjectSlugs') return JSON.parse(raw);
  if (arrayFields.has(field)) return raw.startsWith('[') ? JSON.parse(raw) : raw.split(',').map(value => value.trim());
  if (booleanFields.has(field)) {
    if (!/^(true|false)$/i.test(raw)) throw new Error('Expected true or false');
    return raw.toLowerCase() === 'true';
  }
  if (numberFields.has(field) || (field === 'POLLING.interval' && !['minute', 'hour', 'day'].includes(raw))) {
    if (!/^-?(?:\d+(?:\.\d*)?|\.\d+)$/.test(raw)) throw new Error('Expected a number');
    return Number(raw);
  }
  // Text, including numeric provider IDs, must remain a string.
  return raw;
}
/** String defaults used by the editable provider/application mapping. */
export function environmentString(env: NodeJS.ProcessEnv, key: string, fallback: string): string {
  return env[key]?.trim() || fallback;
}
function overrides(env: NodeJS.ProcessEnv) {
  return Object.fromEntries(
    Object.entries(environmentGroups).map(([group, schema]) => [
      group,
      Object.fromEntries(
        Object.entries(schema.shape)
          .filter(([, field]) => !(field instanceof z.ZodObject))
          .flatMap(([name, field]) => {
            // Nested groups have their own prefix; arrays of objects remain explicit code.
            if (['applications', 'policy', 'polling', 'reconciliation', 'verificationCommands'].includes(name))
              return [];
            const raw = env[environmentKey(group, name)]?.trim();
            if (!raw) return [];
            const value = environmentValue(group, name, raw);
            z.parse(field, value);
            return [[name, value]];
          }),
      ),
    ]),
  );
}
function defined(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value))
    throw new Error('Expected a configuration object');
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) throw new Error('Expected a plain configuration object');
  return Object.fromEntries(Object.entries(value).filter(([, value]) => value !== undefined));
}

export async function loadObservabilityConfiguration(
  env: NodeJS.ProcessEnv,
  configured: ObservabilityConfigurationInput = {},
): Promise<ObservabilityConfiguration> {
  try {
    // Legacy JSON is an explicit opt-in. Normal operation uses the editable TS config.
    const filename = env.OBSERVABILITY_CONFIG_PATH?.trim();
    const source: ObservabilityConfigurationInput = filename
      ? JSON.parse(await readFile(resolve(env.MASTRA_PROJECT_ROOT || process.cwd(), filename), 'utf8'))
      : configured;
    const defaults = overrides(env);
    const config = configurationSchema.parse({
      ...defined(source),
      pretriage: { ...defaults.PRETRIAGE, ...defined(source.pretriage === undefined ? {} : source.pretriage) },
      connections: (source.connections === undefined ? [] : source.connections).map(input => {
        const connection = { ...defaults.CONNECTION, ...defined(input) };
        const mode = connectionSchema.shape.mode.parse(connection.mode);
        return {
          ...connection,
          policy: { ...defaults.POLICY, ...defined(input.policy === undefined ? {} : input.policy) },
          applications: input.applications.map(application => ({ ...defaults.APPLICATION, ...defined(application) })),
          ...(input.polling || mode !== 'webhook'
            ? { polling: { ...defaults.POLLING, ...defined(input.polling === undefined ? {} : input.polling) } }
            : {}),
        };
      }),
    });
    const usedKeys = new Set<string>();
    for (const connection of config.connections) {
      if (connection.mode !== 'webhook' && !env[connection.polling!.tokenEnv]?.trim()) throw new Error();
      if (
        connection.mode !== 'poll' &&
        (!env[connection.secretEnv] || Buffer.byteLength(env[connection.secretEnv]!) < 16)
      )
        throw new Error();
      if (connection.provider === 'generic' && connection.mode !== 'poll') {
        const secret = env[connection.secretEnv]!;
        if (!/^whsec_[A-Za-z0-9+/]+={0,2}$/.test(secret)) throw new Error();
        const bytes = Buffer.from(secret.slice(6), 'base64');
        if (bytes.length < 32 || bytes.toString('base64') !== secret.slice(6)) throw new Error();
        if (usedKeys.has(bytes.toString('hex'))) throw new Error();
        usedKeys.add(bytes.toString('hex'));
      }
    }
    return config;
  } catch {
    throw new Error(
      'Invalid observability configuration. Check connection settings, environment overrides, credentials and application mappings.',
    );
  }
}
