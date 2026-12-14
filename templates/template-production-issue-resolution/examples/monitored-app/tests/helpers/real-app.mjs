import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { createServer, request as httpRequest } from 'node:http';
import { cp, lstat, mkdtemp, mkdir, rm, symlink, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { gunzipSync, inflateSync, brotliDecompressSync } from 'node:zlib';

export const appRoot = fileURLToPath(new URL('../../', import.meta.url));
export const operatorToken = 'local-test-operator-token-with-at-least-32-bytes';
export const supplierToken = 'local-test-supplier-token-with-at-least-32-bytes';
export const scope = { environment: 'local-test', release: 'shopping-list@integration', service: 'shopping-list-test' };
const cleanups = new Map();

// Each proof owns its source, database, build cache and child processes. Never run
// repairs/replay in the developer checkout or read their local .env/database.
export async function isolatedApp(t) {
  const root = await mkdtemp(join(tmpdir(), 'shopping-integration-'));
  cleanups.set(root, []);
  t.after(async () => {
    for (const stop of cleanups.get(root).toReversed()) await stop();
    cleanups.delete(root);
    await rm(root, { recursive: true, force: true });
  });
  await cp(appRoot, root, {
    recursive: true,
    filter: async source =>
      !['node_modules', '.next', '.data', '.git', 'tests'].includes(basename(source)) &&
      !basename(source).startsWith('.env') &&
      !source.endsWith('.tsbuildinfo') &&
      !(await lstat(source)).isSymbolicLink(),
  });
  await symlink(join(appRoot, 'node_modules'), join(root, 'node_modules'), 'dir');
  await mkdir(join(root, '.data'));
  return root;
}

function isolatedGitEnvironment(root) {
  const home = join(root, '.git', 'fixture-home');
  const env = { ...process.env, HOME: home, XDG_CONFIG_HOME: home, GIT_CONFIG_NOSYSTEM: '1' };
  delete env.GIT_CONFIG_GLOBAL;
  delete env.GIT_CONFIG_SYSTEM;
  const local = execFileSync('git', ['rev-parse', '--local-env-vars'], {
    cwd: root,
    env,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  })
    .trim()
    .split(/\s+/);
  for (const name of local) delete env[name];
  delete env.GIT_CONFIG_PARAMETERS;
  delete env.GIT_CONFIG_COUNT;
  return env;
}

export function gitBytes(root, ...args) {
  return execFileSync('git', args, {
    cwd: root,
    env: isolatedGitEnvironment(root),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

export function git(root, ...args) {
  return gitBytes(root, ...args)
    .toString('utf8')
    .trim();
}

export function initializeRepository(root) {
  git(root, 'init', '--initial-branch=demo');
  git(root, 'config', 'user.name', 'Local proof');
  git(root, 'config', 'user.email', 'local-proof@example.invalid');
  git(root, 'config', 'commit.gpgsign', 'false');
  git(root, 'config', 'core.hooksPath', '.git/fixture-hooks');
  git(root, 'config', 'demo.monitoredApp', 'true');
  git(root, 'add', '.');
  git(root, 'commit', '-m', 'test: record demonstration baseline');
  git(root, 'tag', '--no-sign', 'demo-baseline');
  return git(root, 'rev-parse', 'HEAD');
}

export async function replaceFault(root, scenario, implementation) {
  const file = join(root, `src/scenarios/${scenario}.mjs`);
  const source = await readFile(file, 'utf8');
  const start = `  // demo-fault:${scenario}:start`;
  const end = `  // demo-fault:${scenario}:end`;
  const before = source.slice(0, source.indexOf(start) + start.length);
  const after = source.slice(source.indexOf(end));
  await writeFile(file, `${before}\n${implementation}\n${after}`);
}

export function restore(root, scenario, baseline = 'demo-baseline') {
  return JSON.parse(
    execFileSync(process.execPath, ['scripts/restore-scenario.mjs', scenario, '--baseline', baseline], {
      cwd: root,
      env: isolatedGitEnvironment(root),
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    }),
  );
}

async function listen(server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return server.address().port;
}

// Implements Sentry's envelope wire framing, including byte-length payloads.
// This is a receiver at the paid-provider edge, not an SDK or telemetry mock.
function decodeEnvelope(buffer) {
  let offset = buffer.indexOf(10) + 1;
  const items = [];
  while (offset > 0 && offset < buffer.length) {
    const end = buffer.indexOf(10, offset);
    if (end < 0) break;
    const header = JSON.parse(buffer.subarray(offset, end).toString());
    offset = end + 1;
    const length = header.length ?? (buffer.indexOf(10, offset) + 1 || buffer.length + 1) - offset - 1;
    const payload = buffer.subarray(offset, offset + length).toString();
    items.push({ type: header.type, payload: JSON.parse(payload) });
    offset += length;
    if (buffer[offset] === 10) offset += 1;
  }
  return items;
}

export async function sentryReceiver(t) {
  const items = [];
  const requests = [];
  const errors = [];
  const server = createServer(async (request, response) => {
    try {
      let body = Buffer.concat(await Array.fromAsync(request));
      const encoding = request.headers['content-encoding'];
      if (encoding === 'gzip') body = gunzipSync(body);
      if (encoding === 'deflate') body = inflateSync(body);
      if (encoding === 'br') body = brotliDecompressSync(body);
      requests.push({ path: request.url, auth: request.headers['x-sentry-auth'] });
      items.push(...decodeEnvelope(body));
      response.writeHead(200, { 'content-type': 'application/json' }).end('{}');
    } catch (error) {
      errors.push(String(error));
      response.writeHead(400).end();
    }
  });
  const port = await listen(server);
  t.after(
    () =>
      new Promise(resolve => {
        server.closeAllConnections();
        server.close(resolve);
      }),
  );
  return { items, requests, errors, dsn: `http://local_public_key@127.0.0.1:${port}/123` };
}

// A separate HTTP supplier edge records exactly which credential leaves the app.
export async function supplierReceiver(t) {
  const requests = [];
  let available = false;
  const server = createServer((request, response) => {
    requests.push({ path: request.url, authorization: request.headers.authorization });
    const authorized = request.headers.authorization === `Bearer ${supplierToken}`;
    response.writeHead(authorized ? (available ? 200 : 503) : 401, { 'content-type': 'application/json' });
    response.end(JSON.stringify(available ? { available: true } : { error: 'Supplier temporarily unavailable.' }));
  });
  const port = await listen(server);
  t.after(
    () =>
      new Promise(resolve => {
        server.closeAllConnections();
        server.close(resolve);
      }),
  );
  return {
    requests,
    url: `http://127.0.0.1:${port}/supplier-preview`,
    recover() {
      available = true;
    },
  };
}

// A one-off HTTP agent keeps local fixture traffic off the environment proxy.
function directRequest(url, { body, ...options }) {
  return new Promise((resolve, reject) => {
    const request = httpRequest(url, { ...options, agent: false }, response => {
      const chunks = [];
      response.on('data', chunk => chunks.push(chunk));
      response.on('error', reject);
      response.on('end', () => resolve({ status: response.statusCode, text: Buffer.concat(chunks).toString('utf8') }));
    });
    request.on('error', reject);
    request.end(body);
  });
}

export async function startApp(t, root, options = {}, retries = 2) {
  const reservation = createServer();
  const port = await listen(reservation);
  await new Promise(resolve => reservation.close(resolve));
  const base = `http://127.0.0.1:${port}`;
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (/^(SENTRY_|TURSO_|DEMO_|NEXT_PUBLIC_|MASTRA_|FACTORY_)/.test(key)) delete env[key];
  }
  Object.assign(env, {
    NODE_ENV: 'development',
    NEXT_TELEMETRY_DISABLED: '1',
    TURSO_DATABASE_URL: `file:${join(root, '.data/shopping.db')}`,
    DEMO_SCENARIOS_ENABLED: 'true',
    DEMO_OPERATOR_TOKEN: operatorToken,
    DEMO_SUPPLIER_TOKEN: supplierToken,
    DEMO_SUPPLIER_URL: `${base}/api/demo-supplier`,
    SENTRY_ENVIRONMENT: scope.environment,
    SENTRY_RELEASE: scope.release,
    SENTRY_SERVICE: scope.service,
    ...options,
  });
  env.NO_PROXY = env.no_proxy = [env.no_proxy, env.NO_PROXY, 'localhost,127.0.0.1,::1,[::1]'].filter(Boolean).join(',');
  const child = spawn(
    process.execPath,
    [
      join(appRoot, 'node_modules/next/dist/bin/next'),
      'dev',
      '--webpack',
      '--hostname',
      '127.0.0.1',
      '--port',
      String(port),
    ],
    { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'], detached: process.platform !== 'win32' },
  );
  let output = '';
  let startupError;
  child.on('error', error => {
    startupError = error;
  });
  const closed = new Promise(resolve => child.once('close', resolve));
  child.stdout.on('data', data => {
    output = (output + data).slice(-16000);
  });
  child.stderr.on('data', data => {
    output = (output + data).slice(-16000);
  });
  function signalGroup(signal) {
    try {
      if (process.platform !== 'win32' && child.pid) process.kill(-child.pid, signal);
      else child.kill(signal);
    } catch (error) {
      if (error.code !== 'ESRCH') throw error;
    }
  }
  let stopping;
  const stop = () =>
    (stopping ??= (async () => {
      signalGroup('SIGTERM');
      const timer = setTimeout(() => signalGroup('SIGKILL'), 5000);
      try {
        await closed;
      } finally {
        clearTimeout(timer);
      }
    })());
  t.after(stop);
  cleanups.get(root).push(stop);
  const deadline = Date.now() + 60000;
  while (Date.now() < deadline) {
    if (startupError) throw startupError;
    if (child.exitCode !== null || child.signalCode !== null) {
      await closed;
      if (retries > 0 && output.includes('EADDRINUSE')) return startApp(t, root, options, retries - 1);
      throw new Error(`Next exited ${child.exitCode ?? child.signalCode}: ${output}`);
    }
    // The child reports Ready only after its own listener has bound.
    if (!/Ready in/.test(output)) {
      await delay(100);
      continue;
    }
    try {
      const response = await directRequest(`${base}/api/items`, { signal: AbortSignal.timeout(1500) });
      if (response.status === 200) {
        // Compile the real dev fixture before measuring the bounded upstream call.
        // Production builds have no on-demand compilation inside the 500ms timeout.
        if (env.DEMO_SCENARIOS_ENABLED === 'true')
          await directRequest(`${base}/api/demo-supplier`, {
            headers: { authorization: `Bearer ${supplierToken}` },
            signal: AbortSignal.timeout(30000),
          });
        return { base, stop, pid: child.pid, logs: () => output };
      }
    } catch {}
    await delay(100);
  }
  await stop();
  throw new Error(`Next did not serve the list: ${output}`);
}

export async function request(app, path, { method = 'GET', body, authorized = false, headers = {} } = {}) {
  const { status, text } = await directRequest(`${app.base}${path}`, {
    method,
    headers: {
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      ...(authorized ? { authorization: `Bearer ${operatorToken}` } : {}),
      ...headers,
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    signal: AbortSignal.timeout(30000),
  });
  return { status, body: text ? JSON.parse(text) : null };
}

export async function observe(app, scenario) {
  const response = await request(app, `/api/scenarios/${scenario}`, {
    method: 'POST',
    authorized: true,
    body: { workload: 6 },
  });
  assert.equal(response.status, 200, JSON.stringify(response.body));
  assert.equal(response.body.workload, 6);
  assert.equal(response.body.scenario, scenario);
  assert.match(response.body.requestId, /^[a-f0-9-]{36}$/);
  return response.body;
}

export async function scopedSignals(receiver, observation, { event = true } = {}) {
  const deadline = Date.now() + 5000;
  let transaction;
  let captured;
  let signalType;
  do {
    captured = receiver.items.find(
      item => item.type === 'event' && item.payload.tags?.request_id === observation.requestId,
    )?.payload;
    transaction = receiver.items.find(
      item => item.type === 'transaction' && item.payload.tags?.request_id === observation.requestId,
    )?.payload;
    signalType = transaction ? 'transaction' : undefined;
    // Sentry 11 streams spans as version-2 envelope items instead of the legacy
    // transaction item. Normalize only after proving per-request wire attributes.
    const span = receiver.items
      .filter(item => item.type === 'span')
      .flatMap(item => item.payload.items)
      .find(span => span.attributes?.['demo.request_id']?.value === observation.requestId);
    if (span) {
      assert.equal(span.is_segment, true, 'The demo must emit an actual performance segment');
      assert.ok(span.end_timestamp >= span.start_timestamp);
      const data = Object.fromEntries(
        Object.entries(span.attributes).map(([key, attribute]) => [key, attribute.value]),
      );
      transaction = {
        event_id: span.span_id,
        transaction: span.name,
        environment: data['sentry.environment'],
        release: data['sentry.release'],
        contexts: { trace: { trace_id: span.trace_id, span_id: span.span_id, op: data['sentry.op'], data } },
      };
      signalType = 'span-v2';
    }
    if (transaction && (!event || captured)) break;
    await delay(30);
  } while (Date.now() < deadline);
  assert.deepEqual(receiver.errors, [], 'Sentry envelope must decode');
  assert.ok(
    transaction,
    `Missing scoped Sentry performance envelope for ${observation.scenario}; received ${JSON.stringify(receiver.items.flatMap(item => (item.type === 'span' ? item.payload.items.filter(span => span.name.startsWith('demo.')).map(span => ({ name: span.name, attributes: span.attributes })) : [{ type: item.type, tags: item.payload.tags }])))}`,
  );
  assert.equal(transaction.transaction, `demo.${observation.scenario}`);
  assert.equal(transaction.environment, scope.environment);
  assert.equal(transaction.release, scope.release);
  assert.equal(transaction.contexts.trace.op, 'demo.scenario');
  assert.equal(transaction.contexts.trace.trace_id, observation.traceId);
  assert.equal(transaction.contexts.trace.span_id, observation.spanId);
  const data = transaction.contexts.trace.data;
  assert.equal(data['demo.request_id'], observation.requestId);
  assert.equal(data['demo.service'], scope.service);
  assert.equal(data['demo.scenario'], observation.scenario);
  assert.equal(data['demo.workload'], 6);
  const duration = data['demo.duration_ms'];
  assert.ok(Number.isFinite(duration), 'Sentry duration must be a finite number');
  assert.ok(duration >= 0);
  assert.ok(Math.abs(duration - observation.durationMs) < 1);
  if (event) {
    assert.ok(captured, `Missing exception/message envelope for ${observation.scenario}`);
    assert.equal(captured.event_id, observation.eventId);
    assert.equal(captured.contexts.trace.trace_id, transaction.contexts.trace.trace_id);
    assert.equal(captured.contexts.trace.span_id, observation.spanId);
    assert.equal(captured.environment, scope.environment);
    assert.equal(captured.release, scope.release);
    assert.equal(captured.tags.service, scope.service);
    assert.equal(captured.tags.scenario, observation.scenario);
    assert.equal(captured.contexts.demo.workload, 6);
  }
  return { event: captured, transaction, signalType };
}
