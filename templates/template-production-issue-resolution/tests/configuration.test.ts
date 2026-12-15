import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { cp, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { parseEnv } from 'node:util';
import { selectStorageConfiguration } from '../src/core/storage.ts';

const temporary = await mkdtemp(join(tmpdir(), 'production-issues-unit-'));
after(() => rm(temporary, { recursive: true, force: true }));
process.env.MASTRA_APP_DATA_DIR = temporary;
const { factoryConfiguration, projectScope, sandboxEnvironment, serverAddress } =
  await import('../src/configs/factory.ts');
const turso = { TURSO_DATABASE_URL: 'libsql://example.turso.io', TURSO_AUTH_TOKEN: 'server-secret' };
const postgres = { DATABASE_URL: 'postgres://operator:private@localhost:5432/issues' };

function node(args: string[], cwd: string, env: NodeJS.ProcessEnv = process.env): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, { cwd, env, stdio: 'pipe' });
    let output = '';
    child.stdout.on('data', chunk => (output += chunk));
    child.stderr.on('data', chunk => (output += chunk));
    child.on('error', reject);
    child.on('close', code => (code === 0 ? resolve() : reject(new Error(output))));
  });
}

test('storage selection preserves explicit precedence and complete managed alternatives', () => {
  assert.equal(selectStorageConfiguration({ MASTRA_PROJECT_ROOT: temporary }).provider, 'local');
  assert.equal(selectStorageConfiguration({ ...turso }).provider, 'turso');
  assert.equal(selectStorageConfiguration({ ...postgres }).provider, 'postgres');
  assert.equal(selectStorageConfiguration({ ...postgres, DATABASE_PROVIDER: 'neon' }).provider, 'neon');
  assert.equal(selectStorageConfiguration({ ...turso, DATABASE_URL: 'invalid' }).provider, 'turso');
  assert.equal(
    selectStorageConfiguration({ ...postgres, TURSO_DATABASE_URL: turso.TURSO_DATABASE_URL }).provider,
    'postgres',
  );
  assert.equal(selectStorageConfiguration({ ...turso, ...postgres, DATABASE_PROVIDER: 'turso' }).provider, 'turso');
  assert.equal(
    selectStorageConfiguration({ ...turso, ...postgres, DATABASE_PROVIDER: 'postgres' }).provider,
    'postgres',
  );
  assert.equal(
    selectStorageConfiguration({ ...turso, ...postgres, DATABASE_PROVIDER: 'local', MASTRA_PROJECT_ROOT: temporary })
      .provider,
    'local',
  );
  assert.throws(() => selectStorageConfiguration({ ...turso, ...postgres }), /Both Turso and PostgreSQL/);
});

test('an explicit PostgreSQL statement budget also sets the default client timeout', () => {
  for (const [options, expected] of [
    ['', '30000'],
    ['?statement_timeout=120000', '120000'],
    ['?statement_timeout=1000&statement_timeout=120000', '120000'],
    ['?statement_timeout=120000&query_timeout=45000', '45000'],
    ['?statement_timeout=120000&query_timeout=0', null],
    ['?statement_timeout=0', null],
  ] as const) {
    const configuration = selectStorageConfiguration({ DATABASE_URL: postgres.DATABASE_URL + options });
    assert.ok(configuration.provider === 'postgres');
    assert.equal(new URL(configuration.connectionString).searchParams.get('query_timeout'), expected);
  }
});

test('managed and invalid connection settings fail before a database opens without disclosing values', () => {
  const cases: NodeJS.ProcessEnv[] = [
    { MASTRA_ENVIRONMENT_ID: 'deployment' },
    { MASTRA_ENVIRONMENT_NAME: 'production' },
    { MASTRA_PLATFORM_REGION: 'us' },
    { NODE_ENV: 'production' },
    { MASTRA_ENVIRONMENT_ID: 'deployment', DATABASE_PROVIDER: 'local' },
    { DATABASE_PROVIDER: 'unknown' },
    { TURSO_AUTH_TOKEN: 'private-marker' },
    { DATABASE_PROVIDER: 'postgres', DATABASE_URL: 'postgres://private-marker@host:999999/issues' },
    { DATABASE_PROVIDER: 'turso', ...turso, TURSO_DATABASE_URL: 'libsql://example.turso.io?authToken=private-marker' },
    { DATABASE_PROVIDER: 'turso', ...turso, TURSO_DATABASE_URL: 'file:/private-marker.db' },
    { DATABASE_PROVIDER: 'turso', ...turso, TURSO_DATABASE_URL: 'http://example.turso.io' },
    { DATABASE_PROVIDER: 'turso', ...turso, TURSO_DATABASE_URL: 'libsql://example.turso.io?tls=0' },
    { DATABASE_PROVIDER: 'local', MASTRA_STORAGE_URL: 'file::memory:' },
    { DATABASE_PROVIDER: 'local', MASTRA_STORAGE_URL: 'file:/private-marker.db?mode=memory' },
  ];
  for (const env of cases) {
    const forbidden = [
      env.DATABASE_URL,
      env.TURSO_DATABASE_URL,
      env.MASTRA_STORAGE_URL,
      env.TURSO_AUTH_TOKEN,
      'private-marker',
    ];
    assert.throws(
      () => selectStorageConfiguration(env),
      error => {
        assert.ok(error instanceof Error);
        for (const value of forbidden) {
          if (value) assert.equal(error.message.includes(value), false, 'Connection errors must omit private values');
        }
        return true;
      },
    );
  }
});

test('local server configuration rejects non-loopback exposure and sandbox credentials stay server-side', () => {
  for (const host of ['0.0.0.0', 'example.com', '127.0.0.1.example.com']) {
    assert.throws(() => serverAddress({ HOST: host }), /loopback/);
  }
  assert.deepEqual(serverAddress({}), { host: '127.0.0.1', port: 4111 });
  assert.equal(serverAddress({ MASTRA_ENVIRONMENT_ID: 'hosted' }).host, '0.0.0.0');
  assert.deepEqual(
    sandboxEnvironment({
      HOME: '/home/operator',
      OPENAI_API_KEY: 'private',
      SENTRY_AUTH_TOKEN: 'private',
      TURSO_AUTH_TOKEN: 'private',
      FACTORY_CREDENTIAL_ENCRYPTION_KEY: 'private',
    }),
    { HOME: '/home/operator' },
  );
  assert.throws(() => projectScope({ FACTORY_PROJECT_ID: 'project' }), /together/);
  assert.throws(() => projectScope({ FACTORY_PROJECT_ID: 'project', FACTORY_ORG_ID: 'acme' }), /FACTORY_ORG_ID=local/);
  assert.throws(() => factoryConfiguration({} as never, {}), /ENCRYPTION_KEY/);
});

test('repeated and concurrent setup repairs scaffold keys while preserving all existing configuration', async () => {
  const root = await mkdtemp(join(temporary, 'setup-'));
  await mkdir(join(root, 'scripts'));
  await cp(new URL('../scripts/setup.mjs', import.meta.url), join(root, 'scripts/setup.mjs'));
  await cp(new URL('../.env.example', import.meta.url), join(root, '.env.example'));
  for (const [existing, mode] of [
    [undefined, undefined],
    ['OPENAI_API_KEY=keep-existing\nFACTORY_CREDENTIAL_ENCRYPTION_KEY=\nCUSTOM=preserved\n', 0o644],
    // A read-only scaffold becomes writable by its owner only after setup restricts access.
    ['CUSTOM=preserved\n', 0o444],
  ] as const) {
    await rm(join(root, '.env'), { force: true });
    if (existing !== undefined) await writeFile(join(root, '.env'), existing, { mode });
    const setups = await Promise.allSettled([node(['scripts/setup.mjs'], root), node(['scripts/setup.mjs'], root)]);
    for (const setup of setups) if (setup.status === 'rejected') throw setup.reason;
    const first = await readFile(join(root, '.env'), 'utf8');
    const values = parseEnv(first);
    assert.equal(Buffer.from(values.FACTORY_CREDENTIAL_ENCRYPTION_KEY!, 'base64').length, 32);
    if (existing !== undefined) {
      const { FACTORY_CREDENTIAL_ENCRYPTION_KEY: _old, ...before } = parseEnv(existing);
      assert.deepEqual(Object.fromEntries(Object.keys(before).map(key => [key, values[key]])), before);
    }
    await node(['scripts/setup.mjs'], root);
    assert.equal(await readFile(join(root, '.env'), 'utf8'), first);
    if (process.platform !== 'win32') assert.equal((await stat(join(root, '.env'))).mode & 0o777, 0o600);
  }
});

test('hosted execution keeps Platform identity and sandbox configuration', () => {
  const key = Buffer.alloc(32, 5).toString('base64');
  for (const hosted of [{ MASTRA_ENVIRONMENT_ID: 'platform' }, { NODE_ENV: 'production' }]) {
    const config = factoryConfiguration({} as never, { ...hosted, FACTORY_CREDENTIAL_ENCRYPTION_KEY: key });
    assert.equal(config.auth, undefined);
    assert.equal(config.sandbox, undefined);
  }
});
