import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { cp, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { createServer as createHttpServer, request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { setTimeout } from 'node:timers/promises';
import { test } from 'node:test';
import { promisify } from 'node:util';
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

const childClosures = new WeakMap<ChildProcess, Promise<unknown>>();

async function stop(child?: ChildProcess): Promise<void> {
  if (!child) return;
  const closed = childClosures.get(child);
  if (child.exitCode !== null || child.signalCode !== null) {
    await closed;
    return;
  }
  child.kill('SIGTERM');
  const kill = globalThis.setTimeout(() => child.kill('SIGKILL'), 5000);
  kill.unref();
  await closed;
  clearTimeout(kill);
}

async function start(
  root: string,
  port: number,
  configured: NodeJS.ProcessEnv,
  testSignal?: AbortSignal,
  args = [entry],
) {
  const elapsed = AbortSignal.timeout(30000);
  const startup = testSignal ? AbortSignal.any([testSignal, elapsed]) : elapsed;
  startup.throwIfAborted();
  const child = spawn(executable, args, {
    cwd: root,
    env: environment(root, port, configured),
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  });
  const closed = new Promise(resolve => child.once('close', resolve));
  childClosures.set(child, closed);
  let spawnError: Error | undefined;
  child.on('error', error => {
    spawnError = error;
  });
  let ready = false;
  child.on('message', (message: { type?: string; port?: number }) => {
    if (message.type === 'server-ready' && message.port === port) ready = true;
  });
  let output = '';
  child.stdout!.on('data', chunk => (output += chunk));
  child.stderr!.on('data', chunk => (output += chunk));
  const base = `http://127.0.0.1:${port}`;
  const request = async (path: string, method = 'GET', body?: unknown) => {
    const response = await fetch(`${base}${path}`, {
      method,
      signal: AbortSignal.timeout(10000),
      headers: { Origin: base, ...(body ? { 'Content-Type': 'application/json' } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    const text = await response.text();
    assert.ok(response.ok, `${method} ${path}: ${response.status} ${text}`);
    return text ? JSON.parse(text) : undefined;
  };
  try {
    for (;;) {
      startup.throwIfAborted();
      if (spawnError || child.exitCode !== null || child.signalCode !== null) {
        await closed;
        throw new Error(`Factory startup failed (code=${child.exitCode}, signal=${child.signalCode}): ${output}`, {
          cause: spawnError,
        });
      }
      if (ready) {
        let healthy = false;
        try {
          const health = await fetch(`${base}/health`, {
            signal: AbortSignal.any([startup, AbortSignal.timeout(1000)]),
          });
          healthy = health.ok;
          await health.body?.cancel();
        } catch {}
        startup.throwIfAborted();
        if (healthy) return { child, request, output: () => output, base };
      }
      await setTimeout(100, undefined, { signal: startup });
    }
  } catch (error) {
    await stop(child);
    if (testSignal?.aborted) testSignal.throwIfAborted();
    if (elapsed.aborted) throw new Error(`Factory did not listen: ${output}`, { cause: error });
    throw error;
  }
}

async function restartJourney(t: TestContext, provider: string, configured: NodeJS.ProcessEnv) {
  const root = await mkdtemp(join(tmpdir(), `production-issues-${provider}-`));
  let server: Awaited<ReturnType<typeof start>>;
  let port: number;
  const projects = new Map<string, string | undefined>();
  async function createProject(name: string) {
    projects.set(name, undefined);
    const { project } = await server.request('/web/factory/projects', 'POST', { name });
    projects.set(name, project.id);
    return project;
  }
  configured = { ...configured, FACTORY_CREDENTIAL_ENCRYPTION_KEY: undefined };
  t.after(async () => {
    try {
      if (projects.size) {
        if (!server || server.child.exitCode !== null || server.child.signalCode !== null)
          server = await start(root, port, configured);
        const cleanup = await Promise.allSettled(
          [...projects].map(async ([name, id]) => {
            if (!id) {
              const listing = await server.request('/web/factory/projects');
              id = listing.projects.find((project: { name: string }) => project.name === name)?.id;
            }
            if (id) await server.request(`/web/factory/projects/${id}`, 'DELETE');
          }),
        );
        const errors = cleanup.filter(result => result.status === 'rejected').map(result => result.reason);
        if (errors.length) throw new AggregateError(errors, 'Managed test projects could not be removed');
      }
    } finally {
      try {
        await stop(server?.child);
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    }
  });
  await writeFile(join(root, '.env'), `FACTORY_CREDENTIAL_ENCRYPTION_KEY=${testKey}\n`);
  port = await freePort();
  server = await start(root, port, configured, t.signal);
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
  const project = await createProject(name);
  const otherName = `Other ${randomUUID()}`;
  const other = await createProject(otherName);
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

  if (provider === 'local' || provider === 'postgres') {
    const migrate = async (...args: string[]) => {
      const script = fileURLToPath(new URL('../scripts/migrate.mjs', import.meta.url));
      const { stdout } = await promisify(execFile)(executable, [script, '--json', ...args], {
        cwd: root,
        env: environment(root, port, configured),
        signal: t.signal,
      });
      return JSON.parse(stdout);
    };
    const preview = await migrate('--dry-run');
    assert.equal(preview.mode, 'dry-run');
    const status = await migrate('--status');
    if (provider === 'local') assert.ok(status.entries.some((entry: { status: string }) => entry.status === 'pending'));
    assert.equal((await migrate()).complete, true);
    const migrated = await migrate('--status');
    assert.ok(migrated.entries.length > 0);
    assert.ok(migrated.entries.every((entry: { status: string }) => entry.status === 'done'));
    assert.equal((await migrate()).complete, true);
  }

  server = await start(
    root,
    port,
    { ...configured, FACTORY_ORG_ID: project.orgId, FACTORY_PROJECT_ID: project.id },
    t.signal,
  );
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
  server = await start(
    root,
    port,
    { ...configured, FACTORY_ORG_ID: project.orgId, FACTORY_PROJECT_ID: project.id },
    t.signal,
  );
  assert.equal((await server.request(`/web/factory/projects/${project.id}`)).project.id, project.id);
  assert.deepEqual(await server.request(`/web/factory/projects/${project.id}/boards/observability`), board);
  await server.request(`/web/factory/projects/${other.id}`, 'DELETE');
  projects.delete(otherName);
  await server.request(`/web/factory/projects/${project.id}`, 'DELETE');
  projects.delete(name);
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

test('canceling startup stops the child and waits for shutdown', { timeout: 10000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'factory-startup-cancel-'));
  const control = new AbortController();
  const marker = join(root, 'child-state');
  const canceled = new Error('Startup canceled by test');
  const startup = start(root, await freePort(), {}, AbortSignal.any([control.signal, t.signal]), [
    '-e',
    `const fs = require('node:fs');
     const marker = process.argv[1];
     process.on('SIGTERM', () => { fs.writeFileSync(marker, 'closed'); process.exit(0); });
     fs.writeFileSync(marker, String(process.pid));
     setInterval(() => {}, 1000);`,
    marker,
  ]);
  const rejected = assert.rejects(startup, error => error === canceled);
  try {
    while (!(await readdir(root)).includes('child-state')) await setTimeout(20, undefined, { signal: t.signal });
    control.abort(canceled);
    await rejected;
    // Windows terminates the child without running its SIGTERM handler.
    const state = await readFile(marker, 'utf8');
    if (process.platform === 'win32') assert.throws(() => process.kill(Number(state), 0), { code: 'ESRCH' });
    else assert.equal(state, 'closed');
  } finally {
    control.abort(canceled);
    await startup.catch(() => {});
    await rm(root, { recursive: true, force: true });
  }
});

for (const skip of [undefined, '1']) {
  const scenario = skip ? 'ignores .env with MASTRA_SKIP_DOTENV' : 'changes databases on .env reload';
  test(`Factory dev ${scenario}`, { timeout: 60_000 }, async t => {
    const root = await mkdtemp(join(tmpdir(), 'factory-dev-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const template = fileURLToPath(new URL('../', import.meta.url));
    for (const path of ['package.json', 'tsconfig.json', 'scripts/cli.mjs', 'src']) {
      await cp(join(template, path), join(root, path), {
        recursive: true,
        filter: source => source !== join(template, 'src/mastra/public/factory'),
      });
    }
    await symlink(join(template, 'node_modules'), join(root, 'node_modules'), 'junction');
    const selectDatabase = (name?: string) =>
      writeFile(join(root, '.env'), name ? `MASTRA_STORAGE_URL=${pathToFileURL(join(root, name))}\n` : '');
    await selectDatabase(skip ? 'ignored.db' : undefined);
    const port = await freePort();
    const child = spawn(executable, ['scripts/cli.mjs', 'dev'], {
      cwd: root,
      env: environment(root, port, { MASTRA_SKIP_DOTENV: skip }),
    });
    childClosures.set(child, once(child, 'close'));
    let output = '';
    child.stdout.on('data', chunk => (output += chunk));
    child.stderr.on('data', chunk => (output += chunk));
    async function waitForServer(starts: number) {
      while (!t.signal.aborted) {
        assert.equal(child.exitCode, null, output);
        if (output.split('[production-issues] Factory ready').length > starts) {
          const health = await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(1000) }).catch(
            () => undefined,
          );
          await health?.body?.cancel();
          if (health?.ok) return;
        }
        await setTimeout(100, undefined, { signal: t.signal });
      }
      t.signal.throwIfAborted();
    }
    try {
      await waitForServer(1);
      const files = await readdir(root);
      assert.ok(files.includes('mastra.db'));
      assert.ok(!files.includes('ignored.db'));
      assert.doesNotMatch(output, /storage migrations (not finished|could not be checked)/);
      if (!skip) {
        const base = `http://127.0.0.1:${port}`;
        const response = await fetch(`${base}/web/factory/projects`, {
          method: 'POST',
          headers: { Origin: base, 'Content-Type': 'application/json' },
          body: JSON.stringify({ name: 'Service incidents' }),
        });
        assert.ok(response.ok, `Project creation failed with HTTP ${response.status}`);
        const { project } = await response.json();
        await selectDatabase('second.db');
        await waitForServer(2);
        assert.ok((await readdir(root)).includes('second.db'), 'The reloaded server still uses the first database');
        await selectDatabase();
        await waitForServer(3);
        const restored = await fetch(`${base}/web/factory/projects/${project.id}`, { headers: { Origin: base } });
        assert.equal((await restored.json()).project.id, project.id);
        assert.doesNotMatch(output, /storage migrations (not finished|could not be checked)/);
        const script = join(template, 'scripts/migrate.mjs');
        const { stdout } = await promisify(execFile)(executable, [script, '--status', '--json'], {
          cwd: root,
          env: environment(root, port),
          signal: t.signal,
        });
        assert.equal(JSON.parse(stdout).complete, true);
      }
    } finally {
      await stop(child);
    }
  });
}

test('local_factory_project_survives_restart', { timeout: 120_000 }, async t => {
  await restartJourney(t, 'local', {});
});

test('managed_factory_storage_survives_restart', { timeout: 360_000 }, async t => {
  const backends = [
    {
      provider: 'turso',
      variables: ['FACTORY_TEST_TURSO_URL', 'FACTORY_TEST_TURSO_TOKEN'],
      configuration: () => ({
        DATABASE_PROVIDER: 'turso',
        TURSO_DATABASE_URL: process.env.FACTORY_TEST_TURSO_URL,
        TURSO_AUTH_TOKEN: process.env.FACTORY_TEST_TURSO_TOKEN,
      }),
    },
    {
      provider: 'neon',
      variables: ['FACTORY_TEST_NEON_URL'],
      configuration: () => ({ DATABASE_PROVIDER: 'neon', DATABASE_URL: process.env.FACTORY_TEST_NEON_URL }),
    },
    {
      provider: 'postgres',
      variables: ['FACTORY_TEST_POSTGRES_URL'],
      configuration: () => ({ DATABASE_PROVIDER: 'postgres', DATABASE_URL: process.env.FACTORY_TEST_POSTGRES_URL }),
    },
  ];
  // Every attachment is a separate subtest. Missing one never suppresses another backend's evidence.
  for (const backend of backends) {
    await t.test(backend.provider, async subtest => {
      const missing = backend.variables.filter(name => !process.env[name]?.trim());
      assert.equal(
        missing.length,
        0,
        `Missing required ${backend.provider} attachment: ${missing.join(', ')}. Full lifecycle verification requires all three managed backends.`,
      );
      await restartJourney(subtest, backend.provider, backend.configuration());
    });
  }
});

test('managed_configuration_fails_without_local_fallback', { timeout: 120_000 }, async t => {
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
    t.after(() => rm(root, { recursive: true, force: true }));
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

const publicOrigin = 'https://factory-api.example.test';
const explicitOrigin = 'https://existing-api.example.test';
const callbackPath = '/auth/github/callback';
const connectPath = '/auth/github/connect';
const operatorHeaders = { Authorization: 'Bearer lifecycle-operator' };
const githubApp = {
  GITHUB_APP_ID: '731',
  GITHUB_APP_CLIENT_ID: 'lifecycle-client',
  GITHUB_APP_CLIENT_SECRET: 'lifecycle-client-secret',
  GITHUB_APP_PRIVATE_KEY: 'unused-fixture-private-key',
  GITHUB_APP_SLUG: 'lifecycle-app',
  GITHUB_WEBHOOK_SECRET: 'lifecycle-webhook-secret',
};

async function githubLifecycle(t: TestContext) {
  const databaseUrl = process.env.FACTORY_TEST_POSTGRES_URL;
  assert.ok(databaseUrl?.trim(), 'The hosted GitHub lifecycle tests require an isolated FACTORY_TEST_POSTGRES_URL');
  const root = await mkdtemp(join(tmpdir(), 'production-issues-github-'));
  const orgId = randomUUID();
  const exchanges: Array<{ code: string; redirectUri: string }> = [];
  const platformOrigins: Array<string | null> = [];
  const children = new Set<ChildProcess>();
  const platformInstallUrl = 'https://platform-github.example.test/install';
  const edge = createHttpServer(async (request, response) => {
    const url = new URL(request.url ?? '/', 'http://127.0.0.1');
    const reply = (body: unknown, status = 200) => {
      response.writeHead(status, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify(body));
    };
    switch (`${request.method} ${url.pathname}`) {
      case 'GET /auth/verify':
        if (request.headers.authorization !== operatorHeaders.Authorization)
          return reply({ error: 'unauthorized' }, 401);
        return reply({
          user: { id: 'user-lifecycle', email: 'operator@example.test' },
          organizationId: orgId,
          role: 'admin',
        });
      case 'POST /login/oauth/access_token': {
        let text = '';
        for await (const chunk of request) text += chunk;
        const { code, redirect_uri: redirectUri } = JSON.parse(text);
        exchanges.push({ code, redirectUri });
        return reply({ access_token: 'fixture-user-token' });
      }
      case 'GET /user/installations':
        if (request.headers.authorization !== 'token fixture-user-token') return reply({ error: 'unauthorized' }, 401);
        return reply({
          total_count: 1,
          installations: [{ id: 4182, account: { login: 'checkout', type: 'Organization' } }],
        });
      case 'GET /v1/server/github-app/install-url':
        if (request.headers.authorization !== 'Bearer lifecycle-platform-token')
          return reply({ error: 'unauthorized' }, 401);
        platformOrigins.push(url.searchParams.get('originator'));
        return reply({ url: platformInstallUrl });
      default:
        return reply({ error: 'Unexpected fixture request' }, 404);
    }
  });
  t.after(async () => {
    await Promise.all([...children].map(stop));
    edge.closeAllConnections();
    if (edge.listening)
      await new Promise<void>((resolve, reject) => edge.close(error => (error ? reject(error) : resolve())));
    await rm(root, { recursive: true, force: true });
  });
  edge.listen(0, '127.0.0.1');
  await once(edge, 'listening');
  const address = edge.address();
  assert.ok(address && typeof address === 'object');
  const edgeUrl = `http://127.0.0.1:${address.port}`;
  const managed = {
    MASTRA_ENVIRONMENT_ID: 'hosted-github-lifecycle',
    DATABASE_PROVIDER: 'postgres',
    DATABASE_URL: databaseUrl,
    MASTRA_SHARED_API_URL: edgeUrl,
  };
  const transport = fileURLToPath(new URL('./fixtures/github-oauth-transport.mjs', import.meta.url));
  const boot = async (configured: NodeJS.ProcessEnv, startupEntry = entry) => {
    const server = await start(root, await freePort(), { ...configured, OAUTH_TEST_EDGE: edgeUrl }, t.signal, [
      '--import',
      transport,
      startupEntry,
    ]);
    children.add(server.child);
    return server;
  };
  return { boot, root, managed, edgeUrl, exchanges, platformOrigins, platformInstallUrl };
}

async function githubRedirect(base: string, path: string, headers: HeadersInit): Promise<string> {
  const response = await fetch(`${base}${path}`, { headers, redirect: 'manual', signal: AbortSignal.timeout(5000) });
  const location = response.headers.get('location');
  assert.ok(
    response.status === 302 && location,
    `${path.split('?')[0]} returned ${response.status}: ${await response.text()}`,
  );
  return location;
}

test('hosted_github_app_uses_stable_environment_configuration', { timeout: 120_000 }, async t => {
  const { boot, root, managed, exchanges } = await githubLifecycle(t);
  const secret = `  state-key-${randomUUID()}  `;
  const callbackUrl = `${publicOrigin}${callbackPath}`;
  // Exercise the actual project environment loader, including whitespace in the signing key.
  await writeFile(
    join(root, '.env'),
    `FACTORY_PUBLIC_URL=${publicOrigin}/\nFACTORY_STATE_SECRET=${JSON.stringify(secret)}\n`,
  );
  const configured = { ...managed, ...githubApp };
  const first = await boot(configured);
  const authorization = new URL(await githubRedirect(first.base, connectPath, operatorHeaders));
  assert.equal(`${authorization.origin}${authorization.pathname}`, 'https://github.com/login/oauth/authorize');
  assert.equal(authorization.searchParams.get('client_id'), githubApp.GITHUB_APP_CLIENT_ID);
  assert.equal(authorization.searchParams.get('redirect_uri'), callbackUrl);
  const state = authorization.searchParams.get('state');
  assert.ok(state, 'GitHub authorization must carry state');
  assert.ok(!authorization.href.includes(secret.trim()), 'The signing key must stay out of the browser redirect');

  await stop(first.child);
  const callback = (code: string, state: string) => `${callbackPath}?${new URLSearchParams({ code, state })}`;
  const changedKey = await boot({ ...configured, FACTORY_STATE_SECRET: secret.trim() });
  assert.equal(
    await githubRedirect(changedKey.base, callback('different-key', state), operatorHeaders),
    '/?github=error',
  );
  assert.deepEqual(exchanges, [], 'Changing the signing key must prevent the code exchange');
  await stop(changedKey.child);

  const restarted = await boot(configured);
  const invalidState = (state.startsWith('A') ? 'B' : 'A') + state.slice(1);
  assert.equal(
    await githubRedirect(restarted.base, callback('invalid-state', invalidState), operatorHeaders),
    '/?github=error',
  );
  assert.deepEqual(exchanges, [], 'Invalid state must be rejected before the code exchange');
  assert.equal(
    await githubRedirect(restarted.base, callback('valid-code', state), operatorHeaders),
    '/?github=connected',
  );
  assert.deepEqual(exchanges, [{ code: 'valid-code', redirectUri: callbackUrl }]);
  const status = await fetch(`${restarted.base}/web/github/status`, { headers: operatorHeaders });
  assert.equal(status.status, 200);
  const connection = await status.json();
  assert.equal(connection.connected, true);
  assert.deepEqual(connection.installations, [
    { installationId: 4182, accountLogin: 'checkout', accountType: 'Organization' },
  ]);
  assert.ok(
    !JSON.stringify(connection).includes(secret.trim()),
    'The signing key must stay out of the connection response',
  );
});

test('hosted_github_app_rejects_invalid_environment_configuration', { timeout: 120_000 }, async t => {
  const { boot, managed } = await githubLifecycle(t);
  const secret = 'state-value-must-be-redacted';
  const valid = { FACTORY_PUBLIC_URL: publicOrigin, FACTORY_STATE_SECRET: secret };
  const invalid: Array<{ name: string; overrides: NodeJS.ProcessEnv; diagnostic: RegExp }> = [
    { name: 'missing origin', overrides: { FACTORY_PUBLIC_URL: undefined }, diagnostic: /FACTORY_PUBLIC_URL/ },
    { name: 'missing secret', overrides: { FACTORY_STATE_SECRET: undefined }, diagnostic: /FACTORY_STATE_SECRET/ },
    { name: 'blank origin', overrides: { FACTORY_PUBLIC_URL: '   ' }, diagnostic: /FACTORY_PUBLIC_URL/ },
    { name: 'blank secret', overrides: { FACTORY_STATE_SECRET: '   ' }, diagnostic: /FACTORY_STATE_SECRET/ },
    ...[
      'not-a-url',
      'http://invalid-origin.example.test',
      'https://operator:password@invalid-origin.example.test',
      'https://invalid-origin.example.test/path',
      'https://invalid-origin.example.test/?query=private',
      'https://invalid-origin.example.test/#private',
    ].map(value => ({
      name: 'invalid origin',
      overrides: { FACTORY_PUBLIC_URL: value },
      diagnostic: /FACTORY_PUBLIC_URL/,
    })),
  ];
  for (const { name, overrides, diagnostic } of invalid) {
    const configured = { ...valid, ...overrides };
    await assert.rejects(
      async () => {
        const running = await boot({ ...managed, ...githubApp, ...configured });
        await stop(running.child);
      },
      error => {
        assert.ok(error instanceof Error);
        assert.match(error.message, /Factory startup failed \(code=[1-9]\d*, signal=null\)/);
        assert.match(error.message, diagnostic);
        for (const value of Object.values(configured)) {
          if (value?.trim())
            assert.ok(!error.message.includes(value), 'Startup diagnostics must omit configuration values');
        }
        return true;
      },
      `${name} must prevent hosted GitHub App startup`,
    );
  }
  const corrected = await boot({ ...managed, ...githubApp, ...valid });
  const authorization = new URL(await githubRedirect(corrected.base, connectPath, operatorHeaders));
  assert.equal(authorization.searchParams.get('redirect_uri'), `${publicOrigin}${callbackPath}`);
});

test('github_app_configuration_preserves_existing_boot_modes', { timeout: 120_000 }, async t => {
  const { boot, managed, edgeUrl, platformOrigins, platformInstallUrl } = await githubLifecycle(t);
  const explicitEntry = fileURLToPath(new URL('./fixtures/explicit-hosted-factory.ts', import.meta.url));
  const explicit = await boot({ ...managed, ...githubApp, EXPLICIT_FACTORY_ORIGIN: explicitOrigin }, explicitEntry);
  const explicitAuth = new URL(await githubRedirect(explicit.base, connectPath, operatorHeaders));
  assert.equal(explicitAuth.searchParams.get('redirect_uri'), `${explicitOrigin}${callbackPath}`);
  const status = await fetch(`${explicit.base}/web/github/status`, { headers: operatorHeaders });
  assert.equal(status.status, 200);
  assert.equal((await status.json()).diagnostics.stateSecretConfigured, true);
  await stop(explicit.child);

  const local = await boot({ ...githubApp, FACTORY_PUBLIC_URL: publicOrigin });
  const identity = await local.request('/auth/me');
  assert.equal(identity.authenticated, true);
  const foreignOrigin = await fetch(`${local.base}/web/factory/projects`, { headers: { Origin: publicOrigin } });
  assert.ok([401, 403].includes(foreignOrigin.status), 'Local operator access must stay bound to the loopback origin');
  const navigation = { 'Sec-Fetch-Site': 'cross-site', 'Sec-Fetch-Mode': 'navigate', 'Sec-Fetch-Dest': 'document' };
  const denied = await new Promise<number>((resolve, reject) => {
    const request = httpRequest(
      local.base + '/web/factory/projects',
      { headers: navigation, signal: AbortSignal.timeout(5000) },
      response => {
        response.resume();
        resolve(response.statusCode!);
      },
    );
    request.on('error', reject);
    request.end();
  });
  assert.ok([401, 403].includes(denied));
  const auth = new URL(await githubRedirect(local.base, connectPath, {}));
  const state = auth.searchParams.get('state');
  assert.ok(state);
  const query = new URLSearchParams({ code: 'valid-code', state });
  const result = await new Promise<{ status?: number; location?: string }>((resolve, reject) => {
    const callback = httpRequest(local.base + callbackPath + '?' + query, { headers: navigation }, response => {
      response.resume();
      resolve({ status: response.statusCode, location: response.headers.location });
    });
    callback.on('error', reject);
    callback.end();
  });
  assert.deepEqual(result, { status: 302, location: '/?github=connected' });
  await stop(local.child);

  const platform = await boot({
    ...managed,
    MASTRA_PLATFORM_ACCESS_TOKEN: 'lifecycle-platform-token',
    MASTRA_INTEGRATIONS_API_URL: edgeUrl,
    MASTRA_PLATFORM_GITHUB_POLLING_ENABLED: 'false',
    MASTRA_PLATFORM_GITHUB_RECONCILE_ENABLED: 'false',
    FACTORY_PUBLIC_URL: publicOrigin,
  });
  assert.equal(await githubRedirect(platform.base, connectPath, operatorHeaders), platformInstallUrl);
  assert.deepEqual(platformOrigins, ['http://localhost:4111'], 'Platform GitHub must keep its existing Factory origin');
});
