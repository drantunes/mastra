import type { Client, Transaction } from '@libsql/client';
import type { PostgresStore } from '@mastra/pg';
import { setTimeout } from 'node:timers/promises';

type SqlValue = string | number | null;

export interface SqlSession {
  query<Row extends object>(sql: string, args?: readonly SqlValue[]): Promise<Row[]>;
}

export interface RegistryDatabase extends SqlSession {
  migrate<T>(apply: (session: SqlSession) => Promise<T>): Promise<T>;
}

export function postgresRegistryDatabase(db: PostgresStore['db']): RegistryDatabase {
  return {
    async query<Row extends object>(sql: string, args: readonly SqlValue[] = []) {
      return (await db.query(sql, [...args])).rows as Row[];
    },
    migrate: apply =>
      db.tx(async tx => {
        // Scope the lock to this application and release it when the migration transaction ends.
        await tx.query('SELECT pg_advisory_xact_lock(149197702, 1)');
        return apply({
          async query<Row extends object>(sql: string, args: readonly SqlValue[] = []) {
            return (await tx.query(sql, [...args])).rows as Row[];
          },
        });
      }),
  };
}

export function libsqlRegistryDatabase(client: Client, local: boolean): RegistryDatabase {
  const connection = (session: Client | Transaction): SqlSession => ({
    async query<Row extends object>(sql: string, args: readonly SqlValue[] = []) {
      // SQLite binds positional arguments in appearance order. Bind the shared $n placeholders by name.
      const bindings = Object.fromEntries(args.map((value, index) => [`$${index + 1}`, value]));
      return (await session.execute({ sql, args: bindings })).rows as unknown as Row[];
    },
  });
  const session = connection(client);

  return {
    query: (sql, args) => retryLocalBusy(local, () => session.query(sql, args)),
    async migrate(apply) {
      const transaction = await retryLocalBusy(local, () => client.transaction('write'));
      try {
        const result = await apply(connection(transaction));
        await transaction.commit();
        return result;
      } finally {
        transaction.close();
      }
    },
  };
}

async function retryLocalBusy<T>(local: boolean, run: () => Promise<T>): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await run();
    } catch (error) {
      const busy = error instanceof Error && 'code' in error && error.code === 'SQLITE_BUSY';
      if (!local || !busy || attempt === 8) throw error;
      await setTimeout(20 * (attempt + 1));
    }
  }
}
