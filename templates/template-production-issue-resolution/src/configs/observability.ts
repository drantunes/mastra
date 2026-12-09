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
    path: z.string().max(500).default('.'),
    language: identifier,
    applicationType: identifier,
    board: identifier.default('observability'),
    remediation: z.enum(['report-only', 'issue-driven', 'direct']).default('report-only'),
  })
  .strict();
const policySchema = z
  .object({
    environments: z.array(identifier).max(50).default(['production']),
    services: z.array(identifier).max(50).default([]),
    severities: z.array(z.enum(['debug', 'info', 'warning', 'error', 'fatal'])).default(['error', 'fatal', 'warning']),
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
export const connectionSchema = z
  .object({
    id: identifier.regex(/^[A-Za-z0-9_-]+$/),
    orgId: identifier,
    provider: identifier,
    installation: identifier,
    projects: z.array(identifier).min(1).max(100),
    secretEnv: z.string().regex(/^[A-Z][A-Z0-9_]*$/),
    enabled: z.boolean().default(true),
    mode: z.enum(['webhook', 'poll', 'both']).default('webhook'),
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
const configurationSchema = z
  .object({
    connections: z.array(connectionSchema).max(100).default([]),
    pretriage: z
      .object({
        model: identifier.default('openai/gpt-5-mini'),
        endpoint: z.url().optional(),
        timeoutMs: z.number().int().min(100).max(120000).default(30000),
        leaseMs: z.number().int().min(1000).max(300000).default(60000),
        retryMs: z.number().int().min(100).max(3600000).default(5000),
        maxAttempts: z.number().int().min(1).max(10).default(3),
        intervalMs: z.number().int().min(100).max(60000).default(1000),
      })
      .default(() => ({
        model: 'openai/gpt-5-mini',
        timeoutMs: 30000,
        leaseMs: 60000,
        retryMs: 5000,
        maxAttempts: 3,
        intervalMs: 1000,
      })),
  })
  .strict()
  .superRefine((config, context) => {
    if (new Set(config.connections.map(connection => connection.id)).size !== config.connections.length) {
      context.addIssue({ code: 'custom', message: 'Connection IDs must be unique' });
    }
    if (config.pretriage.leaseMs <= config.pretriage.timeoutMs) {
      context.addIssue({ code: 'custom', message: 'Pre-triage lease must exceed its model timeout' });
    }
  });
export type Connection = z.infer<typeof connectionSchema>;
export type Application = z.infer<typeof applicationSchema>;
export type ObservabilityConfiguration = z.infer<typeof configurationSchema>;

export async function loadObservabilityConfiguration(env: NodeJS.ProcessEnv): Promise<ObservabilityConfiguration> {
  try {
    const filename = env.OBSERVABILITY_CONFIG_PATH;
    const config = configurationSchema.parse(
      filename ? JSON.parse(await readFile(resolve(env.MASTRA_PROJECT_ROOT || process.cwd(), filename), 'utf8')) : {},
    );
    const usedKeys = new Set<string>();
    for (const connection of config.connections) {
      if (!env[connection.secretEnv] || Buffer.byteLength(env[connection.secretEnv]!) < 16) throw new Error();
      if (connection.provider === 'generic') {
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
      'Invalid observability configuration. Check connection IDs, signing key variables, capabilities and application mappings.',
    );
  }
}
