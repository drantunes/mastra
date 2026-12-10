import { registerApiRoute } from '@mastra/core/server';
import type { FactoryStorage } from '@mastra/core/storage';
import type { FactoryIntegration, IntegrationContext } from '@mastra/factory';
import type { ObservabilityConfiguration } from '../../core/observability.ts';
import { safeSignal, type ProviderAdapter } from './contracts.ts';
import { providerRegistry } from './providers/index.ts';
import { IntakeStorage } from './storage.ts';
import { PollingWorker } from './polling.ts';
import { createPretriageAgent, PretriageWorker } from './pretriage.ts';
import { ObservabilityGovernance } from './governance.ts';
import { HandoffWorker } from './handoff.ts';
import type { RequestContext } from '@mastra/core/request-context';

export const receiverPath = '/webhooks/observability/:connectionId';
const BODY_LIMIT = 1024 * 1024;
class BodyLimitError extends Error {}
async function readBounded(request: Request): Promise<Buffer> {
  const declared = request.headers.get('content-length');
  if (declared && (!/^\d+$/.test(declared) || Number(declared) > BODY_LIMIT)) throw new BodyLimitError();
  if (!request.body) return Buffer.alloc(0);
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > BODY_LIMIT) {
        await reader.cancel();
        throw new BodyLimitError();
      }
      chunks.push(value);
    }
    return Buffer.concat(chunks, size);
  } finally {
    reader.releaseLock();
  }
}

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
    this.store = new IntakeStorage(storage);
    this.governance = new ObservabilityGovernance(this.store, config, env, github);
    this.agent = createPretriageAgent(config.pretriage, env.OPENAI_API_KEY);
    this.registry = providerRegistry(adapters);
    for (const connection of config.connections) {
      const adapter = this.registry.get(connection.provider);
      if (
        !adapter ||
        (connection.mode !== 'poll' && !adapter.capabilities.webhook) ||
        (connection.mode !== 'webhook' && (!adapter.capabilities.polling || !adapter.poll))
      )
        throw new Error('Configured observability mode is unsupported by its adapter.');
    }
  }
  async prepare() {
    await this.store.init(this.config.connections);
  }
  diagnostics() {
    return {
      connections: this.config.connections.map(connection => ({
        id: connection.id,
        provider: connection.provider,
        enabled: connection.enabled,
        capabilities: this.registry.get(connection.provider)!.capabilities,
      })),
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
            return c.json(
              { error: error instanceof BodyLimitError ? 'Payload too large' : 'Invalid body' },
              error instanceof BodyLimitError ? 413 : 400,
            );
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
              capabilities: this.registry.get(connection.provider)!.capabilities,
              ...(await this.store.snapshot(connection.id)),
            });
          } catch {
            return c.json({ error: 'Storage unavailable' }, 503);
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
      new HandoffWorker(this.store, this.config, ctx.runtime, () => this.governance.engine),
    ];
  }
}
