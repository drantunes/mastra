import { resolve } from 'node:path';
import { createFactorySecretEncryption, LocalFactorySandbox } from '@mastra/factory';
import type { MastraFactoryConfig, StoredBoardScope } from '@mastra/factory';
import type { FactoryStorage } from '@mastra/core/storage';
import { isMastraPlatform } from '../core/storage.ts';
import { localOperatorAuth } from '../core/local-auth.ts';

export function isHostedExecution(env: NodeJS.ProcessEnv): boolean {
  return isMastraPlatform(env) || (env.NODE_ENV === 'production' && env.MASTRA_DEV !== 'true');
}

export function localOrigin(env: NodeJS.ProcessEnv): string {
  const { host, port } = serverAddress(env);
  return `http://${host === '::1' ? '[::1]' : host}:${port}`;
}

export function projectScope(env: NodeJS.ProcessEnv): StoredBoardScope | undefined {
  const orgId = env.FACTORY_ORG_ID?.trim();
  const factoryProjectId = env.FACTORY_PROJECT_ID?.trim();
  if (!orgId && !factoryProjectId) return undefined;
  if (!orgId || !factoryProjectId) throw new Error('Set FACTORY_ORG_ID and FACTORY_PROJECT_ID together.');
  return { orgId, factoryProjectId };
}

export function serverAddress(env: NodeJS.ProcessEnv): { host: string; port: number } {
  const managed = isHostedExecution(env);
  const host = env.HOST?.trim() || (managed ? '0.0.0.0' : '127.0.0.1');
  if (!managed && !['127.0.0.1', '::1', 'localhost'].includes(host)) {
    throw new Error('Local Factory must bind to a loopback HOST.');
  }
  const port = Number(env.PORT || 4111);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('PORT must be between 1 and 65535.');
  return { host, port };
}

/** No application credentials are copied into repository command environments. */
export function sandboxEnvironment(env: NodeJS.ProcessEnv): Record<string, string> {
  return Object.fromEntries(
    [
      'HOME',
      'USER',
      'LOGNAME',
      'SHELL',
      'TMPDIR',
      'LANG',
      'LC_ALL',
      'TERM',
      'TZ',
      'SSL_CERT_FILE',
      'SSL_CERT_DIR',
    ].flatMap(key => (env[key] ? [[key, env[key]!]] : [])),
  );
}

export function factoryConfiguration(storage: FactoryStorage, env: NodeJS.ProcessEnv): MastraFactoryConfig {
  const key = env.FACTORY_CREDENTIAL_ENCRYPTION_KEY?.trim();
  if (!key || !/^[A-Za-z0-9+/]{43}=$/.test(key) || Buffer.from(key, 'base64').length !== 32) {
    throw new Error(
      'Set FACTORY_CREDENTIAL_ENCRYPTION_KEY to a base64-encoded 32-byte key. Run npm run setup locally.',
    );
  }
  const managed = isHostedExecution(env);
  serverAddress(env);
  return {
    storage,
    secretEncryption: createFactorySecretEncryption({ primary: { id: 'v1', key: Buffer.from(key, 'base64') } }),
    ...(managed
      ? {}
      : {
          auth: localOperatorAuth(localOrigin(env)),
          allowedOrigins: [localOrigin(env)],
          sandbox: new LocalFactorySandbox({
            root: resolve(env.MASTRA_PROJECT_ROOT || process.cwd(), '.mastra/sandboxes'),
            env: sandboxEnvironment(env),
          }),
          publicUrl: localOrigin(env),
        }),
  };
}
