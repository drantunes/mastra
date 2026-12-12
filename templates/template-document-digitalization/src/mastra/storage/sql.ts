import type { Client, Transaction } from '@libsql/client';
import type { PostgresStore } from '@mastra/pg';
import { setTimeout } from 'node:timers/promises';

type SqlValue = string | number | null;

export interface SqlSession {
  query<Row extends object>(sql: string, args?: readonly SqlValue[]): Promise<Row[]>;
}

export interface RegistryDatabase extends SqlSession {
  migrate<T>(apply: (session: SqlSession) => Promise<T>): Promise<T>;
  write<T>(apply: (session: SqlSession) => Promise<T>): Promise<T>;
}

export function postgresRegistryDatabase(db: PostgresStore['db']): RegistryDatabase {
  const transaction = <T>(apply: (session: SqlSession) => Promise<T>) =>
    db.tx(async tx => {
      // Keep registry transactions short. The lock is released with the transaction.
      await tx.query('SELECT pg_advisory_xact_lock(149197702, 1)');
      return apply({
        async query<Row extends object>(sql: string, args: readonly SqlValue[] = []) {
          return (await tx.query(sql, [...args])).rows as Row[];
        },
      });
    });
  return {
    async query<Row extends object>(sql: string, args: readonly SqlValue[] = []) {
      return (await db.query(sql, [...args])).rows as Row[];
    },
    migrate: transaction,
    write: transaction,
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

  const transaction = <T>(apply: (session: SqlSession) => Promise<T>) =>
    retryLocalBusy(local, async () => {
      const transaction = await client.transaction('write');
      try {
        const result = await apply(connection(transaction));
        await transaction.commit();
        return result;
      } finally {
        transaction.close();
      }
    });
  return {
    query: (sql, args) => retryLocalBusy(local, () => session.query(sql, args)),
    migrate: transaction,
    write: transaction,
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
