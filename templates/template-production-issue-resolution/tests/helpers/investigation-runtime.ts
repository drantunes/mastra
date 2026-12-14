import './investigation-environment.ts';
import { MessageList } from '@mastra/core/agent';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHmac, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer as httpServer, request as httpRequest } from 'node:http';
import type { ServerResponse } from 'node:http';
import { createServer as httpsServer } from 'node:https';
import { createRequire } from 'node:module';
import { connect as tlsConnect } from 'node:tls';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Mastra } from '@mastra/core';
import { RequestContext } from '@mastra/core/request-context';
import { LocalSandbox } from '@mastra/core/workspace';
import { MastraFactory } from '@mastra/factory';
import { Hono } from 'hono';
import type {
  Card,
  FactoryBoardEngineContext,
  FactoryIntegration,
  FactoryTransitionRequest,
  FactoryTransitionResult,
} from '@mastra/factory';
import { CustomProvidersStorage } from '@mastra/factory/storage/domains/custom-providers/base';
import { createFactoryOutcomeTools } from '@mastra/factory/rules/tools';
import { findSessionRunBinding } from '@mastra/factory/rules/binding-context';
import { createSourceControlTools } from '@mastra/factory/session/source-control-tools';
import { AuditDomain } from '@mastra/factory/storage/domains/audit/domain';
import type { AuditStorage } from '@mastra/factory/storage/domains/audit/base';
import { factoryProjectSettingsUserId } from '@mastra/factory/storage/domains/projects/base';
import { createFactoryStorage } from '../../src/core/storage.ts';
import { loadObservabilityConfiguration } from '../../src/core/observability.ts';
import type { Connection } from '../../src/core/observability.ts';
import { observabilityBoard, registerObservabilityBoard } from '../../src/configs/observability-board.ts';
import { ObservabilityIntegration } from '../../src/extensions/observability/integration.ts';
import { HandoffWorker } from '../../src/extensions/observability/handoff.ts';
import { PollingWorker } from '../../src/extensions/observability/polling.ts';
import type { ProviderAdapter, Signal } from '../../src/extensions/observability/contracts.ts';
import { providerRegistry } from '../../src/extensions/observability/providers/index.ts';
import { observabilityInvestigation } from '../../src/extensions/observability/skill.ts';
import { githubRequest } from '../../src/extensions/observability/repository.ts';
import { signal } from './intake-runtime.ts';
import { json } from './sentry-server.ts';

const require = createRequire(import.meta.url);
// This is the already-installed HTTP transport, not a substitute for fetch.
const { Agent, getGlobalDispatcher, setGlobalDispatcher } = require('undici');
type Dispatch = { matches: (origin: URL) => boolean; dispatch: (options: any, handler: any) => boolean };
const wireDispatchers: Dispatch[] = [];
let baseDispatcher: ReturnType<typeof getGlobalDispatcher>;

export type WireRequest = { url: URL; method: string; body: any; authorization: string; response: ServerResponse };
const fixtureCommit = 'a'.repeat(40);
const fixtureTree = 'b'.repeat(40);
export const fixtureBlob = 'c'.repeat(40);
const repositoryEndpoint = '/repos/example/checkout';
export function isRepositoryObject(path: string) {
  return path.startsWith(repositoryEndpoint + '/git/');
}
export function repositoryResponse(request: WireRequest, commit = fixtureCommit) {
  assert.equal(request.authorization, 'Bearer fixture-installation-token');
  switch (request.url.pathname) {
    case repositoryEndpoint + '/git/ref/heads/main':
      return json(request.response, { ref: 'refs/heads/main', object: { type: 'commit', sha: commit } });
    case repositoryEndpoint + '/git/commits/' + commit:
      return json(request.response, { sha: commit, tree: { sha: fixtureTree } });
    case repositoryEndpoint + '/git/trees/' + fixtureTree:
      return json(request.response, {
        sha: fixtureTree,
        truncated: false,
        tree: [
          { path: 'checkout.cjs', type: 'blob', mode: '100644', sha: fixtureBlob },
          { path: 'secrets', type: 'blob', mode: '100644', sha: fixtureBlob },
          { path: 'linked.cjs', type: 'blob', mode: '120000', sha: fixtureBlob },
        ],
      });
    case repositoryEndpoint + '/git/blobs/' + fixtureBlob: {
      const content = Buffer.from('module.exports = quantity => quantity > 1;');
      return json(request.response, {
        sha: fixtureBlob,
        encoding: 'base64',
        size: content.length,
        content: content.toString('base64'),
      });
    }
    default:
      assert.fail(`Unexpected repository endpoint: ${request.url.pathname}`);
  }
}

export function investigationModel(request: WireRequest) {
  const body = request.body;
  const messages = body.messages;
  const results = messages.filter((message: any) => message.role === 'tool');
  const previous = results.at(-1);
  let name = 'skill';
  let args: any = { name: 'factory-triage' };
  if (results.length === 1) args = { name: 'observability-investigation' };
  else if (results.length === 2) {
    name = 'observability_evidence';
    args = { kind: 'summary' };
  } else if (results.length === 3) {
    name = 'observability_record_investigation';
    const evidence = JSON.parse(previous.content);
    const text = JSON.stringify(messages);
    args = {
      classification: text.includes('expected-validation')
        ? 'expected_behavior'
        : /insufficient-evidence|misleading-log/.test(text)
          ? 'insufficient_evidence'
          : 'external_dependency',
      findings: 'Provider observations establish the reported symptom and do not establish an application defect.',
      uncertainty: 'Provider facts alone cannot establish repository cause.',
      citations: [evidence.citation],
    };
  } else if (results.length === 4) {
    name = 'factory_report_outcome';
    args = { outcome: 'closed', reason: 'Reported provider observations; no repository change' };
  } else if (results.length > 4) name = '';
  const message = name
    ? {
        role: 'assistant',
        content: null,
        tool_calls: [
          { id: `call-${results.length}`, type: 'function', function: { name, arguments: JSON.stringify(args) } },
        ],
      }
    : { role: 'assistant', content: 'Reported with uncertainty; no change.' };
  if (body.stream) {
    request.response.writeHead(200, { 'content-type': 'text/event-stream' });
    request.response.end(
      `data: ${JSON.stringify({ id: randomUUID(), object: 'chat.completion.chunk', created: 0, model: body.model, choices: [{ index: 0, delta: name ? { role: 'assistant', tool_calls: [{ index: 0, ...message.tool_calls![0] }] } : message, finish_reason: null }] })}\n\ndata: ${JSON.stringify({ id: randomUUID(), object: 'chat.completion.chunk', created: 0, model: body.model, choices: [{ index: 0, delta: {}, finish_reason: name ? 'tool_calls' : 'stop' }] })}\n\ndata: [DONE]\n\n`,
    );
  } else
    json(request.response, {
      id: randomUUID(),
      object: 'chat.completion',
      created: 0,
      model: body.model,
      choices: [{ index: 0, message, finish_reason: name ? 'tool_calls' : 'stop' }],
      usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
    });
}
export async function investigationWire(options: { modelOnly?: boolean; pretriageEndpoint?: string } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'investigation-wire-'));
  const ca = join(root, 'cert.pem');
  const key = join(root, 'key.pem');
  const listeners: ReturnType<typeof httpServer>[] = [];
  async function cleanup() {
    await Promise.all(
      listeners.map(
        server =>
          new Promise<void>(resolve => {
            server.close(() => resolve());
            server.closeAllConnections();
          }),
      ),
    );
    await rm(root, { recursive: true, force: true });
  }
  try {
    execFileSync(
      'openssl',
      [
        'req',
        '-x509',
        '-newkey',
        'rsa:2048',
        '-nodes',
        '-keyout',
        key,
        '-out',
        ca,
        '-days',
        '1',
        '-subj',
        '/CN=de.sentry.io',
        '-addext',
        'subjectAltName=DNS:de.sentry.io,DNS:api.github.com',
      ],
      { stdio: 'ignore' },
    );
    const requests: WireRequest[] = [];
    let handler = (request: WireRequest) => json(request.response, []);
    const receive: import('node:http').RequestListener = async (req, response) => {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const text = Buffer.concat(chunks).toString();
      const request = {
        url: new URL(req.url!, `https://${req.headers.host}`),
        method: req.method!,
        body: text ? JSON.parse(text) : undefined,
        authorization: req.headers.authorization || '',
        response,
      };
      requests.push(request);
      handler(request);
    };
    const server = httpsServer({ key: await readFile(key), cert: await readFile(ca) }, receive);
    const model = httpServer(receive);
    listeners.push(model, server);
    model.listen(0, '127.0.0.1');
    await once(model, 'listening');
    const modelAddress = model.address();
    assert.ok(modelAddress && typeof modelAddress === 'object');
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    assert.ok(address && typeof address === 'object');
    const certificate = await readFile(ca);
    // The connector cannot use an origin's host/port: its only TCP destination
    // is this fixture's literal loopback address and allocated port.
    const agent = new Agent({
      connect(_options: unknown, callback: (error: Error | null, socket?: any) => void) {
        const socket = tlsConnect({
          host: '127.0.0.1',
          port: address.port,
          servername: 'de.sentry.io',
          ca: certificate,
        });
        socket.once('secureConnect', () => callback(null, socket));
        socket.once('error', (error: Error) => callback(error));
      },
    });
    // Deny unknown destinations before the transport can open a socket. The
    // scripted Factory model has a literal loopback URL, never a public origin.
    const modelOnly = options.modelOnly === true;
    const pretriageOrigin = options.pretriageEndpoint && new URL(options.pretriageEndpoint).origin;
    const modelOrigin = `http://127.0.0.1:${modelAddress.port}`;
    const local = (origin: URL) =>
      origin.origin === modelOrigin || (origin.hostname === '127.0.0.1' && origin.origin === pretriageOrigin);
    const dispatch: Dispatch = {
      matches: origin =>
        local(origin) ||
        (!modelOnly &&
          ['https://de.sentry.io', 'https://api.github.com', 'https://monitor.example.test'].includes(origin.origin)),
      dispatch: (options, handler) =>
        (local(new URL(String(options.origin))) ? baseDispatcher : agent).dispatch(options, handler),
    };
    if (!wireDispatchers.length) {
      baseDispatcher = getGlobalDispatcher();
      setGlobalDispatcher({
        dispatch(options: any, handler: any) {
          const origin = new URL(String(options.origin));
          const route = wireDispatchers.findLast(route => route.matches(origin));
          if (route) return route.dispatch(options, handler);
          handler.onError(new Error(`Network destination outside local fixtures: ${options.origin}`));
          return false;
        },
        close: () => Promise.resolve(),
        destroy: () => Promise.resolve(),
      });
    }
    wireDispatchers.push(dispatch);
    return {
      modelEndpoint: `http://127.0.0.1:${modelAddress.port}/v1`,
      requests,
      handle(fn: typeof handler) {
        handler = fn;
      },
      async close() {
        const index = wireDispatchers.indexOf(dispatch);
        if (index < 0) return;
        wireDispatchers.splice(index, 1);
        if (!wireDispatchers.length) setGlobalDispatcher(baseDispatcher);
        try {
          await agent.destroy();
        } finally {
          await cleanup();
        }
      },
    };
  } catch (error) {
    await cleanup();
    throw error;
  }
}

export async function investigationRuntime(
  options: {
    backend?: 'libsql' | 'postgres';
    monitor?: ProviderAdapter;
    repository?: string;
    hybridSentry?: boolean;
    sentryEnvironments?: string[];
    customBoard?: boolean;
    sentryRemediation?: 'report-only' | 'direct';
    reconciliation?: boolean;
    alternateRoute?: boolean;
    beforeRepositoryAccess?: () => Promise<void>;
    transition?: (
      request: FactoryTransitionRequest,
      native: () => Promise<FactoryTransitionResult>,
    ) => Promise<FactoryTransitionResult>;
  } = {},
) {
  const root = await mkdtemp(join(tmpdir(), 'investigation-factory-'));
  const cleanup: (() => Promise<void>)[] = [];
  try {
    return await startInvestigationRuntime(root, options, cleanup);
  } catch (error) {
    for (const close of cleanup.reverse()) await close().catch(() => {});
    await rm(root, { recursive: true, force: true });
    throw error;
  }
}

async function startInvestigationRuntime(
  root: string,
  options: NonNullable<Parameters<typeof investigationRuntime>[0]>,
  startupCleanup: (() => Promise<void>)[],
) {
  const storageConfig =
    options.backend === 'postgres'
      ? { provider: 'postgres' as const, connectionString: process.env.GOVERNANCE_TEST_POSTGRES_URL! }
      : { provider: 'local' as const, url: `file:${join(root, 'factory.db')}` };
  const storage = createFactoryStorage(storageConfig);
  startupCleanup.push(() => storage.close());
  const env = {
    OPENAI_API_KEY: 'fixture-only',
    SIGNING_0: `whsec_${Buffer.alloc(32, 1).toString('base64')}`,
    SIGNING_1: `whsec_${Buffer.alloc(32, 2).toString('base64')}`,
    SIGNING_2: `whsec_${Buffer.alloc(32, 3).toString('base64')}`,
    SENTRY_SIGNING: 'fixture-sentry-signing-secret',
    SENTRY_READ: 'fixture-scoped-token',
    SENTRY_WRITE: 'fixture-write-token',
  };
  const github: FactoryIntegration = {
    id: 'github',
    routes: () => [],
    diagnostics: () => ({}),
    versionControl: {
      initialize() {},
      // The external installation issuer is the only substituted capability. Native
      // project/installation/repository/session storage and tools remain real.
      getRepositoryAccess: async () => {
        await options.beforeRepositoryAccess?.();
        return {
          cloneUrl: 'https://github.com/example/checkout.git',
          authorization: { scheme: 'bearer', token: 'fixture-installation-token' },
        };
      },
      getRepositoryTarget: async () => ({
        connection: { type: 'app-installation', installationId: 1 },
        sourceId: 'checkout',
      }),
      createPullRequest: async (input: any) =>
        githubRequest('fixture-installation-token', '/repos/example/checkout/pulls', 'POST', input),
    } as unknown as FactoryIntegration['versionControl'],
  };
  const config = await loadObservabilityConfiguration(env, { connections: [] });
  const adapters = [...providerRegistry().values(), ...(options.monitor ? [options.monitor] : [])];
  let integration = new ObservabilityIntegration(config, storage, env, adapters, github);
  let boardContext: FactoryBoardEngineContext;
  let reopenedStorage: typeof storage | undefined;
  const concurrentStores: (typeof storage)[] = [];
  await integration.prepare();
  const factory = new MastraFactory({
    storage,
    auth: null,
    mcp: false,
    tools: {},
    integrations: [github, integration],
    sandbox: () => new LocalSandbox({ workingDirectory: root, env: { PATH: process.env.PATH } }),
    skills: [observabilityInvestigation],
    boardEngine: context => {
      const intercept = options.transition;
      boardContext = intercept
        ? {
            ...context,
            transitionService: {
              transition: (request, runState) =>
                intercept(request, () => context.transitionService.transition(request, runState)),
            },
          }
        : context;
      return integration.boardEngine(boardContext);
    },
    idleSessionUnload: false,
  });
  startupCleanup.push(() => factory.shutdown());
  const prepared = await factory.prepare();
  const mastra = new Mastra(prepared);
  await mastra.getStorage()?.init();
  const ctx = integration.governance.context!;
  assert.ok(ctx.runtime);
  const project = await ctx.storage.projects.create({
    orgId: 'local',
    userId: 'local',
    input: { name: `Checkout ${randomUUID()}` },
  });
  const base = {
    project: 'checkout',
    service: 'checkout',
    orgId: 'local',
    userId: 'local',
    factoryProjectId: project.id,
    repository: options.repository || 'example/checkout',
    branch: 'main',
    path: '.',
    language: 'TypeScript',
    applicationType: 'web',
    verificationCommands: [{ command: 'node', args: ['--test', 'regression.test.cjs'] }],
    ...(options.customBoard ? { board: 'operator-observability' } : {}),
  };
  const configured = await loadObservabilityConfiguration(env, {
    connections: [
      ...(['report-only', 'issue-driven', 'direct'] as const).map((remediation, index) => ({
        id: `${project.id}-${remediation}`,
        orgId: 'local',
        provider: 'generic',
        installation: 'installation',
        projects: ['checkout'],
        secretEnv: `SIGNING_${index}`,
        applications: [
          {
            ...base,
            remediation,
            issueCreationAuthorized: remediation === 'issue-driven',
          },
          ...(options.alternateRoute && remediation === 'direct'
            ? [{ ...base, service: 'billing', repository: 'example/billing', remediation }]
            : []),
        ],
        policy: { cooldownMs: 0, budget: 100 },
      })),
      {
        id: `${project.id}-sentry`,
        orgId: 'local',
        provider: options.monitor?.id ?? 'sentry',
        mode: options.hybridSentry ? 'both' : 'webhook',
        installation: 'installation',
        projects: ['checkout'],
        secretEnv: 'SENTRY_SIGNING',
        applications: [{ ...base, remediation: options.sentryRemediation ?? 'report-only' }],
        policy: { cooldownMs: 0, budget: 100, environments: options.sentryEnvironments },
        polling: {
          origin: options.monitor?.pollingOrigins?.[0] ?? 'https://de.sentry.io',
          organization: 'checkout',
          tokenEnv: 'SENTRY_READ',
        },
        ...(options.reconciliation
          ? {
              reconciliation: {
                origin: 'https://de.sentry.io' as const,
                organization: 'checkout',
                writeTokenEnv: 'SENTRY_WRITE',
                resolve: true,
                archive: true,
                archivePolicy: { kind: 'forever' as const },
              },
            }
          : {}),
      },
    ],
  });
  // Configuration is fixed before receiving any incident; all connections use
  // distinct fixture signing keys as required by the public loader.
  config.connections.push(...configured.connections);
  await integration.prepare();
  await registerObservabilityBoard(factory, undefined, config, ctx.runtime, ctx.storage.projects);
  if (options.customBoard)
    await factory.upsertBoard(
      {
        ...observabilityBoard,
        key: 'operator-observability',
        name: 'Operator observability',
        description: 'Operator-owned incident board.',
        phases: observabilityBoard.phases
          .filter(phase => phase.key !== 'approval-superseded')
          .map(phase =>
            phase.key === 'building'
              ? { ...phase, nextPhases: phase.nextPhases?.filter(next => next !== 'approval-superseded') }
              : phase,
          ),
      },
      { projects: [{ orgId: 'local', factoryProjectId: project.id }] },
    );
  const source = ctx.storage.sourceControls.find(value => value.integrationId === 'github')!;
  const installation = await source.installations.upsert({
    orgId: 'local',
    connectedByUserId: 'local',
    externalId: randomUUID(),
  });
  const repository = await source.repositories.upsert({
    orgId: 'local',
    input: {
      installationId: installation.id,
      externalId: randomUUID(),
      slug: 'example/checkout',
      defaultBranch: 'main',
    },
  });
  const connection = await source.connections.create({
    orgId: 'local',
    factoryProjectId: project.id,
    installationId: installation.id,
    createdByUserId: 'local',
  });
  const link = await source.projectRepositories.link({
    orgId: 'local',
    connectionId: connection.id,
    repositoryId: repository.id,
    branch: 'main',
  });
  const worker = () =>
    new HandoffWorker(integration.store, config, ctx.runtime, () => integration.governance.engine, ctx.factoryStorage);
  async function forward(connection: (typeof config.connections)[number]) {
    const claim = await integration.store.claim(connection, 60000, 3);
    assert.ok(claim, 'The current eligible incident must be claimed');
    await integration.store.finish(connection, claim.task, {
      disposition: 'forward',
      symptom: 'Checkout rejects a valid item',
      category: 'exception',
      impact: 'The reported checkout is affected',
      reason: 'Requires investigation',
      supportingFacts: ['Scoped provider summary'],
    });
    return { connection, incidentId: claim.incident.id };
  }
  let receiver: ReturnType<typeof httpServer> | undefined;
  const receiverHandlers = new Set<Promise<void>>();
  async function closeReceiver() {
    if (!receiver) return;
    const server = receiver;
    receiver = undefined;
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    await Promise.all(receiverHandlers);
  }
  async function webhookReceiver(
    connection: Connection,
    sign: (body: Buffer, delivery: string, resource: string) => Record<string, string>,
  ) {
    await closeReceiver();
    const app = new Hono();
    const route = integration
      .routes(ctx)
      .find(route => route.method === 'POST' && route.path === '/webhooks/observability/:connectionId')!;
    app.post(route.path, (route as any).handler);
    async function respond(req: import('node:http').IncomingMessage, res: ServerResponse) {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const response = await app.fetch(
        new Request(`http://127.0.0.1${req.url}`, {
          method: req.method,
          headers: req.headers as Record<string, string>,
          body: Buffer.concat(chunks),
        }),
      );
      res.writeHead(response.status, Object.fromEntries(response.headers));
      res.end(Buffer.from(await response.arrayBuffer()));
    }
    receiver = httpServer((req, res) => {
      const handler = respond(req, res)
        .catch(() => res.destroy())
        .then(() => {});
      receiverHandlers.add(handler);
      void handler.finally(() => receiverHandlers.delete(handler));
    });
    receiver.listen(0, '127.0.0.1');
    await once(receiver, 'listening');
    const address = receiver.address();
    assert.ok(address && typeof address === 'object');
    return {
      connection,
      send(payload: unknown, delivery: string, resource = 'issue') {
        const body = Buffer.from(JSON.stringify(payload));
        return new Promise<{ status: number; body: any }>((resolve, reject) => {
          const request = httpRequest(
            {
              hostname: '127.0.0.1',
              port: address.port,
              path: `/webhooks/observability/${connection.id}`,
              method: 'POST',
              headers: {
                'content-type': 'application/json',
                ...sign(body, delivery, resource),
              },
            },
            response => {
              const chunks: Buffer[] = [];
              response.on('data', chunk => chunks.push(chunk));
              response.on('error', reject);
              response.on('end', () => {
                try {
                  resolve({ status: response.statusCode!, body: JSON.parse(Buffer.concat(chunks).toString()) });
                } catch (error) {
                  reject(
                    new Error(`Webhook returned a non-JSON response (HTTP ${response.statusCode})`, { cause: error }),
                  );
                }
              });
            },
          );
          request.on('error', reject);
          request.end(body);
        });
      },
    };
  }
  async function sentryReceiver() {
    const connection = config.connections.find(connection => connection.provider === 'sentry')!;
    return webhookReceiver(connection, (body, delivery, resource) => ({
      'sentry-hook-resource': resource,
      'sentry-hook-request-id': delivery,
      'sentry-hook-signature': createHmac('sha256', env.SENTRY_SIGNING).update(body).digest('hex'),
    }));
  }
  async function directReceiver() {
    const connection = config.connections.find(value => value.id === `${project.id}-direct`)!;
    const receiver = await webhookReceiver(connection, (body, delivery) => {
      const timestamp = Math.floor(Date.now() / 1000).toString();
      const key = Buffer.from(env.SIGNING_2.slice(6), 'base64');
      const signature = createHmac('sha256', key).update(`${delivery}.${timestamp}.`).update(body).digest('base64');
      return {
        'webhook-id': delivery,
        'webhook-timestamp': timestamp,
        'webhook-signature': `v1,${signature}`,
      };
    });
    return {
      connection,
      send: (observation: Signal) =>
        receiver.send({ installation: connection.installation, signal: observation }, randomUUID()),
    };
  }
  const polling = () => new PollingWorker(integration.store, config, providerRegistry(adapters), env);
  async function admit(label: string, policy = 'report-only', overrides: Parameters<typeof signal>[1] = {}) {
    const connection = config.connections.find(value => value.id === `${project.id}-${policy}`)!;
    const received = await integration.store.receive(
      connection,
      connection.provider,
      randomUUID(),
      signal(label, overrides),
    );
    const claim = await integration.store.claim(connection, 60000, 3);
    assert.ok(claim, `Eligible incident ${label} must be claimed`);
    await integration.store.finish(connection, claim.task, {
      disposition: 'forward',
      symptom: 'Checkout rejects a valid item',
      category: 'exception',
      impact: 'The reported checkout is affected',
      reason: 'Requires investigation',
      supportingFacts: ['Scoped provider summary'],
    });
    return { connection, incidentId: claim.incident.id, received };
  }
  async function deliver(label: string, policy = 'report-only', overrides: Parameters<typeof signal>[1] = {}) {
    const admitted = await admit(label, policy, overrides);
    await worker().tick();
    const binding = await integration.store.cardBinding(admitted.incidentId);
    assert.ok(binding, 'Durable handoff must bind a native card');
    const card = await ctx.runtime!.workItems.get({ orgId: 'local', id: binding.cardId });
    assert.ok(card);
    return { ...admitted, card };
  }
  async function bind(card: Card, role = 'triage') {
    const sessionId = card.sessions[role]?.sessionId ?? randomUUID();
    const threadId = card.sessions[role]?.threadId ?? randomUUID();
    const resourceId = randomUUID();
    const userId = role === 'review' ? 'reviewer' : 'local';
    const branch = card.sessions.work?.branch || `fix/${sessionId}`;
    const result = await ctx.runtime!.workItems.prepareRunStart({
      orgId: 'local',
      userId,
      factoryProjectId: project.id,
      workItem: { id: card.id, input: { title: card.title } },
      role,
      session: { sessionId, threadId, branch },
      resourceId,
      kickoffKey: randomUUID(),
      kickoffMessage: null,
    });
    await ctx.runtime!.workItems.markPendingStart(result.binding.id, 'sent');
    const requestContext = new RequestContext();
    requestContext.set('user', { id: userId, organizationId: 'local' });
    requestContext.set('controller', {
      sessionId,
      threadId,
      resourceId,
      getState: () => ({ factoryProjectId: project.id, factoryOrgId: 'local' }),
    });
    if (!(await source.sessions.getBySessionId(sessionId)))
      await source.sessions.create({
        sessionId,
        projectRepositoryId: link.id,
        factoryProjectId: project.id,
        orgId: 'local',
        userId,
        branch,
        baseBranch: 'main',
      });
    return connectBound(requestContext);
  }
  async function connectBound(requestContext: RequestContext) {
    const binding = await findSessionRunBinding(requestContext, ctx.runtime!.workItems);
    assert.ok(binding);
    const audit = new AuditDomain({
      auth: ctx.auth,
      audit: storage.getDomain<AuditStorage>('audit'),
      projects: ctx.storage.projects,
      sessions: source.sessions,
    });
    const offered = {
      ...integration.sessionTools({ requestContext }),
      ...(await createFactoryOutcomeTools({
        requestContext,
        storage: ctx.runtime!.workItems,
        boards: ctx.runtime!.boards,
      })),
      ...(await createSourceControlTools({
        requestContext,
        providers: [{ id: 'github', storage: source, versionControl: github.versionControl! }],
        audit,
        workItems: ctx.runtime!.workItems,
      })),
    };
    const processed = (await integration.processors.input[0].processInputStep!({
      requestContext,
      tools: offered,
      messageList: new MessageList(),
    } as any)) as any;
    const tools = processed.tools as Record<string, any>;
    return {
      binding,
      requestContext,
      tools,
      call: (name: string, input: unknown, extra = {}) => {
        if (!tools[name]) return Promise.reject(new Error('Observability tool denied in this phase'));
        return tools[name].execute(input, { requestContext, agent: { toolCallId: randomUUID() }, ...extra });
      },
    };
  }
  const fixtureProvider = `fixture-${randomUUID()}`;
  let initialization: Promise<void> | undefined;
  let providerCreated = false;
  async function startDispatcher(endpoint: string) {
    initialization ??= (async () => {
      if (!providerCreated) {
        await storage.getDomain<CustomProvidersStorage>('custom-providers').create({
          owner: { orgId: 'local' },
          createdBy: 'local',
          input: {
            providerId: fixtureProvider,
            name: fixtureProvider,
            url: endpoint,
            apiKey: 'fixture-model-only',
            models: ['model'],
          },
        });
        providerCreated = true;
      }
      await ctx.storage.projects.update({
        orgId: 'local',
        id: project.id,
        input: { defaultModelId: `${fixtureProvider}/model` },
      });
      await ctx.storage.memorySettings.patch({
        orgId: 'local',
        userId: factoryProjectSettingsUserId(project.id),
        patch: { observationThreshold: 1000000, reflectionThreshold: 1000000 },
      });
      await factory.finalize();
    })().catch(error => {
      initialization = undefined;
      throw error;
    });
    return initialization;
  }
  async function approveRuns() {
    for (const decision of await ctx.runtime!.workItems.listDeferredDecisions('local', project.id, {
      statuses: ['proposed'],
    }))
      await ctx.runtime!.workItems.approveDeferredDecision('local', project.id, decision.id, new Date(), 'local');
  }
  async function completeInvokedPhase() {
    const ownerId = randomUUID();
    const decisions = await ctx.runtime!.workItems.claimDeferredDecisions({
      ownerId,
      now: new Date(),
      leaseExpiresAt: new Date(Date.now() + 60000),
      limit: 100,
    });
    for (const decision of decisions)
      await ctx.runtime!.workItems.completeDeferredDecision(
        { id: decision.id, orgId: decision.orgId, factoryProjectId: decision.factoryProjectId, ownerId },
        new Date(),
      );
  }
  async function move(
    cardId: string,
    stage: string,
    actor: any = { type: 'human', id: 'local' },
    bindingId?: string,
    ingress = randomUUID(),
    expectedRevision?: number,
  ) {
    const card = await ctx.runtime!.workItems.get({ orgId: 'local', id: cardId });
    assert.ok(card);
    return integration.governance.engine!.requestMove({
      orgId: 'local',
      factoryProjectId: project.id,
      workItemId: card.id,
      board: card.board || 'observability',
      stage,
      expectedRevision: expectedRevision ?? card.revision,
      actor,
      activeBindingId: bindingId,
      ingress: { type: actor.type === 'human' ? 'human' : 'agent', identity: ingress },
      cause: 'Functional journey',
    });
  }
  return {
    root,
    storage,
    factory,
    mastra,
    ctx,
    get integration() {
      return integration;
    },
    project,
    config,
    source,
    link,
    worker,
    forward,
    sentryReceiver,
    directReceiver,
    polling,
    admit,
    deliver,
    bind,
    connectBound,
    startDispatcher,
    approveRuns,
    completeInvokedPhase,
    move,
    async restartObservability({ keepPrevious = false } = {}) {
      const previous = reopenedStorage;
      const next = createFactoryStorage(storageConfig);
      try {
        const replacement = new ObservabilityIntegration(config, next, env, adapters, github);
        await replacement.prepare();
        replacement.routes(ctx);
        replacement.boardEngine(boardContext);
        integration = replacement;
        reopenedStorage = next;
      } catch (error) {
        await next.close();
        throw error;
      }
      if (previous && keepPrevious) concurrentStores.push(previous);
      else await previous?.close();
    },
    async close() {
      try {
        await closeReceiver();
        await factory.shutdown();
      } finally {
        const closed = await Promise.allSettled(
          [reopenedStorage, ...concurrentStores, storage].map(store => store?.close()),
        );
        await rm(root, { recursive: true, force: true });
        for (const result of closed) if (result.status === 'rejected') throw result.reason;
      }
    },
  };
}
