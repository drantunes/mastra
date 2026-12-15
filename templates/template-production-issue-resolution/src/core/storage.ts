import { expandConfig, isInMemoryConfig } from '@libsql/core/config';
import { encodeBaseUrl, parseUri } from '@libsql/core/uri';
import { LibSQLFactoryStorage } from '@mastra/libsql';
import { PgFactoryStorage } from '@mastra/pg';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parse as parsePostgresConnectionString } from 'pg-connection-string';
import type { StorageConfiguration } from './contracts/factory-contracts.ts';

const STORAGE_ID = 'mastra-storage';
const TURSO_PROTOCOLS = ['libsql:', 'https:', 'http:', 'wss:', 'ws:'];
const POSTGRES_PROTOCOLS = ['postgres:', 'postgresql:'];

/** Detects a managed Mastra environment from its deployment indicators. */
export function isMastraPlatform(env: NodeJS.ProcessEnv = process.env): boolean {
  return Boolean(env.MASTRA_ENVIRONMENT_ID || env.MASTRA_ENVIRONMENT_NAME || env.MASTRA_PLATFORM_REGION);
}

/**
 * Selects and validates the configured LibSQL or PostgreSQL backend. Local development can use a file
 * database.
 */
export function selectStorageConfiguration(env: NodeJS.ProcessEnv = process.env): StorageConfiguration {
  const explicit = env.DATABASE_PROVIDER?.trim();
  if (explicit && !['local', 'turso', 'neon', 'postgres'].includes(explicit)) {
    throw new Error('Set DATABASE_PROVIDER to local, turso, neon, or postgres.');
  }

  const tursoUrl = env.TURSO_DATABASE_URL?.trim();
  const tursoToken = env.TURSO_AUTH_TOKEN?.trim();
  const postgresUrl = env.DATABASE_URL?.trim();
  const tursoConfiguration = validateTursoConfiguration(tursoUrl, tursoToken);
  const validTurso = tursoConfiguration === 'valid';
  const postgresConnectionString =
    !explicit || explicit === 'postgres' || explicit === 'neon'
      ? preparePostgresConnectionString(postgresUrl)
      : undefined;

  if (!explicit && validTurso && postgresConnectionString) {
    throw new Error('Both Turso and PostgreSQL are configured. Set DATABASE_PROVIDER explicitly.');
  }

  let provider = explicit;
  if (!provider) {
    // Complete credentials take precedence over stale or partial configuration for the other driver.
    if (validTurso) provider = 'turso';
    else if (postgresConnectionString) provider = 'postgres';
    else if (tursoUrl || tursoToken) provider = 'turso';
    else if (postgresUrl) provider = 'postgres';
  }

  if (provider === 'turso') {
    if (tursoConfiguration === 'url-token') {
      throw new Error('Remove authToken from TURSO_DATABASE_URL and set TURSO_AUTH_TOKEN.');
    }
    if (!tursoUrl || !tursoToken) throw new Error('Turso requires TURSO_DATABASE_URL and TURSO_AUTH_TOKEN.');
    if (!validTurso) throw new Error('Invalid Turso connection configuration. Check TURSO_DATABASE_URL.');
    return { provider: 'turso', url: tursoUrl, authToken: tursoToken };
  }

  if (provider === 'postgres' || provider === 'neon') {
    if (!postgresUrl) throw new Error('PostgreSQL requires DATABASE_URL.');
    if (!postgresConnectionString) {
      throw new Error('Invalid PostgreSQL connection configuration. Check DATABASE_URL.');
    }
    return { provider, connectionString: postgresConnectionString };
  }

  if (isMastraPlatform(env) || (!provider && env.NODE_ENV === 'production' && env.MASTRA_DEV !== 'true')) {
    throw new Error(
      'Configure Turso or PostgreSQL with DATABASE_PROVIDER and the managed database connection variables.',
    );
  }

  const root = env.MASTRA_PROJECT_ROOT || process.cwd();
  const localUrl = env.MASTRA_STORAGE_URL?.trim() || pathToFileURL(resolve(root, 'mastra.db')).href;
  validatePersistentFileUrl(localUrl);
  return { provider: 'local', url: localUrl };
}

function preparePostgresConnectionString(url: string | undefined): string | undefined {
  if (!url) return undefined;
  try {
    const connection = new URL(url);
    if (!POSTGRES_PROTOCOLS.includes(connection.protocol)) return undefined;
    const statementTimeout = connection.searchParams.getAll('statement_timeout').at(-1);
    const defaults = {
      connectionTimeoutMillis: '30000',
      statement_timeout: '30000',
      query_timeout: statementTimeout ?? '30000',
    };
    for (const [option, fallback] of Object.entries(defaults)) {
      const explicit = connection.searchParams.getAll(option).at(-1);
      const value = explicit ?? fallback;
      if (!/^\d+$/.test(value) || Number(value) > 2_147_483_647) return undefined;
      if (option !== 'statement_timeout' && Number(value) === 0) {
        // Omit zero so pg does not start a client-side timer for the truthy string "0".
        connection.searchParams.delete(option);
      } else if (explicit === undefined) {
        connection.searchParams.set(option, value);
      }
    }
    const { host, port } = parsePostgresConnectionString(connection.href);
    if (!host?.trim()) return undefined;
    if (port) {
      const portNumber = Number(port);
      if (!/^\d+$/.test(port) || portNumber < 1 || portNumber > 65_535) return undefined;
    }
    return connection.href;
  } catch {
    return undefined;
  }
}

function validateTursoConfiguration(
  url: string | undefined,
  authToken: string | undefined,
): 'valid' | 'invalid' | 'url-token' {
  if (!url) return 'invalid';
  try {
    const { hostname, protocol } = new URL(url);
    if (!hostname || !TURSO_PROTOCOLS.includes(protocol)) return 'invalid';
    // Use the driver's URL parsing without opening a connection to an unselected database.
    if (parseUri(url).query?.pairs.some(({ key }) => key === 'authToken')) return 'url-token';
    if (!authToken) return 'invalid';
    const config = expandConfig({ url, authToken }, true);
    if (!config.tls || (config.scheme !== 'https' && config.scheme !== 'wss')) return 'invalid';
    encodeBaseUrl(config.scheme, config.authority, config.path);
    return 'valid';
  } catch {
    return 'invalid';
  }
}

function validatePersistentFileUrl(url: string): void {
  try {
    const config = expandConfig({ url }, true);
    if (url.startsWith('file:') && config.path && !isInMemoryConfig(config)) return;
  } catch {
    // Driver errors may include the URL.
  }
  throw new Error('MASTRA_STORAGE_URL must be a persistent file: URL.');
}

export function createFactoryStorage(
  configuration: StorageConfiguration = selectStorageConfiguration(),
): LibSQLFactoryStorage | PgFactoryStorage {
  try {
    if ('connectionString' in configuration) {
      const storage = new PgFactoryStorage({ id: STORAGE_ID, connectionString: configuration.connectionString });
      const timeout = new URL(configuration.connectionString).searchParams.getAll('connectionTimeoutMillis').at(-1);
      const database = storage.authDatabase();
      if (database.dialect === 'postgres' && timeout !== undefined) {
        // pg-pool reads its own options when callers queue for a pooled client.
        const pool = database.pool as { options: { connectionTimeoutMillis?: number } };
        pool.options.connectionTimeoutMillis = Number(timeout);
      }
      return storage;
    }
    return new LibSQLFactoryStorage({ id: STORAGE_ID, url: configuration.url, authToken: configuration.authToken });
  } catch {
    throw new Error(
      `Invalid ${configuration.provider} storage configuration. Check the database connection variables.`,
    );
  }
}
