import type { FactoryStorageOps } from '@mastra/core/storage';
import {
  bindingTable,
  indexTables,
  issueActionIndexVersion,
  issueActionTable,
  legacyIndexTableCount,
  queueIndexTable,
  queueTables,
  type QueueIndex,
} from '../../../core/contracts/queue-index-contracts.ts';

export const claimPageSize = 32;
export function initialQueueIndex(): QueueIndex {
  return {
    version: issueActionIndexVersion,
    mode: 'compatibility',
    table: 0,
    complete: false,
    checked: 0,
    repaired: 0,
  };
}

// The previous release could index an empty connection without retiring old
// writers. An explicit reconciliation can also be empty, so persist its confirmation.
export function previouslyAutoIndexed(state: QueueIndex) {
  return (
    state.mode === 'indexed' &&
    issueActionCheckpointComplete(state) &&
    state.checked === 0 &&
    state.writersMaintained !== true
  );
}

export function queueReadersIndexed(state?: QueueIndex) {
  return (
    state?.mode === 'indexed' ||
    (state?.legacyReadersIndexed === true && (state.mode === 'reconciling' || state.table >= legacyIndexTableCount))
  );
}

export function issueActionCheckpointComplete(state?: QueueIndex) {
  return state?.version === issueActionIndexVersion && state.complete && state.table === indexTables.length;
}

export async function issueActionsIndexed(ops: FactoryStorageOps, connection: string) {
  const state = (await ops.findOne<{ data: QueueIndex }>(queueIndexTable, { id: connection }))?.data;
  return (
    state?.mode === 'indexed' && state.complete && state.table === indexTables.length && state.version !== undefined
  );
}

export function indexColumns(table: string, data: unknown): Record<string, unknown> {
  const value = data as Record<string, unknown>;
  if (queueTables.includes(table))
    return {
      runnable: value.status === 'pending' || value.status === 'running',
      readyAt: Math.max(Number(value.due) || 0, Number(value.leaseUntil) || 0),
    };
  if (table === bindingTable) return { cardId: value.cardId || null };
  if (table === issueActionTable)
    return {
      incident: value.incidentId || null,
      runnable: value.status === 'pending',
      readyAt: Math.max(Number(value.due) || 0, Number(value.leaseUntil) || 0),
    };
  return {};
}

/** Every transactional writer, including replay and reconciliation, maintains the
 * projection next to the authoritative JSON. Old binaries leave JSON available
 * for rollback; the explicit reconciliation gate controls the reader switch. */
export function maintainingOps(ops: FactoryStorageOps): FactoryStorageOps {
  const project = <T extends Record<string, unknown>>(table: string, row: T): T =>
    row.data ? { ...row, ...indexColumns(table, row.data) } : row;
  return {
    findOne: ops.findOne.bind(ops),
    findMany: ops.findMany.bind(ops),
    ...(ops.count ? { count: ops.count.bind(ops) } : {}),
    insertOne: (table, row) => ops.insertOne(table, project(table, row)),
    upsertOne: (table, keys, row) => ops.upsertOne(table, keys, project(table, row)),
    updateMany: (table, where, set) => ops.updateMany(table, where, project(table, set)),
    deleteMany: ops.deleteMany.bind(ops),
    updateAtomic: (table, where, update) =>
      ops.updateAtomic(table, where, async row => {
        const set = await update(row);
        return set ? project(table, set) : null;
      }),
  };
}
