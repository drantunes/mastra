import { randomUUID } from 'node:crypto';
import { MastraWorker } from '@mastra/core/worker';
import type { ObservabilityConfiguration, Connection } from '../../core/observability.ts';
import { ProviderReadError, type ProviderAdapter } from './contracts.ts';
import { identity, IntakeStorage, type PollClaim } from './storage.ts';

/** One bounded page per turn allows the earliest due connection to progress. */
export class PollingWorker extends MastraWorker {
  readonly name = 'observability-polling';
  private readonly owner = randomUUID();
  private running = false;
  private timer?: ReturnType<typeof setTimeout>;
  private inFlight?: Promise<void>;
  private abort?: AbortController;
  private claim?: PollClaim;
  constructor(
    private readonly store: IntakeStorage,
    private readonly config: ObservabilityConfiguration,
    private readonly registry: Map<string, ProviderAdapter>,
    private readonly env: NodeJS.ProcessEnv,
  ) {
    super();
  }
  get isRunning() {
    return this.running;
  }
  private quota(connection: Connection) {
    const settings = connection.polling!;
    return identity(
      connection.provider,
      settings.origin,
      'organization-issues',
      settings.quotaIdentity || 'shared-caller',
    );
  }
  async start() {
    if (this.running) return;
    for (const connection of this.config.connections.filter(connection => connection.mode !== 'webhook'))
      await this.store.ensurePollQuota(this.quota(connection));
    this.running = true;
    if (this.config.connections.some(connection => connection.enabled && connection.mode !== 'webhook'))
      this.schedule(0);
  }
  private schedule(delay: number) {
    this.timer = setTimeout(() => {
      let delay = 1000;
      this.inFlight = this.tick()
        .then(next => {
          delay = next;
        })
        .catch(() => {
          // Persistence errors leave the uncommitted page and lease recoverable.
        })
        .finally(() => {
          this.inFlight = undefined;
          if (this.running) this.schedule(delay);
        });
    }, delay);
    this.timer.unref();
  }
  private async tick(): Promise<number> {
    const schedules = await Promise.all(
      this.config.connections
        .filter(connection => connection.enabled && connection.mode !== 'webhook')
        .map(async connection => ({
          connection,
          state: await this.store.pollSchedule(connection, this.quota(connection)),
        })),
    );
    schedules.sort(
      (left, right) =>
        Math.max(left.state?.nextDue || 0, left.state?.retryAt || 0) -
        Math.max(right.state?.nextDue || 0, right.state?.retryAt || 0),
    );
    let nextWake = Date.now() + 1000;
    for (const { connection, state } of schedules) {
      if (!this.running) return 1000;
      if (state?.paused) continue;
      const due = Math.max(state?.nextDue || 0, state?.retryAt || 0, state?.leaseUntil || 0, state?.quotaRetryAt || 0);
      if (due > Date.now()) {
        nextWake = Math.min(nextWake, due);
        continue;
      }
      const claim = await this.store.claimPoll(connection, this.owner, this.quota(connection));
      if (!claim) continue;
      if (!this.running) {
        await this.store.releasePoll(claim);
        return 1000;
      }
      this.claim = claim;
      this.abort = new AbortController();
      const settings = connection.polling!;
      const timeout = setTimeout(() => this.abort?.abort(), settings.timeoutMs);
      try {
        const page = await this.registry.get(connection.provider)!.poll!({
          origin: settings.origin,
          organization: settings.organization,
          token: this.env[settings.tokenEnv]!,
          projects: connection.projects,
          environments: connection.policy.environments,
          captureIssueCounts:
            connection.reconciliation?.organization === settings.organization &&
            connection.reconciliation.origin === settings.origin &&
            (connection.reconciliation.resolve || connection.reconciliation.archive),
          start: claim.state.windowStart!,
          end: claim.state.windowEnd!,
          cursor: claim.state.cursor,
          limit: settings.pageSize,
          signal: this.abort.signal,
        });
        if (!this.abort.signal.aborted && this.running)
          await this.store.completePoll(claim, page.signals, page.nextCursor, page.retainedFrom);
        else if (this.running) await this.store.failPoll(claim, 'unavailable');
      } catch (error) {
        if (this.running)
          await this.store.failPoll(
            claim,
            error instanceof ProviderReadError ? error.status : 'unavailable',
            error instanceof ProviderReadError ? error.retryAt : undefined,
          );
      } finally {
        clearTimeout(timeout);
        if (!this.running) await this.store.releasePoll(claim);
        this.abort = undefined;
        this.claim = undefined;
      }
      return 25;
    }
    return Math.max(25, nextWake - Date.now());
  }
  async stop() {
    this.running = false;
    clearTimeout(this.timer);
    this.abort?.abort();
    await this.inFlight;
    if (this.claim) await this.store.releasePoll(this.claim);
  }
}
