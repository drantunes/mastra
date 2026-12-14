import { type FactoryStorageOps, UniqueViolationError } from '@mastra/core/storage';
import { randomUUID } from 'node:crypto';
import { pollProgressTable, tables } from '../../../core/contracts/intake-collection-contracts.ts';
import type { Guard, Row } from '../../../core/contracts/intake-storage-contracts.ts';
import type { Connection } from '../../../core/contracts/observability-config-contracts.ts';
import type { PollClaim, PollProgress, PollState, Quota } from '../../../core/contracts/polling-contracts.ts';
import type { Signal } from '../../../core/contracts/signal-contracts.ts';
import {
  configurationIdentity,
  identity,
  pollCompatibility,
  pollQuotaIdentity,
} from '../../../helpers/observability-identity.ts';
import { safeSignal } from '../../../helpers/safe-signal.ts';
import type { IntakeStorage } from '../storage.ts';
import { readTerminalEntry, receiveInTransaction } from './incident-receipts.ts';

export function releasePollLease(state: PollState): void {
  state.owner = undefined;
  state.token = undefined;
  state.leaseUntil = 0;
  state.claimRevision = undefined;
}

export async function initializePoll(ops: FactoryStorageOps, connection: Connection, changed: boolean) {
  const id = connection.id;
  const active = (await ops.findOne<Row<PollProgress>>(tables.polls, { id }))?.data;
  if (connection.mode === 'webhook') {
    if (active && changed) {
      releasePollLease(active);
      await ops.updateMany(tables.polls, { id }, { data: active });
    }
    return;
  }
  const keys = pollCompatibility(connection);
  if (
    !changed &&
    active?.scope === keys.scope &&
    active.cursorKey === keys.cursorKey &&
    active.retryKey === keys.retryKey &&
    active.interval === keys.interval
  )
    return;
  let progress = active;
  if (active?.scope !== keys.scope && (!active || active.scope || changed)) {
    if (active?.scope) {
      releasePollLease(active);
      await ops.upsertOne(pollProgressTable, ['id'], {
        id: identity(id, active.scope),
        connection: id,
        data: active,
      });
    }
    const archiveId = identity(id, keys.scope);
    progress = (await ops.findOne<Row<PollProgress>>(pollProgressTable, { id: archiveId }))?.data;
    if (progress) await ops.deleteMany(pollProgressTable, { id: archiveId });
  }
  progress ??= {
    nextDue: 0,
    retryAt: 0,
    attempts: 0,
    leaseUntil: 0,
    pages: 0,
    backlog: false,
    health: 'configured',
  };
  if (changed) releasePollLease(progress);
  if (
    progress.interval !== undefined &&
    progress.interval !== keys.interval &&
    progress.nextDue > 0 &&
    !progress.backlog &&
    !progress.windowEnd
  ) {
    // An idle deadline is the last completion time plus the saved interval.
    progress.nextDue = Math.max(0, progress.nextDue - progress.interval + keys.interval);
  }
  if (progress.cursor && progress.cursorKey && progress.cursorKey !== keys.cursorKey) {
    progress.cursor = undefined;
    progress.pages = 0;
  }
  if (progress.retryKey && progress.retryKey !== keys.retryKey) {
    progress.retryAt = 0;
    progress.attempts = 0;
    progress.quota = undefined;
    progress.health = 'configured';
  }
  await ops.upsertOne(tables.polls, ['id'], { id, connection: id, data: { ...progress, ...keys } });
}

export async function pollSchedule(
  store: IntakeStorage,
  connection: Connection,
  quota?: string,
): Promise<PollState | undefined> {
  const state = (await store.storage.ops.findOne<Row<PollState>>(tables.polls, { id: connection.id }))?.data;
  if (state) {
    const guard = (await store.storage.ops.findOne<Row<Guard>>(tables.guards, { id: connection.id }))?.data;
    state.paused = guard?.paused || guard?.configuration !== configurationIdentity(connection);
    const quotaId = quota || state.quota || (connection.polling && pollQuotaIdentity(connection));
    if (quotaId)
      state.quotaRetryAt = (await store.storage.ops.findOne<Row<Quota>>(tables.quotas, { id: quotaId }))?.data.retryAt;
  }
  return state;
}

export async function ensurePollQuota(store: IntakeStorage, quota: string): Promise<void> {
  try {
    await store.storage.ops.insertOne(tables.quotas, {
      id: quota,
      connection: quota,
      data: { retryAt: 0, revision: 0 },
    });
  } catch (error) {
    if (!(error instanceof UniqueViolationError)) throw error;
  }
}

export async function claimPoll(
  store: IntakeStorage,
  connection: Connection,
  owner: string,
  quota: string,
): Promise<PollClaim | undefined> {
  return store.transaction(connection.id, async (ops, guard) => {
    if (
      !connection.enabled ||
      connection.mode === 'webhook' ||
      guard.paused ||
      guard.configuration !== configurationIdentity(connection)
    )
      return;
    // This shared row serializes quota checks across connections and replicas.
    const budget = await ops.updateAtomic<Row<Quota>>(tables.quotas, { id: quota }, row => ({
      data: { ...row.data, revision: row.data.revision + 1 },
    }));
    if (!budget) throw new Error('Provider quota unavailable');
    const state = (await ops.findOne<Row<PollState>>(tables.polls, { id: connection.id }))!.data;
    const now = Date.now();
    if (Math.max(state.nextDue, state.retryAt, state.leaseUntil, budget?.data.retryAt || 0) > now) return;
    const settings = connection.polling!;
    if (settings.overlapMs >= settings.lookbackMs) throw new Error('Overlap must be smaller than lookback');
    state.claimRevision = guard.revision;
    state.quota = quota;
    state.owner = owner;
    state.token = randomUUID();
    state.leaseUntil = now + settings.leaseMs;
    if (!state.windowEnd) {
      state.catchUpThrough ??= new Date(now).toISOString();
      const start = state.watermark ? Date.parse(state.watermark) - settings.overlapMs : now - settings.lookbackMs;
      state.windowStart = new Date(start).toISOString();
      state.windowEnd = new Date(Math.min(Date.parse(state.catchUpThrough), start + settings.lookbackMs)).toISOString();
      state.pages = 0;
    }
    await ops.updateMany(tables.polls, { id: connection.id }, { data: state });
    return { connection, state, quota };
  });
}

async function currentPoll(ops: FactoryStorageOps, guard: Guard, claim: PollClaim): Promise<PollState | undefined> {
  if (guard.paused || guard.configuration !== configurationIdentity(claim.connection)) return;
  const state = (await ops.findOne<Row<PollState>>(tables.polls, { id: claim.connection.id }))?.data;
  if (!state || state.token !== claim.state.token || state.leaseUntil <= Date.now()) return;
  return state;
}

export async function completePoll(
  store: IntakeStorage,
  claim: PollClaim,
  signals: Signal[],
  nextCursor?: string,
  retainedFrom?: string,
  quotaRetryAt?: number,
): Promise<boolean> {
  const { connection } = claim;
  if (signals.length > connection.polling!.pageSize || (nextCursor && nextCursor.length > 500))
    throw new Error('Invalid bounded page');
  const observations = await Promise.all(
    signals.map(async value => {
      const signal = safeSignal(value);
      if (!connection.projects.includes(signal.project)) throw new Error('Unauthorized poll project');
      return { signal, terminalEntry: await readTerminalEntry(store, connection, connection.provider, signal) };
    }),
  );
  return store.transaction(connection.id, async (ops, guard) => {
    const state = await currentPoll(ops, guard, claim);
    if (!state) {
      if (quotaRetryAt !== undefined) await deferPollQuota(ops, claim.quota, quotaRetryAt);
      return false;
    }
    if (nextCursor && nextCursor === state.cursor) throw new Error('Invalid bounded page');
    for (const { signal, terminalEntry } of observations) {
      await receiveInTransaction(
        store,
        ops,
        guard,
        claim.connection,
        claim.connection.provider,
        `poll:${identity(
          signal.project,
          signal.kind,
          signal.incidentId,
          signal.occurrenceId,
          ...(connection.policy.environments.length > 1 ? [signal.environment] : []),
        )}`,
        signal,
        terminalEntry,
        claim.state.claimRevision,
      );
    }
    if (state.leaseUntil <= Date.now()) throw new Error('Poll lease expired before page commit');
    if (retainedFrom) {
      const cutoff = Date.parse(retainedFrom);
      if (!Number.isFinite(cutoff)) throw new Error('Invalid provider retention boundary');
      const start = state.windowStart!;
      const end = new Date(Math.min(cutoff, Date.parse(state.windowEnd!))).toISOString();
      if (end > start) {
        const previous = state.lastRetentionGap;
        state.lastRetentionGap = {
          start: previous && previous.end >= start ? previous.start : start,
          end: previous && previous.end > end ? previous.end : end,
          reason: 'provider_retention',
        };
      }
    }
    if (quotaRetryAt !== undefined) await deferPollQuota(ops, claim.quota, quotaRetryAt);
    state.pages++;
    state.cursor = nextCursor;
    state.backlog = Boolean(nextCursor);
    state.attempts = 0;
    state.retryAt = 0;
    state.health = 'healthy';
    releasePollLease(state);
    if (!nextCursor) {
      state.watermark = state.windowEnd;
      state.backlog = Boolean(state.catchUpThrough && state.watermark! < state.catchUpThrough);
      if (!state.backlog) state.catchUpThrough = undefined;
      state.windowStart = undefined;
      state.windowEnd = undefined;
    }
    state.nextDue = state.backlog ? Date.now() : Date.now() + claim.connection.polling!.interval;
    await ops.updateMany(tables.polls, { id: claim.connection.id }, { data: state });
    return true;
  });
}

export async function failPoll(
  store: IntakeStorage,
  claim: PollClaim,
  health: PollState['health'],
  retryAt?: number,
): Promise<void> {
  await store.transaction(claim.connection.id, async (ops, guard) => {
    const state = await currentPoll(ops, guard, claim);
    if (!state) {
      // The quota belongs to the original caller, even after a lease takeover.
      if (health === 'throttled' && retryAt !== undefined) await deferPollQuota(ops, claim.quota, retryAt);
      return;
    }
    state.attempts++;
    const backoff = Math.min(1000 * 2 ** Math.min(state.attempts - 1, 12), 3600000);
    state.retryAt = retryAt ?? Date.now() + Math.ceil(backoff / 2 + (Math.random() * backoff) / 2);
    if (health === 'expired') {
      state.cursor = undefined;
      state.pages = 0;
      state.backlog = true;
    }
    state.health = health;
    releasePollLease(state);
    if (health === 'throttled') await deferPollQuota(ops, claim.quota, state.retryAt);
    await ops.updateMany(tables.polls, { id: claim.connection.id }, { data: state });
  });
}

async function deferPollQuota(ops: FactoryStorageOps, id: string, retryAt: number) {
  const quota = await ops.updateAtomic<Row<Quota>>(tables.quotas, { id }, row => ({
    data: { retryAt: Math.max(retryAt, row.data.retryAt), revision: row.data.revision + 1 },
  }));
  if (!quota) throw new Error('Provider quota unavailable');
}

export async function releasePoll(store: IntakeStorage, claim: PollClaim): Promise<void> {
  await store.transaction(claim.connection.id, async (ops, guard) => {
    const state = await currentPoll(ops, guard, claim);
    if (!state) return;
    releasePollLease(state);
    await ops.updateMany(tables.polls, { id: claim.connection.id }, { data: state });
  });
}
