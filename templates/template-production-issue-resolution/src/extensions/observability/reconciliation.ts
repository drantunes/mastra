import { randomUUID } from 'node:crypto';
import { MastraWorker } from '@mastra/core/worker';
import type { FactoryStorageOps } from '@mastra/core/storage';
import type { IntegrationContext } from '@mastra/factory';
import type { Connection, ObservabilityConfiguration } from '../../core/observability.ts';
import { ProviderReadError, type ProviderAdapter, type IssueState } from './contracts.ts';
import { identity, configurationIdentity, IntakeStorage, tables, type Incident } from './storage.ts';
import { claimPageSize, issueActionCheckpointComplete, issueActionsIndexed, type QueueIndex } from './queue-index.ts';

export type DispositionMember = { incidentId: string; cardId: string; version: number };
export type FinalDisposition = {
  id: string;
  ingressId: string;
  orgId: string;
  factoryProjectId: string;
  cardId: string;
  revision: number;
  disposition: 'resolved' | 'no_remediation';
  rationale: string;
  actor: string;
  createdAt: string;
  members: DispositionMember[];
};
export type IssueAction = {
  id: string;
  decisionId: string;
  incidentId: string;
  version: number;
  cardId: string;
  issueId: string;
  project: string;
  requested: 'resolved' | 'ignored';
  baseline: Pick<Incident['signal'], 'observedAt' | 'count' | 'issueCount' | 'occurrenceId'> & {
    countMode?: Incident['signal']['countMode'];
    eventCountLowerBound?: number;
  };
  status: 'pending' | 'confirmed' | 'blocked' | 'retired';
  reason: string;
  observed?: IssueState;
  writeStartedAt?: string;
  writeBaselineIssueCount?: number;
  attempts: number;
  due: number;
  leaseUntil: number;
  token?: string;
  history: { at: string; outcome: string }[];
};
type Row<T> = Record<string, unknown> & { id: string; connection: string; data: T };
export async function disposition(store: IntakeStorage, id: string) {
  return (await store.storage.ops.findOne<Row<FinalDisposition>>(tables.dispositions, { id }))?.data;
}
export function actionCurrent(incident: Incident | undefined, action: IssueAction) {
  return Boolean(
    incident &&
    !incident.reconcile &&
    incident.version === action.version &&
    incident.signal.references.some(ref => ref.kind === 'issue' && ref.id === action.issueId),
  );
}
async function incidentIssueActions(ops: FactoryStorageOps, connection: string, incidentId: string) {
  const indexed = await issueActionsIndexed(ops, connection);
  const rows = await ops.findMany<Row<IssueAction>>(tables.issueActions, {
    connection,
    ...(indexed ? { incident: incidentId } : {}),
  });
  return rows.filter(row => row.data.incidentId === incidentId);
}
function exactIssueCount(action: IssueAction, provider: string) {
  return (
    action.writeBaselineIssueCount ??
    action.baseline.issueCount ??
    (provider === 'sentry' ? undefined : action.baseline.count)
  );
}
export async function observeIssueActions(
  ops: FactoryStorageOps,
  connection: string,
  incidentId: string,
  provider: string,
  signal: Incident['signal'],
  statusOnly: boolean,
  newOccurrence: boolean,
  incident: Incident | undefined,
) {
  const rows = await incidentIssueActions(ops, connection, incidentId);
  let confirmation = false;
  let recurrence = false;
  for (const row of rows) {
    const action = row.data;
    if (['retired', 'blocked'].includes(action.status)) continue;
    const baseline = action.baseline;
    const baselineCount = exactIssueCount(action, provider);
    const issueCount = signal.issueCount ?? (provider === 'sentry' ? undefined : signal.count);
    const expectedCount = baselineCount ?? baseline.eventCountLowerBound ?? baseline.count;
    const order = Date.parse(signal.observedAt) - Date.parse(baseline.observedAt);
    const later = order > 0 || (baselineCount !== undefined && issueCount !== undefined && issueCount > baselineCount);
    const requestedStatus =
      signal.status === action.requested && statusOnly && action.attempts > 0 && actionCurrent(incident, action);
    // Poll and webhook snapshots can name the same observation using different scoped counts.
    const sameSnapshot =
      action.status === 'pending' &&
      !action.writeStartedAt &&
      statusOnly &&
      signal.countMode === 'snapshot' &&
      (baseline.countMode === 'snapshot' || baseline.eventCountLowerBound !== undefined) &&
      (issueCount === undefined ||
        (baselineCount === undefined && !baseline.eventCountLowerBound) ||
        issueCount === expectedCount);
    if (
      (signal.status === 'open' &&
        (later || (order === 0 && !sameSnapshot && signal.occurrenceId !== baseline.occurrenceId && newOccurrence))) ||
      (requestedStatus && action.status === 'pending' && action.writeBaselineIssueCount !== undefined && later)
    ) {
      action.status = 'retired';
      recurrence = true;
      action.reason = 'Later recurrence or ambiguous reopening; fresh decision required';
    } else if (
      requestedStatus &&
      issueCount !== undefined &&
      (action.writeBaselineIssueCount === undefined && baseline.eventCountLowerBound === undefined
        ? issueCount <= expectedCount
        : issueCount === expectedCount && issueCount >= (baseline.eventCountLowerBound ?? 0)) &&
      order >= 0
    ) {
      // Status webhooks do not prove archive conditions. Keep pending archival
      // eligible for policy-aware provider readback without changing its version.
      confirmation = true;
      if (action.status === 'confirmed') continue;
      if (action.requested === 'ignored')
        action.reason = 'Provider webhook received; archive policy verification pending';
      else {
        action.status = 'confirmed';
        action.reason = 'Provider webhook acknowledged existing action';
      }
    } else continue;
    action.history.push({ at: new Date().toISOString(), outcome: action.reason });
    await ops.updateMany(tables.issueActions, { id: row.id }, { data: action });
  }
  return { confirmation, recurrence };
}

/** Durable per-issue reconciliation, serialized with intake and newer decisions. */
export class ReconciliationWorker extends MastraWorker {
  readonly name = 'observability-reconciliation';
  private running = false;
  private stopping?: Promise<void>;
  private restartRequested = false;
  private timer?: ReturnType<typeof setTimeout>;
  private inFlight?: Promise<void>;
  private schedulerAbort?: AbortController;
  readonly store: IntakeStorage;
  readonly config: ObservabilityConfiguration;
  readonly registry: Map<string, ProviderAdapter>;
  readonly env: NodeJS.ProcessEnv;
  readonly context: IntegrationContext;
  constructor(
    store: IntakeStorage,
    config: ObservabilityConfiguration,
    registry: Map<string, ProviderAdapter>,
    env: NodeJS.ProcessEnv,
    context: IntegrationContext,
  ) {
    super();
    this.store = store;
    this.config = config;
    this.registry = registry;
    this.env = env;
    this.context = context;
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
    this.running = true;
    this.schedulerAbort = new AbortController();
    this.schedule(this.schedulerAbort.signal);
  }
  private schedule(signal: AbortSignal) {
    this.timer = setTimeout(() => {
      this.inFlight = this.tick(signal)
        .catch(() => {})
        .finally(() => {
          this.inFlight = undefined;
          if (!signal.aborted) this.schedule(signal);
        });
    }, 1000);
    this.timer.unref();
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
    this.running = false;
    clearTimeout(this.timer);
    this.schedulerAbort?.abort();
    await this.inFlight;
  }
  async tick(signal?: AbortSignal) {
    for (const connection of this.config.connections) {
      if (signal?.aborted) return;
      if (!(await this.store.connectionActive(connection))) continue;
      for await (const row of this.dueActions(connection.id)) {
        if (signal?.aborted) return;
        if (row.data.status !== 'pending' || Math.max(row.data.due, row.data.leaseUntil) > Date.now()) continue;
        const decision = await disposition(this.store, row.data.decisionId);
        if (!decision) continue;
        let accepted;
        try {
          accepted = await this.context.runtime?.workItems.getTransitionResultByIngress(
            decision.orgId,
            decision.factoryProjectId,
            decision.ingressId,
          );
        } catch {
          // A failed lookup cannot authorize dispatch. Continue with unrelated ingresses.
          continue;
        }
        if (signal?.aborted) return;
        if (!accepted) continue;
        if (
          accepted.status !== 'accepted' ||
          accepted.itemId !== decision.cardId ||
          accepted.revision !== decision.revision ||
          accepted.stage !== (decision.disposition === 'resolved' ? 'resolved' : 'archived')
        ) {
          await this.store.transaction(connection.id, async ops => {
            const current = (await ops.findOne<Row<IssueAction>>(tables.issueActions, { id: row.id }))?.data;
            if (current?.status === 'pending')
              await ops.updateMany(
                tables.issueActions,
                { id: row.id },
                { data: { ...current, status: 'blocked', reason: 'Factory final transition was not accepted' } },
              );
          });
          continue;
        }
        const token = randomUUID();
        const claimed = await this.store.transaction(connection.id, async ops => {
          const current = (await ops.findOne<Row<IssueAction>>(tables.issueActions, { id: row.id }))?.data;
          if (
            signal?.aborted ||
            !current ||
            current.status !== 'pending' ||
            Math.max(current.due, current.leaseUntil) > Date.now()
          )
            return false;
          await ops.updateMany(
            tables.issueActions,
            { id: row.id },
            { data: { ...current, token, leaseUntil: Date.now() + 60000, attempts: current.attempts + 1 } },
          );
          return true;
        });
        if (claimed) await this.reconcile(connection, row.id, token);
      }
    }
  }
  private async *dueActions(connection: string) {
    // Check the reader version and page together so rollback and activation
    // cannot change visibility between the checkpoint and the selection.
    let cursor: string | undefined;
    let indexedCursor: [number, string] | undefined;
    const now = Date.now();
    for (;;) {
      const page: { indexed: boolean; rows: (Row<IssueAction> & { readyAt: number })[] } = await this.store.transaction(
        connection,
        async ops => {
          const state = (await ops.findOne<Row<QueueIndex>>(tables.queueIndex, { id: connection }))?.data;
          const indexed = state?.mode === 'indexed' && issueActionCheckpointComplete(state);
          const rows = await ops.findMany<Row<IssueAction> & { readyAt: number }>(
            tables.issueActions,
            indexed ? { connection, runnable: true } : { connection },
            indexed
              ? {
                  orderBy: [
                    ['readyAt', 'asc'],
                    ['id', 'asc'],
                  ],
                  limit: claimPageSize,
                  ...(indexedCursor ? { cursor: { values: indexedCursor } } : {}),
                }
              : { orderBy: [['id', 'asc']], limit: claimPageSize, ...(cursor ? { cursor: { values: [cursor] } } : {}) },
          );
          return { indexed, rows };
        },
      );
      if (page.indexed) {
        for (const row of page.rows) {
          if (row.readyAt > now) return;
          yield row;
        }
        const last = page.rows.at(-1);
        if (last) indexedCursor = [last.readyAt, last.id];
        cursor = undefined;
      } else {
        yield* page.rows;
        cursor = page.rows.at(-1)?.id;
        indexedCursor = undefined;
      }
      if (page.rows.length < claimPageSize) return;
    }
  }
  private async reconcile(connection: Connection, id: string, token: string) {
    let action = (await this.store.storage.ops.findOne<Row<IssueAction>>(tables.issueActions, { id }))?.data;
    if (!action || action.token !== token || action.status !== 'pending') return;
    const policy = connection.reconciliation;
    const adapter = this.registry.get(connection.provider);
    const save = async (status: IssueAction['status'], reason: string, due = 0, clearWrite = false) => {
      await this.store.transaction(connection.id, async ops => {
        const current = (await ops.findOne<Row<IssueAction>>(tables.issueActions, { id }))?.data;
        if (!current || current.token !== token || current.status !== 'pending') return;
        await ops.updateMany(
          tables.issueActions,
          { id },
          {
            data: {
              ...current,
              status,
              reason,
              due,
              leaseUntil: 0,
              observed: action!.observed,
              ...(clearWrite ? { writeStartedAt: undefined, writeBaselineIssueCount: undefined } : {}),
              history: [...current.history, { at: new Date().toISOString(), outcome: reason }],
            },
          },
        );
      });
    };
    // Only a durable accepted newer transition can supersede an older decision.
    const newerDisposition = async (ops: FactoryStorageOps, includeUnsettled = false) => {
      const all = await incidentIssueActions(ops, connection.id, action!.incidentId);
      const original = (await ops.findOne<Row<FinalDisposition>>(tables.dispositions, { id: action!.decisionId }))
        ?.data;
      if (!original) return false;
      for (const row of all) {
        if (row.id === id) continue;
        const newer = (await ops.findOne<Row<FinalDisposition>>(tables.dispositions, { id: row.data.decisionId }))
          ?.data;
        // Both decisions belong to this card; native accepted revision orders
        // decisions even when their timestamps are identical.
        if (!newer || newer.cardId !== original.cardId || newer.revision <= original.revision) continue;
        const accepted = await this.context.runtime?.workItems.getTransitionResultByIngress(
          newer.orgId,
          newer.factoryProjectId,
          newer.ingressId,
        );
        if (
          accepted?.status === 'accepted' &&
          accepted.itemId === newer.cardId &&
          accepted.revision === newer.revision &&
          accepted.stage === (newer.disposition === 'resolved' ? 'resolved' : 'archived')
        )
          return 'accepted';
        if (!accepted && includeUnsettled && row.data.status === 'pending') return 'unsettled';
      }
    };
    const current = async (provedIssueCount?: number) => {
      if (await this.store.transaction(connection.id, ops => newerDisposition(ops))) {
        await save('retired', 'Superseding accepted decision');
        return false;
      }
      return this.store.transaction(connection.id, async (ops, guard) => {
        const latest = (await ops.findOne<Row<IssueAction>>(tables.issueActions, { id }))?.data;
        if (!latest || latest.token !== token || latest.status !== 'pending') return false;
        if (guard.paused || guard.configuration !== configurationIdentity(connection)) return false;
        const incident = (await ops.findOne<Row<Incident>>(tables.incidents, { id: latest.incidentId }))?.data;
        if (!actionCurrent(incident, latest)) {
          await ops.updateMany(
            tables.issueActions,
            { id },
            { data: { ...latest, status: 'retired', reason: 'Incident changed or ordering ambiguous', leaseUntil: 0 } },
          );
          return false;
        }
        if (provedIssueCount !== undefined) {
          if (latest.writeStartedAt) return false;
          latest.writeStartedAt = new Date().toISOString();
          latest.writeBaselineIssueCount = provedIssueCount;
          latest.history.push({ at: latest.writeStartedAt, outcome: 'Write reserved after current authority check' });
          await ops.updateMany(tables.issueActions, { id }, { data: latest });
        }
        action = { ...latest, observed: action!.observed };
        return true;
      });
    };
    if (!(await current())) return;
    if (
      !policy ||
      !adapter?.readIssue ||
      !adapter.updateIssue ||
      !adapter.capabilities[action.requested === 'resolved' ? 'resolve' : 'archive'] ||
      !policy[action.requested === 'resolved' ? 'resolve' : 'archive']
    )
      return save('blocked', 'Provider write capability or connection policy unavailable');
    const credential = this.env[policy.writeTokenEnv]?.trim();
    if (!credential) return save('blocked', 'Server-side write credential unavailable');
    const request = () => ({
      origin: policy.origin,
      organization: policy.organization,
      project: action!.project,
      issueId: action!.issueId,
      token: credential,
      signal: AbortSignal.timeout(15000),
    });
    const matches = (state: IssueState) =>
      state.status === action!.requested &&
      (action!.requested !== 'ignored' ||
        (policy.archivePolicy.kind === 'forever'
          ? state.substatus === 'archived_forever'
          : state.substatus === 'archived_until_condition_met' &&
            state.ignoreDuration === policy.archivePolicy.minutes));
    const baseline = action.baseline;
    const observedOrder = (state: IssueState) => Date.parse(state.lastSeen) - Date.parse(baseline.observedAt);
    const later = (state: IssueState) => {
      const exactCount = exactIssueCount(action!, connection.provider);
      return observedOrder(state) > 0 || (exactCount !== undefined && state.count > exactCount);
    };
    const stale = (state: IssueState) => {
      const exactCount = exactIssueCount(action!, connection.provider);
      return observedOrder(state) < 0 || (exactCount !== undefined && state.count < exactCount);
    };
    const retryAt = () => Date.now() + Math.min(300000, 1000 * 2 ** Math.min(action!.attempts, 8));
    let writing = false;
    const priorReservation = Boolean(action.writeStartedAt);
    let dispatchStarted = false;
    try {
      action.observed = await adapter.readIssue(request());
      if (stale(action.observed))
        return save('pending', 'Provider observation is behind the action baseline; retry read', retryAt());
      if (later(action.observed)) return save('retired', 'Provider has a later recurrence');
      if (matches(action.observed)) return save('confirmed', 'Requested provider state verified');
      if (action.writeStartedAt)
        return save('blocked', 'Prior write is ambiguous or issue reopened; fresh decision required');
      if (action.observed.status !== 'open') return save('blocked', 'Provider state changed since decision');
      const eventCount = baseline.eventCountLowerBound;
      const comparableCount = exactIssueCount(action, connection.provider) ?? eventCount ?? baseline.count;
      // Equality to a lower bound accounts for every provider occurrence. Legacy
      // actions retain the comparison used before explicit event evidence.
      if (
        action.observed.count !== comparableCount ||
        (eventCount !== undefined && (observedOrder(action.observed) !== 0 || action.observed.count < eventCount))
      )
        return save('blocked', 'Issue-wide baseline unavailable; fresh observation required');
      if (!(await current(action.observed.count))) return;
      // Persist the reservation first, then hold the connection guard while
      // dispatching. A committed pause or configuration change fences the write.
      let dispatch: Promise<void> | undefined;
      const dispatched = await this.store.transaction(connection.id, async (ops, guard) => {
        if (guard.paused || guard.configuration !== configurationIdentity(connection)) return false;
        const latest = (await ops.findOne<Row<IssueAction>>(tables.issueActions, { id }))?.data;
        if (!latest || latest.token !== token || latest.status !== 'pending' || !latest.writeStartedAt) return false;
        const incident = (await ops.findOne<Row<Incident>>(tables.incidents, { id: latest.incidentId }))?.data;
        if (!actionCurrent(incident, latest)) return false;
        const successor = await newerDisposition(ops, true);
        if (successor) return successor;
        if (!dispatch) {
          // Sentry offers no conditional status write. Recheck the exact count
          // and state under the same connection guard immediately before dispatch.
          action!.observed = await adapter.readIssue!(request());
          if (stale(action!.observed)) return 'stale';
          if (later(action!.observed)) return 'recurrence';
          if (matches(action!.observed)) return 'confirmed';
          if (action!.observed.status !== 'open') return 'changed';
          dispatchStarted = true;
          writing = true;
          dispatch = adapter.updateIssue!(request(), { status: latest.requested, archivePolicy: policy.archivePolicy });
        }
        await dispatch;
        writing = false;
        return true;
      });
      if (dispatched === 'accepted') return save('retired', 'Superseding accepted decision');
      if (dispatched === 'stale')
        return save('pending', 'Provider observation is behind the action baseline. Retry read.', retryAt(), true);
      if (dispatched === 'recurrence') return save('retired', 'Provider has a later recurrence', 0, true);
      if (dispatched === 'confirmed') return save('confirmed', 'Requested provider state verified', 0, true);
      if (dispatched === 'changed') return save('blocked', 'Provider state changed since decision', 0, true);
      if (dispatched !== true && !dispatch)
        return save('pending', 'Provider dispatch deferred by connection or incident change', Date.now() + 1000, true);
      action.observed = await adapter.readIssue(request());
      if (stale(action.observed))
        return save('pending', 'Provider observation is behind the action baseline; retry read', retryAt());
      if (later(action.observed)) return save('retired', 'Provider has a later recurrence');
      if (matches(action.observed)) return save('confirmed', 'Provider write and readback confirmed');
      return save('blocked', 'Write did not confirm requested state or issue reopened; fresh decision required');
    } catch (error) {
      if (error instanceof ProviderReadError && ['denied', 'invalid'].includes(error.status))
        return save('blocked', `Provider ${error.status}`);
      const throttledWrite = writing && error instanceof ProviderReadError && error.status === 'throttled';
      return save(
        'pending',
        error instanceof ProviderReadError && error.status === 'throttled'
          ? 'Provider throttled'
          : 'Ambiguous provider response; read before retry',
        error instanceof ProviderReadError && error.retryAt ? error.retryAt : retryAt(),
        (!priorReservation && !dispatchStarted) || throttledWrite,
      );
    }
  }
}
