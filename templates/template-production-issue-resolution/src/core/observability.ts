import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { z } from 'zod';
import { environmentKey, environmentValue } from '../helpers/environment-values.ts';
import {
  applicationSchema,
  configurationSchema,
  connectionSchema,
  policySchema,
  pollingSchema,
  pretriageSchema,
  type ObservabilityConfiguration,
  type ObservabilityConfigurationInput,
} from './contracts/observability-config-contracts.ts';

// Match each dotted environment prefix to its configuration schema. The schema
// provides both the accepted fields and the defaults for omitted settings.
const environmentGroups = {
  APPLICATION: applicationSchema,
  CONNECTION: connectionSchema,
  POLICY: policySchema,
  POLLING: pollingSchema,
  PRETRIAGE: pretriageSchema,
};
class ConfigurationError extends Error {}

function withDefaults(env: NodeJS.ProcessEnv, group: keyof typeof environmentGroups, input: unknown = {}) {
  const settings = defined(input);
  for (const name of Object.keys(environmentGroups[group].shape)) {
    if (
      Object.hasOwn(settings, name) ||
      ['applications', 'policy', 'polling', 'reconciliation', 'verificationCommands'].includes(name)
    )
      continue;
    const key = environmentKey(group, name);
    const raw = env[key]?.trim();
    if (!raw) continue;
    try {
      settings[name] = environmentValue(group, name, raw);
    } catch {
      throw new ConfigurationError(key);
    }
  }
  return settings;
}

function defined(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value))
    throw new Error('Expected a configuration object');
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) throw new Error('Expected a plain configuration object');
  return Object.fromEntries(Object.entries(value).filter(([, value]) => value !== undefined));
}

/** Merge operator settings with environment defaults before checking the selected credentials. */
export async function loadObservabilityConfiguration(
  env: NodeJS.ProcessEnv,
  configured: ObservabilityConfigurationInput = {},
): Promise<ObservabilityConfiguration> {
  try {
    // Legacy JSON is an explicit opt-in. Normal operation uses the editable TS config.
    const filename = env.OBSERVABILITY_CONFIG_PATH?.trim();
    let source = configured;
    if (filename) {
      try {
        source = JSON.parse(await readFile(resolve(env.MASTRA_PROJECT_ROOT || process.cwd(), filename), 'utf8'));
      } catch {
        throw new ConfigurationError('Cannot read or parse OBSERVABILITY_CONFIG_PATH');
      }
    }
    const config = configurationSchema.parse({
      ...defined(source),
      pretriage: withDefaults(env, 'PRETRIAGE', source.pretriage),
      connections: (source.connections === undefined ? [] : source.connections).map(input => {
        const connection = withDefaults(env, 'CONNECTION', input);
        return {
          ...connection,
          policy: withDefaults(env, 'POLICY', input.policy),
          applications: input.applications.map(application => withDefaults(env, 'APPLICATION', application)),
          ...(input.polling || connection.mode === 'poll' || connection.mode === 'both'
            ? { polling: withDefaults(env, 'POLLING', input.polling) }
            : {}),
        };
      }),
    });
    const usedKeys = new Set<string>();
    for (const [index, connection] of config.connections.entries()) {
      if (!connection.enabled) continue;
      const invalidCredential = (name: string) =>
        new ConfigurationError('connections.' + index + ' credential ' + name);
      if (connection.mode !== 'webhook' && !env[connection.polling!.tokenEnv]?.trim())
        throw invalidCredential(connection.polling!.tokenEnv);
      if (
        connection.mode !== 'poll' &&
        (!env[connection.secretEnv] || Buffer.byteLength(env[connection.secretEnv]!) < 16)
      )
        throw invalidCredential(connection.secretEnv);
      if (connection.provider === 'generic' && connection.mode !== 'poll') {
        const secret = env[connection.secretEnv]!;
        if (!/^whsec_[A-Za-z0-9+/]+={0,2}$/.test(secret)) throw invalidCredential(connection.secretEnv);
        const bytes = Buffer.from(secret.slice(6), 'base64');
        if (bytes.length < 32 || bytes.toString('base64') !== secret.slice(6))
          throw invalidCredential(connection.secretEnv);
        if (usedKeys.has(bytes.toString('hex'))) throw invalidCredential(connection.secretEnv);
        usedKeys.add(bytes.toString('hex'));
      }
    }
    return config;
  } catch (error) {
    // Report only schema-owned paths, never arbitrary keys in provider maps or parser messages.
    const fields = new Set([
      'connections',
      'pretriage',
      ...Object.values(environmentGroups).flatMap(schema => Object.keys(schema.shape)),
    ]);
    const path =
      error instanceof z.ZodError
        ? error.issues[0]?.path
            .filter(part => typeof part === 'number' || (typeof part === 'string' && fields.has(part)))
            .join('.')
        : undefined;
    const detail = error instanceof ConfigurationError ? error.message : path;
    throw new Error(
      'Invalid observability configuration. Check ' +
        (detail || 'connection settings, environment overrides, credentials and application mappings') +
        '.',
    );
  }
}
