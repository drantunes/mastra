import { execFile as execFileCallback, spawn } from 'node:child_process';
import { mkdtemp, open, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

const execFile = promisify(execFileCallback);

export function fileStorage(directory: string): NodeJS.ProcessEnv {
  return { MASTRA_STORAGE_URL: pathToFileURL(join(directory, 'documents.db')).href };
}

export async function testDatabaseDrivers(
  t: TestContext,
  run: (directory: string, env: NodeJS.ProcessEnv, driver: 'local' | 'postgres', context: TestContext) => Promise<void>,
) {
  for (const driver of ['local', 'postgres'] as const) {
    await t.test(driver, { timeout: driver === 'postgres' ? 120_000 : 45_000 }, async context => {
      const directory = await mkdtemp(join(tmpdir(), 'document-profile-'));
      try {
        const postgres = driver === 'postgres' ? await startPostgres(directory) : undefined;
        try {
          await run(directory, postgres?.env ?? fileStorage(directory), driver, context);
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
  await execFile('initdb', ['-D', data, '--no-sync', '--auth=trust', '--username=document_test', '--encoding=UTF8'], {
    env: commandEnv,
    timeout: 35_000,
  });
  const socket = await mkdtemp('/tmp/doc-pg-');
  const database = new URL('postgresql://document_test@localhost/postgres');
  database.searchParams.set('host', socket);

  // Own the postmaster directly so even a timeout before postmaster.pid exists can be cleaned up.
  async function launch() {
    const output = await open(log, 'a');
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(
        'postgres',
        ['-D', data, '-h', '', '-k', socket, '-c', 'max_connections=24', '-c', 'shared_buffers=16MB'],
        {
          env: commandEnv,
          stdio: ['ignore', output.fd, output.fd],
        },
      );
    } catch (error) {
      await output.close();
      throw error;
    }
    let failure: Error | undefined;
    child.on('error', error => {
      failure = error;
    });
    const closed = new Promise<void>(resolve => child.once('close', () => resolve()));
    async function shutdown() {
      if (child.pid && child.exitCode === null && child.signalCode === null) child.kill('SIGINT');
      const force = setTimeout(() => child.kill('SIGQUIT'), 5000);
      try {
        await closed;
      } finally {
        clearTimeout(force);
      }
    }
    try {
      await output.close();
      const deadline = performance.now() + 20_000;
      while (performance.now() < deadline) {
        if (failure) throw failure;
        if (child.exitCode !== null || child.signalCode !== null) throw new Error('PostgreSQL exited during startup.');
        const pid = await readFile(join(data, 'postmaster.pid'), 'utf8').catch(error => {
          if (error.code !== 'ENOENT') throw error;
          return '';
        });
        const lines = pid.split('\n');
        if (Number(lines[0]) === child.pid && lines[7]?.trim() === 'ready') return shutdown;
        await delay(25);
      }
      throw new Error('PostgreSQL startup timed out.');
    } catch (error) {
      await shutdown();
      throw error;
    }
  }

  const cleanup = () => rm(socket, { recursive: true, force: true });
  let shutdown = await launch().catch(async error => {
    await cleanup();
    throw error;
  });
  return {
    env: { DATABASE_PROVIDER: 'postgres', DATABASE_URL: database.href },
    async restart() {
      await shutdown();
      shutdown = await launch();
    },
    async stop() {
      await shutdown();
      await cleanup();
    },
  };
}
