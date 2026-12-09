import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readdir, readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout } from 'node:timers/promises';
import { test } from 'node:test';
import type { ChildProcess } from 'node:child_process';
import type { TestContext } from 'node:test';

const entry = fileURLToPath(new URL('../.mastra/output/index.mjs', import.meta.url));
const executable = process.execPath;
const testKey = randomBytes(32).toString('base64');

async function freePort(): Promise<number> {
  const server = createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const port = address.port;
  await new Promise<void>((resolve, reject) => server.close(error => (error ? reject(error) : resolve())));
  return port;
}

function environment(root: string, port: number, configured: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  // Do not inherit deployed auth, provider selectors or credentials from the test runner.
  return {
    PATH: process.env.PATH,
    HOME: root,
    TMPDIR: tmpdir(),
    LANG: 'en_US.UTF-8',
    NODE_ENV: 'development',
    HOST: '127.0.0.1',
    PORT: String(port),
    MASTRA_PROJECT_ROOT: root,
    MASTRA_APP_DATA_DIR: join(root, 'app-data'),
    MASTRA_TELEMETRY_DISABLED: '1',
    FACTORY_CREDENTIAL_ENCRYPTION_KEY: testKey,
    OPENAI_API_KEY: 'test-only-no-model-call',
    ...configured,
  };
}

async function stop(child?: ChildProcess): Promise<void> {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  const closed = once(child, 'close');
  child.kill('SIGTERM');
  const kill = globalThis.setTimeout(() => child.kill('SIGKILL'), 5000);
  kill.unref();
  await closed;
  clearTimeout(kill);
}

async function start(root: string, port: number, configured: NodeJS.ProcessEnv) {
  const child = spawn(executable, [entry], { cwd: root, env: environment(root, port, configured), stdio: 'pipe' });
  let output = '';
  child.stdout!.on('data', chunk => (output += chunk));
  child.stderr!.on('data', chunk => (output += chunk));
  const base = `http://127.0.0.1:${port}`;
  const request = async (path: string, method = 'GET', body?: unknown) => {
    const response = await fetch(`${base}${path}`, {
      method,
      headers: { Origin: base, ...(body ? { 'Content-Type': 'application/json' } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    const text = await response.text();
    assert.ok(response.ok, `${method} ${path}: ${response.status} ${text}`);
    return text ? JSON.parse(text) : undefined;
  };
  for (let attempt = 0; attempt < 300; attempt++) {
    if (child.exitCode !== null || child.signalCode !== null) throw new Error(`Factory startup failed: ${output}`);
    try {
      await fetch(`${base}/api/health`, { signal: AbortSignal.timeout(1000) });
      return { child, request, output: () => output, base };
    } catch {
      await setTimeout(100);
    }
  }
  await stop(child);
  throw new Error(`Factory did not listen: ${output}`);
}

async function restartJourney(t: TestContext, provider: string, configured: NodeJS.ProcessEnv) {
  const root = await mkdtemp(join(tmpdir(), `production-issues-${provider}-`));
  // The first run uses a project .env just like the one-command setup output.
  await writeFile(join(root, '.env'), `FACTORY_CREDENTIAL_ENCRYPTION_KEY=${testKey}\n`);
  const port = await freePort();
  let server = await start(root, port, configured);
  t.after(() => stop(server.child));
  const credential = 'sk-test-local-operator-only';
  if (provider === 'local') {
    const identity = await server.request('/auth/me');
    assert.equal(identity.authenticated, true);
    const page = await fetch(server.base);
    assert.equal(page.status, 200);
    assert.match(await page.text(), /<html/);
    const openai = (await server.request('/web/config/providers')).providers.find(
      (item: { provider: string }) => item.provider === 'openai',
    );
    assert.equal(openai.source, 'none', 'A server-side OpenAI key must not enroll any account automatically');
    for (const headers of [
      { Origin: 'https://unrelated.example' },
      { Host: `unrelated.example:${port}`, Origin: server.base },
      {},
    ]) {
      const status = await new Promise<number>((resolve, reject) => {
        // Node fetch normalizes Host. Use a real HTTP client that sends the attempted spoof verbatim.
        const request = httpRequest(
          `${server.base}/web/factory/projects`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', ...headers },
          },
          response => {
            response.resume();
            resolve(response.statusCode!);
          },
        );
        request.on('error', reject);
        request.end(JSON.stringify({ name: 'Unauthorized creation' }));
      });
      assert.ok(
        [401, 403].includes(status),
        `Foreign hosts and origins cannot create a project: ${JSON.stringify(headers)} returned ${status}`,
      );
    }
    const deniedKey = await fetch(`${server.base}/web/config/providers/openai/key`, {
      method: 'PUT',
      headers: { Origin: 'https://unrelated.example', 'Content-Type': 'application/json' },
      body: JSON.stringify({ key: 'sk-untrusted' }),
    });
    assert.ok([401, 403].includes(deniedKey.status));
    assert.equal((await server.request('/web/factory/projects')).projects.length, 0);
    await server.request('/web/config/providers/openai/key', 'PUT', { key: credential });
    const deniedRead = await fetch(`${server.base}/web/config/providers`, {
      headers: { Origin: 'https://unrelated.example' },
    });
    assert.ok([401, 403].includes(deniedRead.status), 'Credential status is unavailable to other origins');
  }
  const name = `Checkout incident ${randomUUID()}`;
  const { project } = await server.request('/web/factory/projects', 'POST', { name });
  const { project: other } = await server.request('/web/factory/projects', 'POST', { name: `Other ${randomUUID()}` });
  assert.equal(project.name, name);
  assert.equal(project.orgId, 'local');
  const operator = {
    key: 'operator-notes',
    name: 'Operator notes',
    phases: [{ key: 'notes', name: 'Notes', kind: 'resting', nextPhases: [] }],
  };
  await server.request(`/web/factory/projects/${other.id}/boards`, 'POST', operator);
  const originalBoards = await server.request(`/web/factory/projects/${other.id}/boards`);
  await stop(server.child);

  server = await start(root, port, { ...configured, FACTORY_ORG_ID: project.orgId, FACTORY_PROJECT_ID: project.id });
  if (provider === 'local') {
    const openai = (await server.request('/web/config/providers')).providers.find(
      (item: { provider: string }) => item.provider === 'openai',
    );
    assert.equal(openai.source, 'stored-user', 'The enrolled local credential must decrypt after restart');
  }
  const { project: restored } = await server.request(`/web/factory/projects/${project.id}`);
  assert.equal(restored.id, project.id);
  assert.equal(restored.orgId, project.orgId);
  assert.equal(restored.name, name);
  const board = await server.request(`/web/factory/projects/${project.id}/boards/observability`);
  assert.match(JSON.stringify(board), /Production issues/);
  assert.match(JSON.stringify(board), /factory-triage/);
  assert.deepEqual(await server.request(`/web/factory/projects/${other.id}/boards`), originalBoards);
  assert.match(
    server.output(),
    new RegExp(
      `storage=${provider}; driver=${['local', 'turso'].includes(provider) ? 'LibSQLFactoryStorage' : 'PgFactoryStorage'}`,
    ),
  );
  // A second restart checks stable registration and the same persisted project identity.
  await stop(server.child);
  server = await start(root, port, { ...configured, FACTORY_ORG_ID: project.orgId, FACTORY_PROJECT_ID: project.id });
  assert.equal((await server.request(`/web/factory/projects/${project.id}`)).project.id, project.id);
  assert.deepEqual(await server.request(`/web/factory/projects/${project.id}/boards/observability`), board);
  await server.request(`/web/factory/projects/${other.id}`, 'DELETE');
  await server.request(`/web/factory/projects/${project.id}`, 'DELETE');
  await stop(server.child);
  if (provider === 'local') {
    const databaseFiles = (await readdir(root)).filter(name => name.startsWith('mastra.db'));
    assert.ok(databaseFiles.length > 0);
    for (const file of databaseFiles) {
      assert.ok(
        !(await readFile(join(root, file))).includes(Buffer.from(credential)),
        'Local credentials must be encrypted on disk',
      );
    }
  }
}

test('local_factory_project_survives_restart', { timeout: 120_000 }, async t => {
  await restartJourney(t, 'local', {});
});

test('managed_factory_storage_survives_restart', { timeout: 360_000 }, async t => {
  const backends = [
    {
      provider: 'turso',
      variables: ['F1_TEST_TURSO_URL', 'F1_TEST_TURSO_TOKEN'],
      configuration: () => ({
        DATABASE_PROVIDER: 'turso',
        TURSO_DATABASE_URL: process.env.F1_TEST_TURSO_URL,
        TURSO_AUTH_TOKEN: process.env.F1_TEST_TURSO_TOKEN,
      }),
    },
    {
      provider: 'neon',
      variables: ['F1_TEST_NEON_URL'],
      configuration: () => ({ DATABASE_PROVIDER: 'neon', DATABASE_URL: process.env.F1_TEST_NEON_URL }),
    },
    {
      provider: 'postgres',
      variables: ['F1_TEST_POSTGRES_URL'],
      configuration: () => ({ DATABASE_PROVIDER: 'postgres', DATABASE_URL: process.env.F1_TEST_POSTGRES_URL }),
    },
  ];
  // Every attachment is a separate subtest. Missing one never suppresses another backend's evidence.
  // The focused script uses Node's explicit skip pattern; F1_TEST_BACKENDS is intentionally ignored.
  for (const backend of backends) {
    await t.test(backend.provider, async subtest => {
      const missing = backend.variables.filter(name => !process.env[name]?.trim());
      assert.equal(
        missing.length,
        0,
        `Missing required ${backend.provider} attachment: ${missing.join(', ')}. Full F1 verification requires all three managed backends.`,
      );
      await restartJourney(subtest, backend.provider, backend.configuration());
    });
  }
});

test('managed_configuration_fails_without_local_fallback', { timeout: 120_000 }, async () => {
  const secret = 'credential-must-never-appear';
  const cases = [
    { MASTRA_ENVIRONMENT_ID: 'hosted' },
    { MASTRA_ENVIRONMENT_ID: 'hosted', DATABASE_PROVIDER: 'local' },
    { MASTRA_ENVIRONMENT_ID: 'hosted', TURSO_AUTH_TOKEN: secret },
    {
      MASTRA_ENVIRONMENT_ID: 'hosted',
      DATABASE_PROVIDER: 'postgres',
      DATABASE_URL: `https://${secret}@database.invalid/app`,
    },
    {
      MASTRA_ENVIRONMENT_ID: 'hosted',
      TURSO_DATABASE_URL: 'libsql://example.turso.io',
      TURSO_AUTH_TOKEN: secret,
      DATABASE_URL: `postgres://operator:${secret}@database.invalid/app`,
    },
  ];
  for (const configured of cases) {
    const root = await mkdtemp(join(tmpdir(), 'production-issues-invalid-'));
    const child = spawn(executable, [entry], { cwd: root, env: environment(root, 4111, configured), stdio: 'pipe' });
    let output = '';
    child.stdout!.on('data', chunk => (output += chunk));
    child.stderr!.on('data', chunk => (output += chunk));
    const timer = globalThis.setTimeout(() => child.kill('SIGKILL'), 15000);
    const [code, signal] = await once(child, 'close');
    clearTimeout(timer);
    assert.notEqual(code, 0);
    assert.equal(signal, null, 'Invalid configuration must fail before network access');
    assert.ok(!output.includes(secret), 'Configuration errors must not expose credentials');
    assert.match(output, /Configure Turso|requires|Invalid PostgreSQL|Both Turso/);
    assert.ok(!(await readdir(root)).some(name => name.endsWith('.db')), 'No local database may be created');
  }
});
