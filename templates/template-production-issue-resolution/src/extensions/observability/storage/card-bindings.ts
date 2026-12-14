import { randomUUID } from 'node:crypto';
import { tables } from '../../../core/contracts/intake-collection-contracts.ts';
import type { CardBinding, Row } from '../../../core/contracts/intake-storage-contracts.ts';
import type { Application, Connection } from '../../../core/contracts/observability-config-contracts.ts';
import type { QueueIndex } from '../../../core/contracts/queue-index-contracts.ts';
import { configurationIdentity, sameApplication } from '../../../helpers/observability-identity.ts';
import type { IntakeStorage } from '../storage.ts';
import { queueReadersIndexed } from './queue-index.ts';

export async function cardIntent(
  store: IntakeStorage,
  connection: Connection,
  incidentId: string,
  application: Application,
): Promise<string> {
  return store.transaction(connection.id, async (ops, guard) => {
    if (guard.paused || guard.configuration !== configurationIdentity(connection))
      throw new Error('Card intent unavailable');
    const previous = await ops.findOne<Row<{ nonce: string; application: Application }>>(tables.bindings, {
      id: incidentId,
    });
    if (previous) {
      if (!sameApplication(previous.data.application, application)) throw new Error('Card intent target changed');
      return previous.data.nonce;
    }
    const nonce = randomUUID();
    await ops.insertOne(tables.bindings, { id: incidentId, connection: connection.id, data: { nonce, application } });
    return nonce;
  });
}

export async function ownsCard(store: IntakeStorage, cardId: string): Promise<boolean> {
  if (await store.storage.ops.findOne(tables.bindings, { cardId })) return true;
  // Mixed-version writers may have produced a JSON-only binding. Compatibility
  // scans are paged and disappear once every connection has switched readers.
  let cursor: string | undefined;
  do {
    const states = await store.storage.ops.findMany<Row<QueueIndex>>(
      tables.queueIndex,
      {},
      {
        orderBy: [['id', 'asc']],
        limit: 100,
        ...(cursor ? { cursor: { values: [cursor] } } : {}),
      },
    );
    for (const state of states) {
      if (queueReadersIndexed(state.data)) continue;
      let after: string | undefined;
      do {
        const rows = await store.storage.ops.findMany<Row<{ cardId?: string }>>(
          tables.bindings,
          { connection: state.connection },
          { orderBy: [['id', 'asc']], limit: 100, ...(after ? { cursor: { values: [after] } } : {}) },
        );
        if (rows.some(row => row.data.cardId === cardId)) return true;
        after = rows.length === 100 ? rows.at(-1)!.id : undefined;
      } while (after);
    }
    cursor = states.length === 100 ? states.at(-1)!.id : undefined;
  } while (cursor);
  // An activation may have backfilled the binding after the initial lookup.
  return Boolean(await store.storage.ops.findOne(tables.bindings, { cardId }));
}

export async function bindCard(
  store: IntakeStorage,
  connection: Connection,
  incidentId: string,
  cardId: string,
  application: Application,
): Promise<void> {
  await store.transaction(connection.id, async (ops, guard) => {
    if (guard.paused || guard.configuration !== configurationIdentity(connection))
      throw new Error('Card binding configuration unavailable');
    const previous = await ops.findOne<Row<CardBinding>>(tables.bindings, {
      id: incidentId,
    });
    if (
      previous &&
      ((previous.data.cardId && previous.data.cardId !== cardId) ||
        !sameApplication(previous.data.application, application))
    )
      throw new Error('Native card binding cannot change');
    if (!previous) throw new Error('Durable card intent required');
    await ops.updateMany(tables.bindings, { id: incidentId }, { data: { ...previous.data, cardId, application } });
  });
}

export async function cardBinding(store: IntakeStorage, incidentId: string): Promise<CardBinding | undefined> {
  return (
    await store.storage.ops.findOne<Row<CardBinding>>(tables.bindings, {
      id: incidentId,
    })
  )?.data;
}
