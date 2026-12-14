import type { FactoryStorageOps } from '@mastra/core/storage';

export const queueTables = ['observability_pretriage', 'observability_handoffs'];
export const bindingTable = 'observability_card_bindings';
export const issueActionTable = 'observability_issue_actions';
export const queueIndexTable = 'observability_queue_index';
export const legacyIndexTableCount = queueTables.length + 1;
export const indexTables = [...queueTables, bindingTable, issueActionTable];
export const issueActionIndexVersion = 3;
export const claimPageSize = 32;
export type QueueIndex = {
  mode: 'compatibility' | 'reconciling' | 'indexed';
  version?: 2 | typeof issueActionIndexVersion;
  legacyReadersIndexed?: boolean;
  table: number;
  cursor?: string;
  complete: boolean;
  checked: number;
  repaired: number;
};
// Before checkpoints existed, writers stored only JSON. An empty connection
// has nothing to backfill and can use every index immediately.
export async function initialQueueIndex(ops: FactoryStorageOps, connection: string): Promise<QueueIndex> {
  const counters = { version: issueActionIndexVersion, checked: 0, repaired: 0 } as const;
  for (const table of indexTables) {
    if (await ops.findOne(table, { connection }))
      return { ...counters, mode: 'compatibility', table: 0, complete: false };
  }
  return { ...counters, mode: 'indexed', table: indexTables.length, complete: true };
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
