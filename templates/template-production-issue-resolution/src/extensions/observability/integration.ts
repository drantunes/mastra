import type { RequestContext } from '@mastra/core/request-context';
import { registerApiRoute, type ApiRoute } from '@mastra/core/server';
import type { FactoryStorage } from '@mastra/core/storage';
import type { FactoryIntegration, IntegrationContext } from '@mastra/factory';
import { Cards } from '@mastra/factory/storage/domains/work-items/cards';
import {
  diagnosticPageSchema,
  dispositionBodySchema,
  migrationActionSchema,
  migrationInputSchema,
  operatorSchema,
  publicationClearanceSchema,
} from '../../core/contracts/observability-api-contracts.ts';
import type { ObservabilityConfiguration } from '../../core/contracts/observability-config-contracts.ts';
import type { ProviderAdapter } from '../../core/contracts/provider-contracts.ts';
import { sentryOrigins } from '../../core/contracts/sentry-contracts.ts';
import { BodyLimitError, BodyTimeoutError, readBounded } from '../../helpers/bounded-request.ts';
import { safeSignal } from '../../helpers/safe-signal.ts';
import { ObservabilityGovernance } from './governance.ts';
import { clearFailedPublication } from './governance/review-publication.ts';
import { terminalCardEntry } from './handoff-routing.ts';
import { createPretriageAgent } from './pretriage-agent.ts';
import { providerRegistry } from './providers/index.ts';
import { IntakeStorage } from './storage.ts';
import { QueueMigrationConflict } from './storage/queue-migration.ts';
import { HandoffWorker } from './workers/handoff-worker.ts';
import { PollingWorker } from './workers/polling-worker.ts';
import { PretriageWorker } from './workers/pretriage-worker.ts';
import { ReconciliationWorker } from './workers/reconciliation-worker.ts';

export const receiverPath = '/webhooks/observability/:connectionId';
export class ObservabilityIntegration implements FactoryIntegration {
  readonly id = 'observability';
  readonly store: IntakeStorage;
  readonly agent;
  readonly governance: ObservabilityGovernance;
  get boardEngine() {
    return this.governance.boardEngine;
  }

  get processors() {
    return this.governance.processors;
  }

  sessionTools({ requestContext }: { requestContext: RequestContext }) {
    return this.governance.tools(requestContext);
  }

  private readonly registry: Map<string, ProviderAdapter>;
  constructor(
    private readonly config: ObservabilityConfiguration,
    storage: FactoryStorage,
    private readonly env: NodeJS.ProcessEnv,
    adapters?: ProviderAdapter[],
    github?: FactoryIntegration,
  ) {
    this.store = new IntakeStorage(storage, async ({ cardId, application }, ops) => {
      const workItems = this.governance.context?.runtime?.workItems;
      if (!workItems) return;
      const { orgId, factoryProjectId } = application;
      if (ops) {
        // Recheck only this card on the receipt transaction's connection.
        const row = await new Cards(ops, workItems.legacyMode).findOne({
          id: cardId,
          org_id: orgId,
          factory_project_id: factoryProjectId,
        });
        if (row?.board === application.board)
          return terminalCardEntry({ stages: row.stages, stageHistory: row.stage_history });
        return;
      }
      const card = await workItems.getForProject(orgId, factoryProjectId, cardId);
      if (card?.board === application.board) return terminalCardEntry(card);
    });
    this.registry = providerRegistry(adapters);
    this.governance = new ObservabilityGovernance(this.store, config, env, this.registry, github);
    this.agent = createPretriageAgent(config.pretriage, env.OPENAI_API_KEY);
  }

  async prepare() {
    for (const connection of this.config.connections) {
      const adapter = this.registry.get(connection.provider);
      if (
        !adapter ||
        (connection.polling && !(adapter.pollingOrigins ?? sentryOrigins).includes(connection.polling.origin)) ||
        (connection.mode !== 'poll' && !adapter.capabilities.webhook) ||
        (connection.mode !== 'webhook' && (!adapter.capabilities.polling || !adapter.poll))
      )
        throw new Error('Configured observability mode is unsupported by its adapter.');
    }
    await this.store.init(this.config.connections);
  }

  private capabilities(connection: ObservabilityConfiguration['connections'][number]) {
    const adapter = this.registry.get(connection.provider)!;
    return {
      ...adapter.capabilities,
      resolve: Boolean(adapter.capabilities.resolve && connection.reconciliation?.resolve),
      archive: Boolean(adapter.capabilities.archive && connection.reconciliation?.archive),
    };
  }

  diagnostics() {
    return {
      connections: this.config.connections.map(connection => ({
        id: connection.id,
        provider: connection.provider,
        enabled: connection.enabled,
        capabilities: this.capabilities(connection),
      })),
    };
  }
  // Factory identifies human moves in its board engine, but organization roles
  // are available only on the authenticated HTTP request.
  protectResolution(route: ApiRoute): ApiRoute {
    if (
      route.method !== 'POST' ||
      route.path !== '/web/factory/projects/:id/work-items/:workItemId/transition' ||
      !('handler' in route) ||
      '_mastraSchemaRoute' in route
    )
      return route;
    return {
      ...route,
      handler: async (c, next) => {
        const body = await c.req.json().catch(() => undefined);
        if (body?.stage === 'resolved') {
          const ctx = this.governance.context;
          if (!ctx?.runtime) return c.json({ error: 'Factory unavailable' }, 503);
          await ctx.auth.ensureUser(c as never);
          const orgId = ctx.auth.tenant(c as never)?.orgId;
          if (!orgId) return c.json({ error: 'Organization required' }, 403);
          const card = await ctx.runtime.workItems.getForProject(orgId, c.req.param('id')!, c.req.param('workItemId')!);
          if (
            card?.externalSource?.integrationId === this.id &&
            !(await ctx.auth.isOrganizationAdmin(c as never, orgId))
          )
            return c.json({ error: 'Only an organization administrator can confirm recovery' }, 403);
        }
        return route.handler(c, next);
      },
    };
  }

  routes(ctx: IntegrationContext) {
    this.governance.context = ctx;
    const connections = new Map(this.config.connections.map(connection => [connection.id, connection]));
    return [
      registerApiRoute(receiverPath, {
        method: 'POST',
        requiresAuth: false,
        handler: async c => {
          const connection = connections.get(c.req.param('connectionId'));
          if (!connection || !connection.enabled || connection.mode === 'poll')
            return c.json({ error: 'Connection unavailable' }, 404);
          const adapter = this.registry.get(connection.provider)!;
          let bytes: Buffer;
          try {
            bytes = await readBounded(c.req.raw);
          } catch (error) {
            if (error instanceof BodyLimitError) return c.json({ error: 'Payload too large' }, 413);
            if (error instanceof BodyTimeoutError) return c.json({ error: 'Request body read timed out' }, 408);
            return c.json({ error: 'Invalid body' }, 400);
          }
          let delivery: string;
          try {
            delivery = adapter.verifyWebhook(bytes, c.req.raw.headers, this.env[connection.secretEnv]!, Date.now());
          } catch {
            return c.json({ error: 'Invalid provider authentication' }, 401);
          }
          let normalized;
          try {
            normalized = adapter.normalizeWebhook(
              JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)),
              c.req.raw.headers,
            );
            if (
              connection.provider === 'sentry' &&
              normalized.signal.references.some(reference => reference.kind === 'alert')
            ) {
              const aliases = connection.sentryProjectSlugs;
              if (aliases && Object.hasOwn(aliases, normalized.signal.project))
                normalized.signal.project = aliases[normalized.signal.project]!;
            }
            normalized.signal = safeSignal(normalized.signal);
            if (
              normalized.installation !== connection.installation ||
              !connection.projects.includes(normalized.signal.project)
            )
              return c.json({ error: 'Unauthorized provider scope' }, 403);
          } catch {
            return c.json({ error: 'Invalid provider payload' }, 400);
          }
          try {
            const receipt = await this.store.receive(connection, adapter.id, delivery, normalized.signal);
            return c.json({ accepted: true, ...receipt }, 202);
          } catch {
            return c.json({ error: 'Receipt persistence unavailable; retry the same delivery' }, 503, {
              'Retry-After': '5',
            });
          }
        },
      }),
      registerApiRoute('/observability/connections/:connectionId', {
        method: 'GET',
        requiresAuth: true,
        handler: async c => {
          const connection = connections.get(c.req.param('connectionId'));
          if (!connection) return c.json({ error: 'Unknown connection' }, 404);
          await ctx.auth.ensureUser(c as never);
          if (!(await ctx.auth.isOrganizationAdmin(c as never, connection.orgId)))
            return c.json({ error: 'Forbidden' }, 403);
          try {
            const poll = connection.mode !== 'webhook' ? await this.store.pollSchedule(connection) : undefined;
            return c.json({
              polling: poll
                ? { ...poll, lagMs: poll.watermark ? Math.max(0, Date.now() - Date.parse(poll.watermark)) : null }
                : null,
              workerFailures: this.store.workerHealth.forConnection(connection.id),
              capabilities: this.capabilities(connection),
              ...(c.req.query('format') === 'legacy'
                ? await this.store.snapshot(connection.id)
                : await this.store.summary(connection.id)),
            });
          } catch {
            return c.json(
              { error: 'Storage unavailable', workerFailures: this.store.workerHealth.forConnection(connection.id) },
              503,
            );
          }
        },
      }),
      registerApiRoute('/observability/connections/:connectionId/collections/:collection', {
        method: 'GET',
        requiresAuth: true,
        handler: async c => {
          const connection = connections.get(c.req.param('connectionId'));
          if (!connection) return c.json({ error: 'Unknown connection' }, 404);
          await ctx.auth.ensureUser(c as never);
          if (!(await ctx.auth.isOrganizationAdmin(c as never, connection.orgId)))
            return c.json({ error: 'Forbidden' }, 403);
          const query = diagnosticPageSchema.safeParse({ limit: c.req.query('limit'), cursor: c.req.query('cursor') });
          const collection = c.req.param('collection');
          if (!query.success) return c.json({ error: 'Invalid diagnostic page' }, 400);
          try {
            return c.json(await this.store.detail(connection.id, collection, query.data.limit, query.data.cursor));
          } catch (error) {
            if (error instanceof Error && /diagnostic|cursor/i.test(error.message))
              return c.json({ error: 'Invalid diagnostic page' }, 400);
            return c.json({ error: 'Storage unavailable' }, 503);
          }
        },
      }),
      registerApiRoute('/observability/connections/:connectionId/queue-index/:action', {
        method: 'POST',
        requiresAuth: true,
        handler: async c => {
          const connection = connections.get(c.req.param('connectionId'));
          if (!connection) return c.json({ error: 'Unknown connection' }, 404);
          await ctx.auth.ensureUser(c as never);
          if (!(await ctx.auth.isOrganizationAdmin(c as never, connection.orgId)))
            return c.json({ error: 'Forbidden' }, 403);
          const action = migrationActionSchema.safeParse(c.req.param('action'));
          if (!action.success) return c.json({ error: 'Unknown migration action' }, 404);
          let input;
          try {
            input = migrationInputSchema.parse(JSON.parse((await readBounded(c.req.raw)).toString('utf8') || '{}'));
          } catch (error) {
            if (error instanceof BodyLimitError) return c.json({ error: 'Request body too large' }, 413);
            return c.json({ error: 'Invalid migration request' }, 400);
          }
          try {
            return c.json(
              await this.store.queueMigration(connection.id, action.data, input.limit, input.writersMaintained),
            );
          } catch (error) {
            if (error instanceof QueueMigrationConflict) return c.json({ error: error.message }, 409);
            return c.json({ error: 'Storage unavailable' }, 503);
          }
        },
      }),
      registerApiRoute('/observability/connections/:connectionId/publications/clear', {
        method: 'POST',
        requiresAuth: true,
        handler: async c => {
          const connection = connections.get(c.req.param('connectionId'));
          if (!connection) return c.json({ error: 'Unknown connection' }, 404);
          const user = operatorSchema.safeParse(await ctx.auth.ensureUser(c as never));
          if (!user.success || !(await ctx.auth.isOrganizationAdmin(c as never, connection.orgId)))
            return c.json({ error: 'Forbidden' }, 403);
          let input;
          try {
            input = publicationClearanceSchema.parse(JSON.parse((await readBounded(c.req.raw)).toString('utf8')));
          } catch (error) {
            if (error instanceof BodyLimitError) return c.json({ error: 'Request body too large' }, 413);
            return c.json({ error: 'Invalid publication clearance' }, 400);
          }
          try {
            await clearFailedPublication(this.governance, connection, input, user.data.id);
            return c.json({ cleared: true });
          } catch {
            return c.json(
              { error: 'Cannot clear reservation. Recheck the incident, reservation and provider history.' },
              409,
            );
          }
        },
      }),
      registerApiRoute('/observability/connections/:connectionId/dispositions', {
        method: 'POST',
        requiresAuth: true,
        handler: async c => {
          const connection = connections.get(c.req.param('connectionId'));
          if (!connection) return c.json({ error: 'Unknown connection' }, 404);
          const user = operatorSchema.parse(await ctx.auth.ensureUser(c as never));
          if (!(await ctx.auth.isOrganizationAdmin(c as never, connection.orgId)))
            return c.json({ error: 'Forbidden' }, 403);
          let input;
          try {
            input = dispositionBodySchema.parse(JSON.parse((await readBounded(c.req.raw)).toString('utf8')));
          } catch (error) {
            if (error instanceof BodyLimitError) return c.json({ error: 'Request body too large' }, 413);
            return c.json({ error: 'Invalid final disposition request' }, 400);
          }
          let card;
          try {
            card = await ctx.runtime?.workItems.getForProject(
              connection.orgId,
              input.factoryProjectId,
              input.workItemId,
            );
          } catch {
            return c.json({ error: 'Card lookup unavailable; retry the same disposition' }, 503, {
              'Retry-After': '1',
            });
          }
          try {
            if (!card || (await this.governance.authorizeCard(card)).connection.id !== connection.id)
              return c.json({ error: 'Unknown bound card' }, 403);
            const result = await this.governance.requestDisposition({
              ...input,
              orgId: connection.orgId,
              actor: { type: 'human', id: user.id },
            });
            return c.json(result, result.status === 'accepted' ? 202 : 409);
          } catch {
            return c.json(
              { error: 'Final disposition rejected; check current findings, revision and explicit member bindings' },
              409,
            );
          }
        },
      }),
      registerApiRoute('/observability/connections/:connectionId/:action', {
        method: 'POST',
        requiresAuth: true,
        handler: async c => {
          const connection = connections.get(c.req.param('connectionId'));
          if (!connection) return c.json({ error: 'Unknown connection' }, 404);
          await ctx.auth.ensureUser(c as never);
          if (!(await ctx.auth.isOrganizationAdmin(c as never, connection.orgId)))
            return c.json({ error: 'Forbidden' }, 403);
          const action = c.req.param('action');
          try {
            if (action === 'pause' || action === 'resume') await this.store.pause(connection, action === 'pause');
            else if (action === 'replay') await this.store.replay(connection);
            else return c.json({ error: 'Unknown action' }, 404);
            return c.json({ accepted: true });
          } catch {
            return c.json({ error: 'Action unavailable; check connection pause and storage' }, 503);
          }
        },
      }),
      registerApiRoute('/observability/connections/:connectionId/evidence', {
        method: 'GET',
        requiresAuth: true,
        handler: async c => {
          const connection = connections.get(c.req.param('connectionId'));
          if (!connection) return c.json({ error: 'Unknown connection' }, 404);
          await ctx.auth.ensureUser(c as never);
          if (!(await ctx.auth.isOrganizationAdmin(c as never, connection.orgId)))
            return c.json({ error: 'Forbidden' }, 403);
          return c.json(await this.registry.get(connection.provider)!.getEvidence());
        },
      }),
    ];
  }

  workers(ctx: IntegrationContext) {
    return [
      new PretriageWorker(this.store, this.config, this.agent),
      new PollingWorker(this.store, this.config, this.registry, this.env),
      new HandoffWorker(this.store, this.config, ctx.runtime, () => this.governance.engine, ctx.factoryStorage),
      new ReconciliationWorker(this.store, this.config, this.registry, this.env, ctx),
    ];
  }
}
