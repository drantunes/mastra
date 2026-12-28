import assert from 'node:assert/strict';
import { execFile as execFileCallback, fork, type ChildProcess } from 'node:child_process';
import { mkdir, stat, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { openDatabase } from '../src/mastra/storage/database.ts';
import type { DeliveryReceipt, RevisionClaim } from '../src/mastra/storage/registry.ts';
import { fileStorage, startPostgres } from './fixtures/database.ts';

const execFile = promisify(execFileCallback);
const entry = fileURLToPath(new URL('./fixtures/start-runtime.ts', import.meta.url));

async function restoreF1Layout(env: NodeJS.ProcessEnv) {
  const database = openDatabase(env);
  try {
    await database.registry.migrate(async tx => {
      // Keep the populated F1 records while reverting later additive schemas for the upgrade test.
      await tx.query('DROP TABLE document_scan_checkpoints');
      await tx.query('DROP TABLE document_sheet_rows');
      await tx.query('DROP TABLE document_sheet_writer_leases');
      await tx.query('DROP TABLE document_staged_decisions');
      await tx.query('DROP TABLE document_review_records');
      await tx.query('ALTER TABLE document_revisions DROP COLUMN review_enabled');
      await tx.query('ALTER TABLE document_review_decisions DROP COLUMN issue_code');
      await tx.query('DROP INDEX document_revision_dispatch');
      await tx.query('DROP INDEX document_source_retry_turn');
      await tx.query('DROP INDEX document_revision_live_capacity');
      await tx.query('DROP TABLE document_content_claims');
      for (const column of [
        'lease_version',
        'worker_version',
        'holds_capacity',
        'canonical_revision_id',
        'issue_code',
        'source_retry_priority',
      ]) {
        await tx.query(`ALTER TABLE document_revisions DROP COLUMN ${column}`);
      }
      await tx.query('ALTER TABLE document_extraction_attempts DROP COLUMN usage_json');
      await tx.query('DELETE FROM document_registry_migrations WHERE version > 1');
    });
  } finally {
    await database.close();
  }
}

async function scratch(test: TestContext, use: (directory: string) => Promise<void>) {
  const directory = await mkdtemp(join(tmpdir(), 'document-storage-'));
  test.after(() => rm(directory, { recursive: true, force: true }));
  await use(directory);
}

async function start<T>(cwd: string, env: NodeJS.ProcessEnv, ...args: string[]): Promise<T> {
  const { stdout } = await execFile(process.execPath, [entry, ...args], {
    cwd,
    env: { PATH: process.env.PATH, NODE_ENV: 'development', MASTRA_TELEMETRY_DISABLED: '1', ...env },
    timeout: 60_000,
  });
  return JSON.parse(stdout.trim().split('\n').at(-1)!) as T;
}

async function claimTogether<T>(cwd: string, env: NodeJS.ProcessEnv) {
  const children: ChildProcess[] = [];
  const closed: Promise<void>[] = [];
  const ready = new Set<ChildProcess>();
  function startClaimant(worker: string) {
    return new Promise<T>((resolve, reject) => {
      const child = fork(entry, ['claim', worker], {
        cwd,
        env: { PATH: process.env.PATH, NODE_ENV: 'development', MASTRA_TELEMETRY_DISABLED: '1', ...env },
        stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
      });
      children.push(child);
      closed.push(new Promise<void>(done => child.once('close', () => done())));
      let result: T | undefined;
      child.on('error', reject);
      child.on('message', message => {
        if (message !== 'ready') {
          result = message as T;
          return;
        }
        ready.add(child);
        if (ready.size === 2 && children.every(peer => peer.connected)) {
          for (const peer of ready) peer.send('claim');
        }
      });
      child.once('close', (code, signal) => {
        if (code === 0 && result !== undefined) resolve(result);
        else {
          const phase = ready.size < 2 ? 'startup' : 'execution';
          reject(new Error(`Claim worker ${worker} exited during ${phase} (${signal ?? code}).`));
        }
      });
    });
  }

  function stopAll() {
    for (const child of children) {
      if (child.pid && child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    }
  }

  const deadline = setTimeout(stopAll, 60_000);
  try {
    return await Promise.all(['left', 'right'].map(startClaimant));
  } finally {
    clearTimeout(deadline);
    stopAll();
    await Promise.all(closed);
  }
}

test('registers_two_pipeline_profiles', async t => {
  await scratch(t, async directory => {
    const startResult = await start<{
      pipelines: unknown[];
      provider: string;
      providerCalls: number;
    }>(directory, fileStorage(directory), 'open');

    assert.equal(startResult.provider, 'local');
    assert.equal(startResult.providerCalls, 0);
    assert.deepEqual(startResult.pipelines, [
      {
        id: 'maintenance',
        enabled: true,
        sourceId: 'service-desk',
        version: '2026-10',
        providerId: 'service-extraction',
        destinationId: 'maintenance-archive',
        acceptsMaintenance: true,
        acceptsMeter: false,
        extractionFields: ['ticket', 'equipment'],
      },
      {
        id: 'metering',
        enabled: false,
        sourceId: 'field-reports',
        version: '2026-11',
        providerId: 'meter-extraction',
        destinationId: 'meter-archive',
        acceptsMaintenance: false,
        acceptsMeter: true,
        extractionFields: ['readings'],
      },
    ]);
  });
});

test('a server configuration error releases database connections before returning', { timeout: 120_000 }, async t => {
  await scratch(t, async directory => {
    const postgres = await startPostgres(directory);
    const previous = process.env;
    try {
      process.env = { ...postgres.env, MASTRA_TELEMETRY_DISABLED: '1', DOCUMENT_OPERATOR_TOKENS: 'invalid' };
      await assert.rejects(import('../src/mastra/index.ts'), /DOCUMENT_OPERATOR_TOKENS/);
      const observer = openDatabase(postgres.env);
      try {
        const others = await observer.registry.query(
          `SELECT pid FROM pg_stat_activity
           WHERE datname = current_database() AND backend_type = 'client backend' AND pid <> pg_backend_pid()`,
        );
        assert.deepEqual(others, []);
      } finally {
        await observer.close();
      }
    } finally {
      process.env = previous;
      await postgres.stop();
    }
  });
});

test('reopens_runtime_and_registry_on_both_drivers', { timeout: 150_000 }, async t => {
  for (const provider of ['local', 'postgres']) {
    await t.test(provider, async driver => {
      await scratch(driver, async directory => {
        const cluster = join(directory, 'long-temporary-path-'.repeat(6));
        if (provider === 'postgres') await mkdir(cluster);
        const postgres = provider === 'postgres' ? await startPostgres(cluster) : undefined;
        try {
          const env = postgres?.env ?? fileStorage(directory);
          type Claimed = { claim: RevisionClaim; acquired: boolean; receiptAcquired: boolean; status?: string };
          const results = await claimTogether<Claimed>(directory, env);
          const [winner] = results.filter(result => result.acquired);
          assert.ok(winner);
          assert.equal(results.filter(result => result.acquired).length, 1);
          assert.equal(results.filter(result => result.receiptAcquired).length, 1);
          for (const attempt of results) assert.deepEqual(attempt.claim, winner.claim);
          assert.equal(winner.status, 'suspended');
          assert.equal(winner.claim.attempts, 1);
          assert.equal(winner.claim.sourceRevision, 'file-v1');
          assert.equal(winner.claim.status, 'discovered');

          await restoreF1Layout(env);
          await postgres?.restart();
          const restarted = await start<{
            claim: RevisionClaim;
            receipt: DeliveryReceipt;
            staleConfirmation?: DeliveryReceipt;
            savedRun: { status: string; steps: { review: { suspendPayload: unknown } } };
            resumed: { status: string; result: unknown };
            versions: { version: number }[];
            provider: string;
          }>(directory, env, 'read');

          assert.equal(restarted.provider, provider);
          assert.deepEqual(restarted.claim, { ...winner.claim, reviewEnabled: 0 });
          assert.deepEqual(
            restarted.versions,
            [1, 2, 3, 4, 5, 6].map(version => ({ version })),
          );
          assert.equal(restarted.savedRun.status, 'suspended');
          assert.deepEqual(restarted.savedRun.steps.review.suspendPayload, { revisionId: winner.claim.id });
          assert.equal(restarted.resumed.status, 'success');
          assert.deepEqual(restarted.resumed.result, { revisionId: winner.claim.id });
          assert.deepEqual(restarted.receipt, {
            revisionId: winner.claim.id,
            destinationId: 'maintenance-archive',
            status: 'confirmed',
            attempts: 1,
            destinationReference: 'maintenance/repair-203.json',
          });
          assert.equal(restarted.staleConfirmation, undefined);
        } finally {
          await postgres?.stop();
        }
      });
    });
  }
});

test('only encrypted Turso endpoints qualify as a configured remote database', () => {
  for (const url of ['http://db.invalid', 'ws://db.invalid', 'libsql://db.invalid:8080?tls=0']) {
    assert.throws(
      () => openDatabase({ DATABASE_PROVIDER: 'turso', TURSO_DATABASE_URL: url, TURSO_AUTH_TOKEN: 'fixture' }),
      /Invalid Turso connection/,
    );
  }
  // A second valid backend forces selection to stop before opening a network connection.
  for (const scheme of ['libsql', 'https', 'wss']) {
    assert.throws(
      () =>
        openDatabase({
          DATABASE_URL: 'postgresql://db.invalid/db',
          TURSO_DATABASE_URL: scheme + '://db.invalid',
          TURSO_AUTH_TOKEN: 'fixture',
        }),
      /Both Turso and PostgreSQL/,
    );
  }
});

test('rejects_ambiguous_storage_before_dispatch', async t => {
  await scratch(t, async directory => {
    const result = await start<{ error: string; providerCalls: number }>(
      directory,
      {
        ...fileStorage(directory),
        DATABASE_URL: 'postgres://document-test:local-password@db.invalid/document-test',
        TURSO_DATABASE_URL: 'libsql://db.invalid',
        TURSO_AUTH_TOKEN: 'local-turso-token',
      },
      'reject',
    );

    assert.deepEqual(result, {
      error: 'Both Turso and PostgreSQL are configured. Set DATABASE_PROVIDER explicitly.',
      providerCalls: 0,
    });
    await assert.rejects(stat(join(directory, 'documents.db')), { code: 'ENOENT' });
  });
});

test('rejects_unsupported_extraction_schema', async t => {
  const invalidSchemas = [
    ['unsupported', /#\/properties\/equipment\/properties\/installedAt\/format uses an unsupported keyword/],
    [
      'invalid-pattern',
      /#\/properties\/equipment\/properties\/serialNumber\/pattern has invalid regular expression syntax/,
    ],
    ['invalid-enum', /#\/properties\/equipment\/properties\/serialNumber\/enum\/0 conflicts with minLength/],
  ] as const;

  for (const [profile, diagnostic] of invalidSchemas) {
    await t.test(profile, async caseTest => {
      await scratch(caseTest, async directory => {
        const result = await start<{ error: string | null; providerCalls: number }>(
          directory,
          {
            ...fileStorage(directory),
            TEST_PROFILE: profile,
          },
          'reject',
        );

        assert.equal(result.providerCalls, 0);
        await assert.rejects(stat(join(directory, 'documents.db')), { code: 'ENOENT' });
        assert.ok(result.error);
        assert.match(result.error, /Pipeline "maintenance" is incompatible with provider "service-extraction"/);
        assert.match(result.error, diagnostic);
      });
    });
  }
});
