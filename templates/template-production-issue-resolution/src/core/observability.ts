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

/** Merge operator settings with environment defaults before checking the selected credentials. */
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
      if (!connection.enabled) continue;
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
