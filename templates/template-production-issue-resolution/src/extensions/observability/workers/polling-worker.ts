import { MastraWorker } from '@mastra/core/worker';
import { randomUUID } from 'node:crypto';
import type { ObservabilityConfiguration } from '../../../core/contracts/observability-config-contracts.ts';
import type { PollClaim } from '../../../core/contracts/polling-contracts.ts';
import { ProviderReadError, type ProviderAdapter } from '../../../core/contracts/provider-contracts.ts';
import { pollQuotaIdentity } from '../../../helpers/observability-identity.ts';
import type { IntakeStorage } from '../storage.ts';

/** Fetch one bounded page per turn so other due connections can make progress. */
export class PollingWorker extends MastraWorker {
  readonly name = 'observability-polling';
  private readonly owner = randomUUID();
  private running = false;
  private stopping?: Promise<void>;
  private restartRequested = false;
  private startup?: Promise<void>;
  private lifecycle = 0;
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

  async start(): Promise<void> {
    if (this.stopping) {
      this.restartRequested = true;
      await this.stopping;
      if (this.restartRequested) return this.start();
      return;
    }
    if (this.running) return;
    if (this.startup) return this.startup;
    const lifecycle = this.lifecycle;
    this.startup = (async () => {
      for (const connection of this.config.connections.filter(connection => connection.mode !== 'webhook')) {
        await this.store.ensurePollQuota(pollQuotaIdentity(connection));
        if (lifecycle !== this.lifecycle) return;
      }
      this.running = true;
      if (this.config.connections.some(connection => connection.enabled && connection.mode !== 'webhook'))
        this.schedule(0);
    })().finally(() => {
      this.startup = undefined;
    });
    return this.startup;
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
        .map(connection =>
          this.store.workerHealth.process(
            'polling',
            connection.id,
            async () => ({ state: await this.store.pollSchedule(connection, pollQuotaIdentity(connection)) }),
            async ({ state }) => ({ connection, state }),
          ),
        ),
    );
    const ready = schedules.filter(schedule => schedule !== undefined);
    ready.sort(
      (left, right) =>
        Math.max(left.state?.nextDue || 0, left.state?.retryAt || 0) -
        Math.max(right.state?.nextDue || 0, right.state?.retryAt || 0),
    );
    let nextWake = Date.now() + 1000;
    for (const { connection, state } of ready) {
      if (!this.running) return 1000;
      if (state?.paused) continue;
      const due = Math.max(state?.nextDue || 0, state?.retryAt || 0, state?.leaseUntil || 0, state?.quotaRetryAt || 0);
      if (due > Date.now()) {
        nextWake = Math.min(nextWake, due);
        continue;
      }
      let claim: PollClaim | undefined;
      try {
        claim = await this.store.claimPoll(connection, this.owner, pollQuotaIdentity(connection));
      } catch {
        // The failed connection can retry in a later turn.
        continue;
      }
      if (!claim) continue;
      if (!this.running) {
        await this.store.releasePoll(claim);
        return 1000;
      }
      this.claim = claim;
      this.abort = new AbortController();
      const settings = connection.polling!;
      const deadline = Date.now() + settings.timeoutMs;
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
          deadline,
        });
        if (!this.abort.signal.aborted && this.running)
          await this.store.completePoll(claim, page.signals, page.nextCursor, page.retainedFrom, page.quotaRetryAt);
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

  stop(): Promise<void> {
    this.restartRequested = false;
    if (!this.stopping) {
      this.stopping = this.stopCurrentRun().finally(() => {
        this.stopping = undefined;
      });
    }
    return this.stopping;
  }

  private async stopCurrentRun() {
    this.lifecycle++;
    this.running = false;
    clearTimeout(this.timer);
    this.abort?.abort();
    await this.startup?.catch(() => {});
    await this.inFlight;
    if (this.claim) await this.store.releasePoll(this.claim);
  }
}
