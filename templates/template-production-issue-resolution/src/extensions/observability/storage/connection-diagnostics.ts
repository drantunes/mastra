import { tables } from '../../../core/contracts/intake-collection-contracts.ts';
import type { Guard, Row } from '../../../core/contracts/intake-storage-contracts.ts';
import type { QueueIndex } from '../../../core/contracts/queue-index-contracts.ts';
import type { IntakeStorage } from '../storage.ts';

export async function summary(store: IntakeStorage, connection: string) {
  const ops = store.storage.ops;
  const guard = (await ops.findOne<Row<Guard>>(tables.guards, { id: connection }))?.data;
  return {
    format: 'summary-v2',
    paused: guard?.paused ?? false,
    queueIndex: (await ops.findOne<Row<QueueIndex>>(tables.queueIndex, { id: connection }))?.data,
    collections: Object.keys(tables),
    detail: `/observability/connections/${encodeURIComponent(connection)}/collections/{collection}`,
  };
}

export async function detail(
  store: IntakeStorage,
  connection: string,
  collection: string,
  limit = 50,
  cursor?: string,
) {
  if (!Object.hasOwn(tables, collection) || !Number.isInteger(limit) || limit < 1 || limit > 100)
    throw new Error('Invalid diagnostic page');
  if (cursor && (cursor.length > 2000 || !/^[A-Za-z0-9_-]+$/.test(cursor)))
    throw new Error('Invalid diagnostic cursor');
  let position: { connection: string; collection: string; id: string } | undefined;
  if (cursor) {
    try {
      const decoded = JSON.parse(Buffer.from(cursor, 'base64url').toString());
      if (!decoded || typeof decoded !== 'object' || Array.isArray(decoded) || typeof decoded.id !== 'string')
        throw new Error();
      position = decoded;
    } catch {
      throw new Error('Invalid diagnostic cursor');
    }
  }
  if (
    position &&
    (position.connection !== connection || position.collection !== collection || typeof position.id !== 'string')
  )
    throw new Error('Diagnostic cursor scope mismatch');
  const rows = await store.storage.ops.findMany<Row<unknown>>(
    tables[collection as keyof typeof tables],
    { connection },
    {
      orderBy: [['id', 'asc']],
      limit: limit + 1,
      ...(position ? { cursor: { values: [position.id] } } : {}),
    },
  );
  const page = rows.slice(0, limit).map(row => ({ id: row.id, data: row.data }));
  return {
    rows: page,
    nextCursor:
      rows.length > limit
        ? Buffer.from(JSON.stringify({ connection, collection, id: page.at(-1)!.id })).toString('base64url')
        : null,
  };
}

/** Deprecated in-process compatibility export. HTTP callers should page one
 * collection; explicitly opting into legacy HTTP format preserves old clients. */
export async function snapshot(store: IntakeStorage, connection: string) {
  const result: Record<string, unknown[]> = {};
  for (const name of Object.keys(tables)) {
    result[name] = [];
    let cursor: string | undefined;
    do {
      const page = await store.detail(connection, name, 100, cursor);
      result[name].push(...page.rows);
      cursor = page.nextCursor ?? undefined;
    } while (cursor);
  }
  return result;
}
