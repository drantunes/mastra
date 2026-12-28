import './investigation-environment.ts';
import { Mastra } from '@mastra/core';
import { MessageList } from '@mastra/core/agent';
import { RequestContext } from '@mastra/core/request-context';
import { LocalSandbox } from '@mastra/core/workspace';
import type {
  Card,
  FactoryBoardEngineContext,
  FactoryIntegration,
  FactoryTransitionRequest,
  FactoryTransitionResult,
} from '@mastra/factory';
import { MastraFactory } from '@mastra/factory';
import { findSessionRunBinding } from '@mastra/factory/rules/binding-context';
import { createFactoryOutcomeTools } from '@mastra/factory/rules/tools';
import { createSourceControlTools } from '@mastra/factory/session/source-control-tools';
import type { AuditStorage } from '@mastra/factory/storage/domains/audit/base';
import { AuditDomain } from '@mastra/factory/storage/domains/audit/domain';
import { CustomProvidersStorage } from '@mastra/factory/storage/domains/custom-providers/base';
import { factoryProjectSettingsUserId } from '@mastra/factory/storage/domains/projects/base';
import { Hono } from 'hono';
import assert from 'node:assert/strict';
import { createHmac, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import type { ServerResponse } from 'node:http';
import { request as httpRequest, createServer as httpServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import { observabilityBoard, registerObservabilityBoard } from '../../src/configs/observability-board.ts';
import type { Connection } from '../../src/core/contracts/observability-config-contracts.ts';
import type { ProviderAdapter } from '../../src/core/contracts/provider-contracts.ts';
import type { Signal } from '../../src/core/contracts/signal-contracts.ts';
import { loadObservabilityConfiguration } from '../../src/core/observability.ts';
import { createFactoryStorage } from '../../src/core/storage.ts';
import { ObservabilityIntegration } from '../../src/extensions/observability/integration.ts';
import { providerRegistry } from '../../src/extensions/observability/providers/index.ts';
import { githubRequest } from '../../src/extensions/observability/repository.ts';
import { observabilityInvestigation, observabilityReview } from '../../src/extensions/observability/skill.ts';
import { HandoffWorker } from '../../src/extensions/observability/workers/handoff-worker.ts';
import { PollingWorker } from '../../src/extensions/observability/workers/polling-worker.ts';
import { cleanupStack } from './cleanup.ts';
import { signal } from './intake-runtime.ts';
import { investigationWire } from './investigation-wire.ts';

export async function investigationFixture(
  t: TestContext,
  options?: Parameters<typeof investigationRuntime>[0],
  wireOptions?: Parameters<typeof investigationWire>[0],
) {
  const cleanup = cleanupStack(t);
  const wire = await investigationWire(wireOptions);
  cleanup(() => wire.close());
  const runtime = await investigationRuntime(options);
  cleanup(() => runtime.close());
  return { wire, runtime };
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
    GITHUB_APP_SLUG: 'fixture',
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
    skills: [observabilityInvestigation, observabilityReview],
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
  // Unload live sessions before the SDK's notification dispatcher loses its storage.
  const sessionIds = new Set<string>();
  ctx.controller?.onSessionCreated(session => {
    sessionIds.add(session.identity.getId());
  });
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
  async function forward(connection: Connection, incidentId?: string) {
    const store = integration.store;
    const deferred = [];
    try {
      let claim = await store.claim(connection, 60000, 3);
      // Claim is connection-wide. Leave earlier work pending for its own scenario.
      while (claim && incidentId && claim.incident.id !== incidentId) {
        deferred.push(claim.task);
        claim = await store.claim(connection, 60000, 3);
      }
      assert.ok(claim, 'The current eligible incident must be claimed');
      await store.finish(connection, claim.task, {
        disposition: 'forward',
        symptom: 'Checkout rejects a valid item',
        category: 'exception',
        impact: 'The reported checkout is affected',
        reason: 'Requires investigation',
        supportingFacts: ['Scoped provider summary'],
      });
      return { connection, incidentId: claim.incident.id };
    } finally {
      for (const task of deferred) await store.releaseTask(connection, task);
    }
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
    return { ...(await forward(connection, received.incidentId)), received };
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
    const items = ctx.runtime!.workItems;
    const pending = await items.listDeferredDecisions('local', project.id, {
      statuses: ['pending', 'retry', 'leased'],
    });
    // The SDK claims globally, but each investigation key includes its scoped incident identity.
    const keys = new Set(pending.map(row => row.idempotencyKey));
    if (!keys.size) return;
    const decisions = await items.claimDeferredDecisions({
      decisionFilter: decision => typeof decision.idempotencyKey === 'string' && keys.has(decision.idempotencyKey),
      ownerId,
      now: new Date(),
      leaseExpiresAt: new Date(Date.now() + 60000),
      limit: 100,
    });
    for (const decision of decisions) {
      assert.equal(decision.factoryProjectId, project.id);
      await items.completeDeferredDecision(
        { id: decision.id, orgId: 'local', factoryProjectId: project.id, ownerId },
        new Date(),
      );
    }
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
        for (const sessionId of sessionIds) await ctx.controller?.deleteSession({ sessionId });
        await mastra.shutdown();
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
