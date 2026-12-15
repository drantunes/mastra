import type { FactoryStorageOps } from '@mastra/core/storage';
import { tables } from '../../../core/contracts/intake-collection-contracts.ts';
import type { Row } from '../../../core/contracts/intake-storage-contracts.ts';
import {
  indexTables,
  issueActionIndexVersion,
  legacyIndexTableCount,
  type QueueIndex,
} from '../../../core/contracts/queue-index-contracts.ts';
import type { IntakeStorage } from '../storage.ts';
import { claimPageSize, indexColumns, issueActionCheckpointComplete, queueReadersIndexed } from './queue-index.ts';

export class QueueMigrationConflict extends Error {}
export async function candidates<T>(ops: FactoryStorageOps, table: string, connection: string): Promise<Row<T>[]> {
  const index = (await ops.findOne<Row<QueueIndex>>(tables.queueIndex, { id: connection }))?.data;
  if (!queueReadersIndexed(index)) return ops.findMany<Row<T>>(table, { connection }, { orderBy: [['id', 'asc']] });
  const rows = await ops.findMany<Row<T> & { readyAt: number }>(
    table,
    { connection, runnable: true },
    {
      orderBy: [
        ['readyAt', 'asc'],
        ['id', 'asc'],
      ],
      limit: claimPageSize,
    },
  );
  return rows.filter(row => row.readyAt <= Date.now());
}

/** Stop old writers before starting this final sweep. New writers may keep
 * running: each page shares the connection guard and every write projects JSON. */
export async function queueMigration(
  store: IntakeStorage,
  connection: string,
  action: 'status' | 'backfill' | 'reconcile' | 'activate' | 'rollback',
  limit = 100,
  writersMaintained = false,
) {
  if (!Number.isInteger(limit) || limit < 1 || limit > 250) throw new Error('Invalid migration page size');
  return store.transaction(connection, async ops => {
    const state = (await ops.findOne<Row<QueueIndex>>(tables.queueIndex, { id: connection }))!.data;
    if (action === 'status') return state;
    if (action === 'reconcile' && !writersMaintained)
      throw new QueueMigrationConflict('Confirm all active writers maintain the index');
    if (action === 'rollback' || action === 'reconcile') {
      Object.assign(state, {
        mode: action === 'rollback' ? 'compatibility' : 'reconciling',
        version: issueActionIndexVersion,
        writersMaintained: action === 'reconcile',
        legacyReadersIndexed: action === 'reconcile' && queueReadersIndexed(state),
        table: 0,
        cursor: undefined,
        complete: false,
        checked: 0,
        repaired: 0,
      });
    } else if (action === 'activate') {
      if (!issueActionCheckpointComplete(state) || state.mode === 'compatibility')
        throw new QueueMigrationConflict('Final reconciliation required after retiring old writers before activation');
      if (state.mode === 'indexed') return state;
      state.mode = 'indexed';
      delete state.legacyReadersIndexed;
    } else {
      if (state.version !== issueActionIndexVersion || (state.complete && !issueActionCheckpointComplete(state))) {
        // Earlier checkpoints covered task, handoff and binding projections.
        // Their indexed readers can keep running while new coverage is verified.
        state.legacyReadersIndexed = queueReadersIndexed(state);
        state.mode = 'compatibility';
        state.version = issueActionIndexVersion;
        if (state.table >= legacyIndexTableCount) {
          state.table = legacyIndexTableCount;
          state.cursor = undefined;
        }
        state.complete = false;
      }
      if (state.complete || state.mode === 'indexed') return state;
      const table = indexTables[state.table];
      const rows = await ops.findMany<Row<unknown>>(
        table,
        { connection },
        {
          orderBy: [['id', 'asc']],
          limit,
          ...(state.cursor ? { cursor: { values: [state.cursor] } } : {}),
        },
      );
      for (const row of rows) {
        const fields = indexColumns(table, row.data);
        state.checked++;
        if (Object.entries(fields).some(([key, value]) => row[key] !== value)) {
          state.repaired++;
          await ops.updateMany(table, { id: row.id }, fields);
        }
      }
      state.cursor = rows.at(-1)?.id;
      if (rows.length < limit) {
        state.table++;
        state.cursor = undefined;
        state.complete = state.table === indexTables.length;
      }
    }
    await ops.updateMany(tables.queueIndex, { id: connection }, { data: state });
    return state;
  });
}
