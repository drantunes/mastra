import type { FactoryStorage, FactoryStorageOps } from '@mastra/core/storage';
import { setTimeout } from 'node:timers/promises';
import { tables } from '../../core/contracts/intake-collection-contracts.ts';
import type { Guard, Incident, Row, TerminalCardReader } from '../../core/contracts/intake-storage-contracts.ts';
import type { Investigation } from '../../core/contracts/investigation-contracts.ts';
import type { Connection } from '../../core/contracts/observability-config-contracts.ts';
import { configurationIdentity, identity } from '../../helpers/observability-identity.ts';
import {
  buildIntentByTransition,
  buildIntents,
  buildIntentsForConnection,
  deferBuildIntentRecovery,
  recordBuildIntent,
  setBuildIntentTransitionPending,
  settleBuildIntentIfCurrent,
} from './storage/build-intents.ts';
import { bindCard, cardBinding, cardIntent, ownsCard } from './storage/card-bindings.ts';
import { pause, replay } from './storage/connection-control.ts';
import { detail, snapshot, summary } from './storage/connection-diagnostics.ts';
import { claimHandoff, currentHandoff, finishHandoff, handoff } from './storage/handoff-queue.ts';
import { receive } from './storage/incident-receipts.ts';
import { initializeConnections } from './storage/initialize-connections.ts';
import {
  claimPoll,
  completePoll,
  ensurePollQuota,
  failPoll,
  pollSchedule,
  releasePoll,
} from './storage/polling-state.ts';
import { maintainingOps } from './storage/queue-index.ts';
import { queueMigration } from './storage/queue-migration.ts';
import { claim, finish, releaseTask } from './storage/triage-tasks.ts';
import { WorkerHealth } from './workers/worker-health.ts';

function transactionContended(error: unknown): boolean {
  // Retry only explicit transaction-abort/lock codes. A failed rollback or an
  // uncertain connection/commit result must propagate to the provider as 503.
  for (let depth = 0; depth < 5 && typeof error === 'object' && error !== null; depth++) {
    if (error instanceof AggregateError) return false;
    const { code, cause } = error as { code?: unknown; cause?: unknown };
    if (
      code === '40001' ||
      code === '40P01' ||
      (typeof code === 'string' && /^(SQLITE_BUSY|SQLITE_LOCKED)(_|$)/.test(code))
    )
      return true;
    error = cause;
  }
  return false;
}

/** Keep one transaction boundary for webhook receipts, polling and worker updates. */
export class IntakeStorage {
  readonly workerHealth = new WorkerHealth();
  readonly storage: FactoryStorage;
  readonly terminalCardEntry?: TerminalCardReader;
  constructor(storage: FactoryStorage, terminalCardEntry?: TerminalCardReader) {
    this.storage = storage;
    this.terminalCardEntry = terminalCardEntry;
  }

  async transaction<T>(connection: string, fn: (ops: FactoryStorageOps, guard: Guard) => Promise<T>): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      try {
        return await this.storage.withTransaction(
          async ops => {
            const row = await ops.updateAtomic<Row<Guard>>(tables.guards, { id: connection }, row => ({
              data: { ...row.data, revision: row.data.revision + 1 },
            }));
            if (!row) throw new Error('Connection guard unavailable');
            return fn(maintainingOps(ops), row.data);
          },
          { isolationLevel: 'serializable' },
        );
      } catch (error) {
        if (attempt >= 7 || !transactionContended(error)) throw error;
        // The PostgreSQL adapter's three immediate attempts can all see stale
        // snapshots in one burst. Start a fresh transaction after bounded jitter
        // so independent replicas make progress without process-local locking.
        const backoff = Math.min(10 * 2 ** attempt, 250);
        await setTimeout(backoff / 2 + (Math.random() * backoff) / 2);
      }
    }
  }

  // Bind each operation to this store so every caller shares its transaction guard.
  // Connection setup and incoming signals
  init = initializeConnections.bind(null, this);
  receive = receive.bind(null, this);

  // Polling leases and quotas
  pollSchedule = pollSchedule.bind(null, this);
  ensurePollQuota = ensurePollQuota.bind(null, this);
  claimPoll = claimPoll.bind(null, this);
  completePoll = completePoll.bind(null, this);
  failPoll = failPoll.bind(null, this);
  releasePoll = releasePoll.bind(null, this);

  // Pre-triage tasks
  claim = claim.bind(null, this);
  releaseTask = releaseTask.bind(null, this);
  finish = finish.bind(null, this);

  // Human approval and recovery
  recordBuildIntent = recordBuildIntent.bind(null, this);
  buildIntents = buildIntents.bind(null, this);
  buildIntentByTransition = buildIntentByTransition.bind(null, this);
  buildIntentsForConnection = buildIntentsForConnection.bind(null, this);
  deferBuildIntentRecovery = deferBuildIntentRecovery.bind(null, this);
  setBuildIntentTransitionPending = setBuildIntentTransitionPending.bind(null, this);
  settleBuildIntentIfCurrent = settleBuildIntentIfCurrent.bind(null, this);

  // Factory card bindings and handoffs
  cardIntent = cardIntent.bind(null, this);
  ownsCard = ownsCard.bind(null, this);
  bindCard = bindCard.bind(null, this);
  cardBinding = cardBinding.bind(null, this);
  handoff = handoff.bind(null, this);
  claimHandoff = claimHandoff.bind(null, this);
  currentHandoff = currentHandoff.bind(null, this);
  finishHandoff = finishHandoff.bind(null, this);

  // Queue maintenance and diagnostics
  queueMigration = queueMigration.bind(null, this);
  summary = summary.bind(null, this);
  detail = detail.bind(null, this);
  snapshot = snapshot.bind(null, this);

  // Operator controls
  pause = pause.bind(null, this);
  replay = replay.bind(null, this);

  async connectionActive(connection: Connection): Promise<boolean> {
    const guard = (await this.storage.ops.findOne<Row<Guard>>(tables.guards, { id: connection.id }))?.data;
    return Boolean(
      connection.enabled && guard && !guard.paused && guard.configuration === configurationIdentity(connection),
    );
  }

  async incident(id: string): Promise<Incident | undefined> {
    return (await this.storage.ops.findOne<Row<Incident>>(tables.incidents, { id }))?.data;
  }

  async investigation(id: string): Promise<Investigation | undefined> {
    return (await this.storage.ops.findOne<Row<Investigation>>(tables.investigations, { id }))?.data;
  }

  async updateInvestigation<T>(
    connection: Connection,
    incidentId: string,
    expectedVersion: number | 'incident-lifetime',
    update: (
      current: Investigation | undefined,
    ) => Promise<{ value: Investigation; result: T }> | { value: Investigation; result: T },
  ): Promise<T> {
    return this.transaction(connection.id, async (ops, guard) => {
      if (guard.paused || guard.configuration !== configurationIdentity(connection))
        throw new Error('Investigation configuration unavailable');
      if (expectedVersion !== 'incident-lifetime') {
        const incident = await ops.findOne<Row<Incident>>(tables.incidents, {
          id: incidentId,
          connection: connection.id,
        });
        if (incident?.data.version !== expectedVersion)
          throw new Error('Incident version changed. Read the current evidence and retry.');
      }
      const current = (await ops.findOne<Row<Investigation>>(tables.investigations, { id: incidentId }))?.data;
      const { value, result } = await update(current);
      if (current?.findings && value.version > current.version)
        await ops.upsertOne(tables.investigationHistory, ['id'], {
          id: identity(incidentId, String(current.version)),
          connection: connection.id,
          data: current,
        });
      // External creation belongs to the incident lifetime, not an evidence
      // version. Never forget an uncertain write or regress a known reference.
      if (current?.issue) {
        if (value.issue && value.issue.marker !== current.issue.marker)
          throw new Error('Incident issue intent cannot change');
        if (
          current.issue.status === 'complete' &&
          value.issue?.status === 'complete' &&
          value.issue.url !== current.issue.url
        )
          throw new Error('Confirmed incident issue reference cannot change');
        value.issue = current.issue.status === 'complete' ? current.issue : value.issue || current.issue;
        if (current.issue.status === 'ambiguous' && value.issue.status === 'intent') value.issue.status = 'ambiguous';
      }
      await ops.upsertOne(tables.investigations, ['id'], { id: incidentId, connection: connection.id, data: value });
      return result;
    });
  }
}
