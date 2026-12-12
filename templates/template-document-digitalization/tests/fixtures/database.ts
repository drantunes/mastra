import { execFile as execFileCallback } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

const execFile = promisify(execFileCallback);

export function fileStorage(directory: string): NodeJS.ProcessEnv {
  return { MASTRA_STORAGE_URL: pathToFileURL(join(directory, 'documents.db')).href };
}

export async function testDatabaseDrivers(
  t: TestContext,
  run: (directory: string, env: NodeJS.ProcessEnv, driver: 'local' | 'postgres') => Promise<void>,
) {
  for (const driver of ['local', 'postgres'] as const) {
    await t.test(driver, { timeout: 45_000 }, async () => {
      const directory = await mkdtemp(join(tmpdir(), 'document-profile-'));
      try {
        const postgres = driver === 'postgres' ? await startPostgres(directory) : undefined;
        try {
          await run(directory, postgres?.env ?? fileStorage(directory), driver);
        } finally {
          await postgres?.stop();
        }
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
    });
  }
}

export async function startPostgres(directory: string) {
  const data = join(directory, 'postgres');
  const log = join(directory, 'postgres.log');
  const commandEnv = { PATH: process.env.PATH, TMPDIR: directory, LC_ALL: 'C' };
  const command = (name: string, args: string[]) => execFile(name, args, { env: commandEnv, timeout: 35_000 });

  await command('initdb', ['-D', data, '--no-sync', '--auth=trust', '--username=document_test', '--encoding=UTF8']);
  const quote = (path: string) => `'${path.replaceAll("'", "'\\''")}'`;
  const serverOptions = [
    '-D',
    data,
    '-l',
    log,
    '-w',
    '-t',
    '20',
    '-o',
    `-h '' -k ${quote(directory)} -c max_connections=24 -c shared_buffers=16MB`,
  ];
  await command('pg_ctl', [...serverOptions, 'start']);

  const database = new URL('postgresql://document_test@localhost/postgres');
  database.searchParams.set('host', directory);
  return {
    env: { DATABASE_PROVIDER: 'postgres', DATABASE_URL: database.href },
    async restart() {
      await command('pg_ctl', [...serverOptions, '-m', 'fast', 'restart']);
    },
    async stop() {
      await command('pg_ctl', ['-D', data, '-w', '-m', 'fast', 'stop']);
    },
  };
}
