import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHmac, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import type { ServerResponse } from 'node:http';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import type { Incident, Task } from '../../src/core/contracts/intake-storage-contracts.ts';
import type { PollState } from '../../src/core/contracts/polling-contracts.ts';
import type { Signal } from '../../src/core/contracts/signal-contracts.ts';
import { createFactoryStorage } from '../../src/core/storage.ts';
import { IntakeStorage } from '../../src/extensions/observability/storage.ts';

const require = createRequire(import.meta.url);
const entry = fileURLToPath(new URL('../../.mastra/output/index.mjs', import.meta.url));
export type Snapshot = {
  incidents: { id: string; data: Incident }[];
  tasks: { id: string; data: Task }[];
  receipts: unknown[];
  occurrences: unknown[];
  polls: { id: string; data: PollState }[];
  handoffs: { id: string; data: Record<string, any> }[];
};
export async function until<T>(
  read: () => Promise<T>,
  check: (value: T) => boolean,
  message: string,
  timeout = 20000,
): Promise<T> {
  const deadline = AbortSignal.timeout(timeout);
  let value: T | undefined;
  let rejectElapsed!: (error: Error) => void;
  const elapsed = new Promise<never>((_, reject) => {
    rejectElapsed = reject;
  });
  const abort = () => rejectElapsed(new Error(message));
  deadline.addEventListener('abort', abort, { once: true });
  try {
    while (true) {
      value = await Promise.race([elapsed, read()]);
      if (check(value)) return value;
      await setTimeout(50);
    }
  } finally {
    deadline.removeEventListener('abort', abort);
  }
}
async function port() {
  const server = createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  await new Promise<void>(resolve => server.close(() => resolve()));
  return address.port;
}
export async function fixtureModel() {
  const requests: Record<string, any>[] = [];
  const held: { body: Record<string, any>; response: ServerResponse; label: string }[] = [];
  const counts = new Map<string, number>();
  let hold = false;
  let invalid = false;
  let timeout = false;
  const modelErrors = new Map<string, number>();
  let briefFields: Record<string, unknown> = {};
  function respond(response: ServerResponse, body: Record<string, any>, disposition = 'forward') {
    const text = JSON.stringify(
      invalid
        ? { disposition: 'forward' }
        : {
            disposition,
            symptom: 'Observed checkout behavior',
            category: 'exception',
            impact: 'Unknown beyond the reported facts',
            reason:
              disposition === 'forward'
                ? 'A plausible application defect warrants repository investigation'
                : disposition === 'dismiss'
                  ? 'The reported validation rejection is expected behavior'
                  : 'The available signal does not establish an application symptom',
            supportingFacts: ['The supplied normalized provider summary supports this disposition'],
            ...briefFields,
          },
    );
    if (body.stream) {
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      response.write(
        `data: ${JSON.stringify({ id: 'fixture', object: 'chat.completion.chunk', created: 0, model: body.model, choices: [{ index: 0, delta: { role: 'assistant', content: text }, finish_reason: null }] })}\n\n`,
      );
      response.end(
        `data: ${JSON.stringify({ id: 'fixture', object: 'chat.completion.chunk', created: 0, model: body.model, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } })}\n\ndata: [DONE]\n\n`,
      );
    } else {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(
        JSON.stringify({
          id: 'fixture',
          object: 'chat.completion',
          created: 0,
          model: body.model,
          choices: [{ index: 0, message: { role: 'assistant', content: text }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
        }),
      );
    }
  }
  const server = createServer(async (request, response) => {
    if (!request.url?.endsWith('/chat/completions')) {
      response.writeHead(404);
      response.end();
      return;
    }
    let body;
    try {
      const chunks = [];
      for await (const chunk of request) chunks.push(chunk);
      body = JSON.parse(Buffer.concat(chunks).toString());
      if (!body || !Array.isArray(body.messages)) throw new Error('Invalid completion request');
    } catch {
      if (!response.destroyed && !response.writableEnded) response.writeHead(400).end();
      return;
    }
    requests.push(body);
    const modelError = modelErrors.get(body.model);
    if (modelError) {
      response.writeHead(modelError, { 'content-type': 'application/json' });
      response.end(
        JSON.stringify({
          error: { message: 'Model unavailable', code: modelError === 404 ? 'model_not_found' : 'server_error' },
        }),
      );
      return;
    }
    const text = JSON.stringify(body.messages);
    const label = /expected-validation/.test(text)
      ? 'dismiss'
      : /ambiguous-signal/.test(text)
        ? 'await_evidence'
        : 'forward';
    counts.set(label, (counts.get(label) || 0) + 1);
    if (hold || timeout) {
      held.push({ body, response, label });
      return;
    }
    respond(response, body, label);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  return {
    endpoint: `http://127.0.0.1:${address.port}/v1`,
    requests,
    counts,
    setInvalid(value: boolean) {
      invalid = value;
    },
    setTimeout(value: boolean) {
      timeout = value;
    },
    setModelError(model: string, status?: number) {
      if (status) modelErrors.set(model, status);
      else modelErrors.delete(model);
    },
    setHold(value: boolean) {
      hold = value;
    },
    setBriefFields(value: Record<string, unknown>) {
      briefFields = value;
    },
    heldRequests() {
      return held.filter(item => !item.response.destroyed && !item.response.writableEnded).length;
    },
    release() {
      for (const item of held.splice(0)) if (!item.response.destroyed) respond(item.response, item.body, item.label);
    },
    async close() {
      server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
    },
  };
}
export function signal(id: string, overrides: Partial<Signal> = {}): Signal {
  return {
    incidentId: id,
    occurrenceId: `${id}-1`,
    countMode: 'event',
    count: 1,
    kind: 'exception',
    status: 'open',
    severity: 'error',
    summary: `Checkout defect ${id}`,
    project: 'checkout',
    service: 'checkout',
    environment: 'production',
    observedAt: new Date().toISOString(),
    origin: 'application',
    references: [{ kind: 'issue', id }],
    ...overrides,
  };
}
export async function runtime(
  backend: 'libsql' | 'postgres',
  endpoint: string,
  polling?: { proxy: string; ca: string; timeoutMs?: number; leaseMs?: number },
) {
  const root = await mkdtemp(join(tmpdir(), `intake-${backend}-`));
  try {
    return await startRuntime(root, backend, endpoint, polling);
  } catch (error) {
    await rm(root, { recursive: true, force: true });
    throw error;
  }
}

async function startRuntime(
  root: string,
  backend: 'libsql' | 'postgres',
  endpoint: string,
  polling?: { proxy: string; ca: string; timeoutMs?: number; leaseMs?: number },
) {
  const namespace = randomBytes(6).toString('hex');
  const ids = polling
    ? ['sentry', 'sentry-slow', 'sentry-peer', 'sentry-isolated']
    : [
        'replay',
        'generic',
        'pages',
        'invalid',
        'eligible',
        'routes',
        'retry',
        'budget',
        'cooldown',
        'samples',
        'other-scope',
        'sentry',
        'mapping',
        'origin',
        'config-map',
        'scope-change',
        'sensitive',
        'counts',
      ];
  const keys = Object.fromEntries(
    ids.map(id => [
      id,
      id.startsWith('sentry') ? randomBytes(32).toString('hex') : `whsec_${randomBytes(32).toString('base64')}`,
    ]),
  );
  const application = {
    project: 'checkout',
    service: 'checkout',
    orgId: 'local',
    userId: 'local',
    factoryProjectId: 'trusted-project',
    repository: 'https://github.com/example/checkout',
    branch: 'main',
    language: 'TypeScript',
    applicationType: 'web',
    remediation: 'report-only',
  };
  const config = {
    connections: ids.map(id => ({
      configurationRevision: 1,
      id: `${namespace}-${id}`,
      orgId: 'local',
      provider: id.startsWith('sentry') ? 'sentry' : 'generic',
      ...(polling
        ? {
            mode: id === 'sentry' ? 'both' : 'poll',
            polling: {
              origin: 'https://de.sentry.io',
              organization: id === 'sentry-peer' ? 'sentry' : id,
              quotaIdentity: id === 'sentry-isolated' ? 'isolated-caller' : 'shared-caller',
              tokenEnv:
                id === 'sentry-peer'
                  ? 'SENTRY_TEST_TOKEN'
                  : id === 'sentry-isolated'
                    ? 'ISOLATED_TEST_TOKEN'
                    : 'SENTRY_TEST_TOKEN',
              interval: id === 'sentry-slow' ? 'hour' : 0.5,
              lookbackMs: 3600000,
              overlapMs: 1000,
              pageSize: 2,
              timeoutMs: polling.timeoutMs ?? 900,
              leaseMs: polling.leaseMs ?? 1600,
            },
          }
        : {}),
      installation: 'installation',
      projects: polling && id === 'sentry-peer' ? ['peer'] : ['checkout', 'unmapped'],
      secretEnv: `SIGNING_${id.replaceAll('-', '_').toUpperCase()}`,
      applications:
        id === 'mapping'
          ? [application, { ...application, service: 'inventory', repository: 'https://github.com/example/inventory' }]
          : polling && id === 'sentry-peer'
            ? [{ ...application, project: 'peer', service: 'peer' }]
            : [application],
      policy: {
        cooldownMs: id === 'cooldown' ? 60000 : 0,
        budget: id === 'budget' ? 1 : 100,
        ...(id === 'eligible' ? { minimumCount: 2 } : {}),
        ...(id === 'samples' ? { minimumSamples: 100, minimumRegressionRatio: 2 } : {}),
      },
    })),
    pretriage: {
      endpoint,
      timeoutMs: 800,
      leaseMs: 1500,
      retryMs: 1500,
      maxAttempts: 2,
      intervalMs: 100,
    },
  };
  const path = join(root, 'connections.json');
  await writeFile(path, JSON.stringify(config));
  const configured =
    backend === 'postgres'
      ? {
          DATABASE_PROVIDER: 'postgres',
          DATABASE_URL: process.env.OBSERVABILITY_TEST_POSTGRES_URL,
        }
      : { DATABASE_PROVIDER: 'local', MASTRA_STORAGE_URL: `file:${join(root, 'mastra.db')}` };
  if (backend === 'postgres')
    assert.ok(
      configured.DATABASE_URL,
      'OBSERVABILITY_TEST_POSTGRES_URL must attach an isolated local PostgreSQL test database',
    );
  const schema = `intake_${namespace}`;
  const databaseUrl = configured.DATABASE_URL;
  const { Pool } = backend === 'postgres' ? require('pg') : {};
  async function schemaQuery(sql: string) {
    if (!databaseUrl) return;
    const pool = new Pool({ connectionString: databaseUrl });
    try {
      await pool.query(sql);
    } finally {
      await pool.end();
    }
  }
  if (databaseUrl) {
    const scoped = new URL(databaseUrl);
    scoped.searchParams.set(
      'options',
      `${scoped.searchParams.getAll('options').at(-1) ?? ''} -c search_path=${schema}`.trim(),
    );
    configured.DATABASE_URL = scoped.href;
  }
  const env = {
    PATH: process.env.PATH,
    HOME: root,
    TMPDIR: tmpdir(),
    LANG: 'en_US.UTF-8',
    NODE_ENV: 'development',
    HOST: '127.0.0.1',
    MASTRA_PROJECT_ROOT: root,
    MASTRA_APP_DATA_DIR: join(root, 'app-data'),
    MASTRA_TELEMETRY_DISABLED: '1',
    FACTORY_CREDENTIAL_ENCRYPTION_KEY: randomBytes(32).toString('base64'),
    OPENAI_API_KEY: 'fixture-only',
    OBSERVABILITY_CONFIG_PATH: path,
    ...(polling
      ? {
          NODE_USE_ENV_PROXY: '1',
          HTTPS_PROXY: polling.proxy,
          HTTP_PROXY: polling.proxy,
          NO_PROXY: '127.0.0.1,localhost',
          NODE_EXTRA_CA_CERTS: polling.ca,
          SENTRY_TEST_TOKEN: 'fixture-read-token',
          ISOLATED_TEST_TOKEN: 'isolated-read-token',
        }
      : {}),
    ...configured,
    ...Object.fromEntries(ids.map(id => [`SIGNING_${id.replaceAll('-', '_').toUpperCase()}`, keys[id]])),
  };
  let output = '';
  function processRuntime() {
    let base: string;
    let active: { child: ReturnType<typeof spawn>; closed: Promise<void> } | undefined;
    async function stop(signal: NodeJS.Signals = 'SIGTERM') {
      if (!active) return;
      const { child, closed } = active;
      if (child.exitCode !== null || child.signalCode !== null) {
        await closed;
        return;
      }
      child.kill(signal);
      const timer = globalThis.setTimeout(() => child.kill('SIGKILL'), 5000);
      timer.unref();
      await closed;
      clearTimeout(timer);
    }
    async function start(retries = 2): Promise<void> {
      if (active) throw new Error('Runtime already started');
      // The built server rejects PORT=0. Retry a lost reservation for either process.
      const listenPort = await port();
      base = `http://127.0.0.1:${listenPort}`;
      let startupOutput = '';
      const child = spawn(process.execPath, [entry], {
        cwd: root,
        env: { ...env, PORT: String(listenPort) },
        stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
      });
      const closed = new Promise<void>(resolve =>
        child.once('close', () => {
          active = undefined;
          resolve();
        }),
      );
      active = { child, closed };
      let ready = false;
      let spawnError: Error | undefined;
      child.on('error', error => {
        spawnError = error;
      });
      child.on('message', (message: { type?: string; port?: number }) => {
        if (message.type === 'server-ready' && message.port === listenPort) ready = true;
      });
      function log(chunk: Buffer) {
        output += chunk;
        if (!ready) startupOutput += chunk;
      }
      child.stdout!.on('data', log);
      child.stderr!.on('data', log);
      for (let attempt = 0; attempt < 300; attempt++) {
        if (spawnError) throw spawnError;
        if (child.exitCode !== null || child.signalCode !== null) {
          await closed;
          if (startupOutput.includes('EADDRINUSE') && retries > 0) return start(retries - 1);
          throw new Error(`Runtime failed: ${output}`);
        }
        if (ready) {
          try {
            const health = await fetch(`${base}/health`, { signal: AbortSignal.timeout(500) });
            await health.body?.cancel();
            if (health.ok) return;
          } catch {}
        }
        await setTimeout(100);
      }
      await stop();
      throw new Error(`Runtime did not listen: ${output}`);
    }
    return {
      start,
      stop,
      get base() {
        return base;
      },
    };
  }
  const primary = processRuntime();
  const replicas: ReturnType<typeof processRuntime>[] = [];
  async function operator(path: string, method = 'GET', target = primary.base) {
    path = path.replace(/(\/observability\/connections\/)([^/]+)/, (_, prefix, id) => `${prefix}${namespace}-${id}`);
    const response = await fetch(`${target}${path}`, { method, headers: { Origin: target } });
    const text = await response.text();
    assert.ok(response.ok, `${method} ${path}: ${response.status} ${text}`);
    return JSON.parse(text);
  }
  async function send(
    id: string,
    payload: unknown,
    delivery = randomBytes(12).toString('hex'),
    headers: Record<string, string> = {},
    target = primary.base,
  ) {
    const body = Buffer.from(typeof payload === 'string' ? payload : JSON.stringify(payload));
    const timestamp = String(Math.floor(Date.now() / 1000));
    const signing: Record<string, string> = id.startsWith('sentry')
      ? {
          'sentry-hook-signature': createHmac('sha256', keys[id]).update(body).digest('hex'),
          'sentry-hook-request-id': delivery,
          'sentry-hook-resource': 'issue',
        }
      : {
          'webhook-id': delivery,
          'webhook-timestamp': timestamp,
          'webhook-signature': `v1,${createHmac('sha256', Buffer.from(keys[id].slice(6), 'base64'))
            .update(`${delivery}.${timestamp}.`)
            .update(body)
            .digest('base64')}`,
        };
    return fetch(`${target}/webhooks/observability/${namespace}-${id}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...signing, ...headers },
      body,
    });
  }
  async function faultPersistence(operation: () => Promise<void>) {
    // Real database DDL makes receipt persistence unavailable; no product boundary is mocked.
    if (backend === 'libsql') {
      const { createClient } = require('@libsql/client');
      const client = createClient({ url: configured.MASTRA_STORAGE_URL });
      try {
        // Let this diagnostic DDL client wait for real worker transactions.
        await client.execute('PRAGMA busy_timeout = 5000');
        await client.execute('ALTER TABLE observability_receipts RENAME TO observability_receipts_outage');
        try {
          await operation();
        } finally {
          await client.execute('ALTER TABLE observability_receipts_outage RENAME TO observability_receipts');
        }
      } finally {
        client.close();
      }
    } else {
      const { Pool } = require('pg');
      const pool = new Pool({ connectionString: configured.DATABASE_URL });
      try {
        await pool.query('ALTER TABLE observability_receipts RENAME TO observability_receipts_outage');
        try {
          await operation();
        } finally {
          await pool.query('ALTER TABLE observability_receipts_outage RENAME TO observability_receipts');
        }
      } finally {
        await pool.end();
      }
    }
  }
  await schemaQuery(`CREATE SCHEMA "${schema}"`);
  try {
    await primary.start();
  } catch (error) {
    await primary.stop();
    await schemaQuery(`DROP SCHEMA "${schema}" CASCADE`);
    throw error;
  }
  return {
    get base() {
      return primary.base;
    },
    receiver: (id: string) => `${primary.base}/webhooks/observability/${namespace}-${id}`,
    send,
    operator,
    stop: primary.stop,
    start: primary.start,
    async configure(id: string, changes: Record<string, unknown>) {
      const connection = config.connections.find(connection => connection.id === namespace + '-' + id)!;
      connection.configurationRevision++;
      Object.assign(connection, changes);
      await writeFile(path, JSON.stringify(config));
    },
    async configurePretriage(changes: Partial<typeof config.pretriage>) {
      Object.assign(config.pretriage, changes);
      await writeFile(path, JSON.stringify(config));
    },
    async startReplica() {
      const replica = processRuntime();
      replicas.push(replica);
      await replica.start();
      return {
        stop: replica.stop,
        operator: (path: string, method = 'GET') => operator(path, method, replica.base),
        send: (id: string, payload: unknown, delivery?: string, headers?: Record<string, string>) =>
          send(id, payload, delivery, headers, replica.base),
      };
    },
    async inspectPoll(id: string) {
      const storage = createFactoryStorage(
        backend === 'postgres'
          ? { provider: 'postgres', connectionString: configured.DATABASE_URL! }
          : { provider: 'local', url: configured.MASTRA_STORAGE_URL! },
      );
      try {
        await new IntakeStorage(storage).init([]);
        return (await storage.ops.findOne<{ data: PollState }>('observability_polls', { id: `${namespace}-${id}` }))!
          .data;
      } finally {
        await storage.close();
      }
    },
    faultPersistence,
    crash: () => primary.stop('SIGKILL'),
    output: () => output,
    // Preserve the existing aggregate test contract while exercising the normal
    // bounded HTTP collection API. No test helper requests the legacy export.
    async snapshot(id: string): Promise<Snapshot> {
      const summary = (await operator(`/observability/connections/${id}`)) as { collections: string[] };
      const result: Record<string, unknown[]> = {};
      for (const collection of summary.collections) {
        result[collection] = [];
        let cursor: string | null = null;
        do {
          const page = (await operator(
            `/observability/connections/${id}/collections/${collection}?limit=100${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`,
          )) as { rows: unknown[]; nextCursor: string | null };
          result[collection].push(...page.rows);
          cursor = page.nextCursor;
        } while (cursor);
      }
      return { ...summary, ...result } as unknown as Snapshot;
    },
    async close() {
      try {
        await Promise.all([primary.stop(), ...replicas.map(replica => replica.stop())]);
        await schemaQuery(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
        for (const secret of Object.values(keys))
          assert.ok(!output.includes(secret), 'Signing credentials must never enter runtime logs');
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    },
  };
}
