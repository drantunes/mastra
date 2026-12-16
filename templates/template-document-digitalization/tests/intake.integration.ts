import assert from 'node:assert/strict';
import { execFile as execFileCallback, fork } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import type { WorkflowRunState } from '@mastra/core/workflows';
import { z } from 'zod';
import type { DocumentSource, FileRevision } from '../src/core/contracts.ts';
import { ReductoProvider } from '../src/mastra/providers/reducto.ts';
import { openDatabase } from '../src/mastra/storage/database.ts';
import { SqlDocumentRegistry } from '../src/mastra/storage/registry.ts';
import type { RevisionClaim, RevisionIdentity, RevisionStatus } from '../src/mastra/storage/registry.ts';
import { deferredDocumentRuns, nativeState } from '../src/mastra/workflows/extract-document.ts';
import { DOCUMENT_WORKFLOW_ID, SCAN_WORKFLOW_ID } from '../src/mastra/workflows/index.ts';
import { testDatabaseDrivers } from './fixtures/database.ts';
import { identity, localSource, openIntake, pdf, until } from './fixtures/intake-runtime.ts';
import { extraction, stallResponse, startReducto } from './fixtures/reducto-server.ts';

type Intake = Awaited<ReturnType<typeof openIntake>>;
type Server = Awaited<ReturnType<typeof startReducto>>;
type ProviderRequest = Server['calls'][number];
type Scenario = { root: string; cwd: string; env: NodeJS.ProcessEnv; t: TestContext };
const execFile = promisify(execFileCallback);
const intakeFixture = fileURLToPath(new URL('./fixtures/run-intake.ts', import.meta.url));

function journey(name: string, run: (fixture: Scenario) => Promise<void>) {
  test(name, async t => {
    await testDatabaseDrivers(t, async (cwd, env, _driver, context) => {
      const root = join(cwd, 'input');
      await mkdir(root);
      await run({ root, cwd, env, t: context });
    });
  });
}

async function withReducto(run: (server: Server) => Promise<void>, respond?: Parameters<typeof startReducto>[0]) {
  const server = await startReducto(respond);
  try {
    await run(server);
  } finally {
    await server.close();
  }
}

async function list(source: DocumentSource) {
  const documents = new Map<string, FileRevision>();
  let cursor: string | undefined;
  do {
    const page = await source.listPage(cursor);
    for (const entry of page.revisions) documents.set(entry.fileId, entry);
    cursor = page.continuationToken;
  } while (cursor !== undefined);
  return documents;
}

async function completed(app: Intake, file: FileRevision, status?: RevisionStatus) {
  return completedRevision(app, identity(file), status);
}

async function completedRevision(app: Intake, revision: RevisionIdentity, status?: RevisionStatus) {
  return until(async () => {
    const item = await app.registry.findRevision(revision);
    if (
      !item ||
      (status ? item.status !== status : ['dispatching', 'processing', 'discovered'].includes(item.status))
    ) {
      return undefined;
    }
    const run = await app.worker.getWorkflowRunById(item.runId);
    if (run && ['success', 'failed', 'canceled', 'tripwire'].includes(run.status)) {
      if (item.status === 'completed')
        assert.equal(run.status, 'success', 'a completed revision needs a successful native run');
      return item;
    }
    const step = run?.steps?.['extract-claimed-revision'] as { suspendPayload?: { reason?: string } } | undefined;
    if (
      run?.status === 'suspended' &&
      item.status === 'held' &&
      step?.suspendPayload?.reason === 'provider_reconciliation_pending'
    )
      return item;
    return undefined;
  }, 'the revision and its native run to settle');
}

function gate() {
  let release!: () => void;
  const wait = new Promise<void>(resolve => {
    release = resolve;
  });
  return { wait, release };
}

function startIntakeProcess(cwd: string, env: NodeJS.ProcessEnv, args: string[]) {
  const child = fork(intakeFixture, args, {
    cwd,
    env: { PATH: process.env.PATH, MASTRA_TELEMETRY_DISABLED: '1', ...env },
    stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
  });
  const exited = once(child, 'exit');
  let checkpoint: string | undefined;
  child.on('message', message => {
    if (typeof message === 'string') checkpoint = message;
  });
  return {
    async waitForCheckpoint() {
      return until(() => {
        assert.equal(child.exitCode, null, 'the child exited before reaching its checkpoint');
        return checkpoint;
      }, 'the isolated intake process to reach its checkpoint');
    },
    async stop() {
      child.kill('SIGKILL');
      const [, signal] = await exited;
      assert.equal(signal, 'SIGKILL');
    },
  };
}

journey('overlapping_scans_recover_missed_files', async ({ root, env }) => {
  const paid = gate();
  const scheduledList = gate();
  const local = localSource(root);
  let scheduledEntered = false;
  const observedSource: DocumentSource = {
    id: local.id,
    download: (revision, limits) => local.download(revision, limits),
    async listPage(token) {
      if (token === undefined && !scheduledEntered) {
        scheduledEntered = true;
        await scheduledList.wait;
      }
      return local.listPage(token);
    },
  };
  const unavailable: DocumentSource = {
    id: 'offline-source',
    async listPage() {
      throw new Error('offline test source');
    },
    async download() {
      throw new Error('offline test source');
    },
  };
  await withReducto(
    async server => {
      const options = { root, env, baseURL: server.baseURL };
      const scheduled = await openIntake({ ...options, source: observedSource, cron: '* * * * * *' });
      const manual = await openIntake({ ...options, otherSource: unavailable });
      try {
        for (const index of [1, 2, 3, 4, 5])
          await writeFile(join(root, `downtime-${index}.pdf`), pdf(`revision-${index}`));
        const files = await list(local);
        await scheduled.mastra.startWorkers();
        await until(() => (scheduledEntered ? true : undefined), 'the native cron to start discovering files');

        const manualResult = manual.scan();
        scheduledList.release();
        assert.equal((await manualResult).scanned, 5);
        await until(
          async () =>
            (await scheduled.mastra.getWorkflow(SCAN_WORKFLOW_ID).listWorkflowRuns({ status: 'success' })).total ||
            undefined,
          'a scheduled discovery run to finish',
        );
        await scheduled.mastra.stopWorkers();
        await until(
          () => (server.calls.filter(call => call.path === '/extract').length === 2 ? true : undefined),
          'both reserved document runs to reach extraction',
        );

        const admitted = (
          await Promise.all([...files.values()].map(file => manual.registry.findRevision(identity(file))))
        ).filter(Boolean);
        assert.equal(admitted.length, 2);
        assert.equal((await manual.worker.listWorkflowRuns()).total, 2);
        assert.equal(server.calls.filter(call => call.path === '/upload').length, 2);
        assert.equal((await manual.scan()).failed, 1);
        assert.equal((await manual.worker.listWorkflowRuns()).total, 2);

        paid.release();
        await until(async () => {
          const runs = await manual.worker.listWorkflowRuns({ status: 'success' });
          return runs.total === 2 ? true : undefined;
        }, 'the first two runs to finish');
        assert.deepEqual(await manual.scan(), { scanned: 5, queued: 2, skipped: 3, failed: 1 });
        await until(
          async () => ((await manual.worker.listWorkflowRuns({ status: 'success' })).total === 4 ? true : undefined),
          'the next two runs to finish',
        );
        assert.deepEqual(await manual.scan(), { scanned: 5, queued: 1, skipped: 4, failed: 1 });
        for (const file of files.values()) assert.equal((await completed(manual, file)).status, 'completed');
        assert.equal((await manual.worker.listWorkflowRuns()).total, 5);
        assert.equal(server.calls.filter(call => call.path === '/extract').length, 5);
      } finally {
        scheduledList.release();
        paid.release();
        await Promise.all([scheduled.close(), manual.close()]);
      }
    },
    async call => {
      if (call.path === '/extract') await paid.wait;
    },
  );
});

journey('a malformed snapshot does not hide later deferred runs', async ({ env, t }) => {
  const database = openDatabase(env);
  try {
    await database.storage.init();
    const store = await database.storage.getStore('workflows');
    assert.ok(store);
    const revisionId = randomUUID();
    const payload = { revisionId, reason: 'storage_unavailable' };
    const snapshot = JSON.stringify({
      status: 'suspended',
      context: { 'extract-claimed-revision': { status: 'suspended', suspendPayload: payload } },
    });
    // Simulate a driver returning one undecodable string among paginated snapshots.
    const broken = { runId: 'broken', snapshot: '{' };
    t.mock.method(store, 'listWorkflowRuns', async ({ page }: { page: number }) => ({
      runs: page === 0 ? [broken, { runId: 'same-page', snapshot }] : [{ runId: 'next-page', snapshot }],
      total: 101,
    }));
    t.mock.method(store, 'getWorkflowRunById', async () => broken);
    const found = [];
    for await (const run of deferredDocumentRuns(database.storage)) found.push(run);
    assert.deepEqual(found, [
      { runId: 'same-page', ...payload },
      { runId: 'next-page', ...payload },
    ]);
    await assert.rejects(nativeState(database.storage, broken.runId), SyntaxError);
  } finally {
    await database.close();
  }
});

journey('recovers_only_abandoned_dispatch', async ({ root, env }) => {
  const activeJob = gate();
  let clock = Date.now();
  await withReducto(
    async server => {
      const config = { root, env, baseURL: server.baseURL, now: () => clock, limit: 6 };
      const initial = await openIntake(config);
      let restarted: Intake | undefined;
      try {
        const states = ['missing', 'pending', 'active', 'suspended', 'terminal', 'waiting'];
        const files = new Map<string, FileRevision>();
        for (const state of states) await writeFile(join(root, `${state}.pdf`), pdf(state));
        for (const [name, revision] of await list(localSource(root))) files.set(name.replace('.pdf', ''), revision);

        const claims = new Map<string, RevisionClaim>();
        const store = await initial.database.storage.getStore('workflows');
        assert.ok(store);
        for (const state of states) {
          const claim = await initial.registry.reserveDispatch(
            {
              ...identity(files.get(state)!),
              runId: randomUUID(),
              ownerToken: randomUUID(),
              leaseExpiresAt: new Date(clock + 5_000).toISOString(),
            },
            6,
          );
          assert.ok(claim);
          claims.set(state, claim);
          if (state === 'pending' || state === 'active') await initial.worker.createRun({ runId: claim.runId });
          if (['suspended', 'terminal', 'waiting'].includes(state)) {
            // These are saved run snapshots left by the previous deployment.
            await store.persistWorkflowSnapshot({
              workflowName: DOCUMENT_WORKFLOW_ID,
              runId: claim.runId,
              snapshot: {
                status: state === 'terminal' ? 'canceled' : state === 'waiting' ? 'waiting' : 'suspended',
                runId: claim.runId,
                value: { marker: state },
                context: {
                  input: { revisionId: claim.id, leaseVersion: claim.leaseVersion },
                } as unknown as WorkflowRunState['context'],
                activePaths: state === 'waiting' ? [0] : [],
                activeStepsPath: {},
                suspendedPaths: {},
                waitingPaths: {},
                serializedStepGraph: [],
                resumeLabels: {},
                timestamp: clock,
              },
            });
          }
        }
        const active = claims.get('active')!;
        const activeRun = await initial.worker.createRun({ runId: active.runId });
        await activeRun.startAsync({ inputData: { revisionId: active.id, leaseVersion: active.leaseVersion } });
        await until(
          () => (server.calls.some(call => call.path === '/extract') ? true : undefined),
          'the live worker to submit',
        );

        clock += 120_000;
        await writeFile(join(root, 'unrelated.pdf'), pdf('unrelated'));
        const added = (await list(localSource(root))).get('unrelated.pdf')!;
        restarted = await openIntake(config);
        const scan = await restarted.scan();
        assert.equal(scan.queued, 3);
        assert.equal(scan.failed, 0);

        for (const state of ['missing', 'pending']) {
          const before = claims.get(state)!;
          const after = await completed(restarted, files.get(state)!, 'completed');
          assert.equal(after.runId, before.runId);
          assert.equal(after.leaseVersion, before.leaseVersion + 1);
          assert.notEqual(after.ownerToken, before.ownerToken);
          const now = new Date(clock).toISOString();
          assert.equal(
            await restarted.registry.authorizeStart(before.id, before.runId, before.leaseVersion, now, now),
            false,
          );
          assert.equal(await restarted.registry.beginWork(before.id, before.runId), undefined);
          assert.equal(
            await restarted.registry.finishWork(before, { issueCode: 'workflow_ended', hold: false }),
            false,
          );
        }
        for (const [state, native] of [
          ['active', 'running'],
          ['suspended', 'suspended'],
          ['terminal', 'canceled'],
          ['waiting', 'waiting'],
        ]) {
          const before = claims.get(state)!;
          assert.equal((await restarted.worker.getWorkflowRunById(before.runId))?.status, native);
          const saved = await restarted.registry.getRevision(before.id);
          assert.equal(saved?.leaseVersion, before.leaseVersion);
          assert.equal(saved?.ownerToken, before.ownerToken);
          if (state === 'suspended') assert.equal(saved?.holdsCapacity, 0);
        }
        assert.equal((await completed(restarted, added)).status, 'completed');
        await restarted.mastra.restartAllActiveWorkflowRuns();
        const recoveredNatively = await completed(restarted, files.get('waiting')!, 'completed');
        assert.equal(recoveredNatively.runId, claims.get('waiting')!.runId);
        assert.equal(recoveredNatively.leaseVersion, claims.get('waiting')!.leaseVersion);
        activeJob.release();
        assert.equal((await completed(restarted, files.get('active')!)).status, 'completed');
        assert.equal(server.calls.filter(call => call.path === '/extract').length, 5);
      } finally {
        activeJob.release();
        await restarted?.close();
        await initial.close();
      }
      await verifyDelayedDispatch(join(root, 'handoff'), env, server);
    },
    async call => {
      if (call.extract?.input === 'reducto://upload-1.pdf') await activeJob.wait;
    },
  );
});

async function verifyDelayedDispatch(root: string, env: NodeJS.ProcessEnv, server: Server) {
  await mkdir(root);
  await writeFile(join(root, 'delayed.pdf'), pdf('Delayed after SQL preflight but before native ownership'));
  const file = (await list(localSource(root))).get('delayed.pdf')!;
  const previousRequests = server.calls.length;
  let clock = Date.now();
  const options = { root, env, baseURL: server.baseURL, now: () => clock, limit: 1 };
  const scanner = await openIntake(options);
  const recovery = await openIntake(options);
  const releaseStart = gate();
  const releaseRecovery = gate();
  let authorized = false;
  let rotated: RevisionClaim | undefined;
  const authorizeStart = scanner.registry.authorizeStart.bind(scanner.registry);
  const reserveRecovery = recovery.registry.reserveRecovery.bind(recovery.registry);

  scanner.registry.authorizeStart = async (...args) => {
    const result = await authorizeStart(...args);
    authorized = result;
    await releaseStart.wait;
    return result;
  };
  recovery.registry.reserveRecovery = async (...args) => {
    const result = await reserveRecovery(...args);
    rotated = result;
    await releaseRecovery.wait;
    return result;
  };

  let oldScan: ReturnType<Intake['scan']> | undefined;
  let recoveringScan: ReturnType<Intake['scan']> | undefined;
  try {
    oldScan = scanner.scan();
    await until(() => authorized || undefined, 'the original scan to finish its SQL preflight');
    const original = await scanner.registry.findRevision(identity(file));
    assert.ok(original);
    clock += 61_000;
    recoveringScan = recovery.scan();
    const replacement = await until(() => rotated, 'recovery to rotate the dispatch fence');
    assert.equal(replacement.runId, original.runId);
    assert.equal(replacement.leaseVersion, original.leaseVersion + 1);
    assert.equal(await recovery.registry.beginWork(original.id, randomUUID()), undefined);

    releaseStart.release();
    assert.equal((await oldScan).queued, 1);
    const executed = await completed(scanner, file, 'completed');
    assert.equal(executed.runId, original.runId);
    assert.equal(executed.leaseVersion, replacement.leaseVersion);
    assert.equal(executed.ownerToken, replacement.ownerToken);
    assert.equal(await scanner.registry.finishWork(original, { issueCode: 'workflow_ended', hold: false }), false);

    releaseRecovery.release();
    assert.equal((await recoveringScan).failed, 0);
    assert.equal((await recovery.registry.getAttempt(original.id))?.status, 'completed');
    assert.equal((await recovery.worker.getWorkflowRunById(original.runId))?.status, 'success');
    assert.deepEqual(
      server.calls.slice(previousRequests).map(call => call.path),
      ['/upload', '/extract'],
    );
  } finally {
    releaseStart.release();
    releaseRecovery.release();
    await Promise.allSettled([oldScan, recoveringScan]);
    await Promise.all([scanner.close(), recovery.close()]);
  }
}

journey('links_duplicate_and_preserves_prior_revision', async ({ root, env }) => {
  await withReducto(async server => {
    const options = { root, env, baseURL: server.baseURL, limit: 6 };
    const app = await openIntake(options);
    const concurrent = await openIntake(options);
    try {
      await writeFile(join(root, 'original.pdf'), pdf('same bytes'));
      await writeFile(join(root, 'editable.pdf'), pdf('version one'));
      const first = await list(localSource(root));
      await app.scan();
      const original = await completed(app, first.get('original.pdf')!, 'completed');
      const older = await completed(app, first.get('editable.pdf')!, 'completed');

      await rename(join(root, 'original.pdf'), join(root, 'renamed.pdf'));
      await writeFile(join(root, 'editable.pdf'), pdf('different version two'));
      await writeFile(join(root, 'copy-a.pdf'), pdf('new identical copies'));
      await writeFile(join(root, 'copy-b.pdf'), pdf('new identical copies'));
      const later = await list(localSource(root));
      await Promise.all([app.scan(), concurrent.scan()]);
      const renamed = await completed(app, later.get('renamed.pdf')!, 'duplicate');
      assert.equal(renamed.canonicalRevisionId, original.id);

      const changed = await completed(app, later.get('editable.pdf')!, 'completed');
      assert.notEqual(changed.id, older.id);
      for (const prior of [original, older]) {
        assert.equal((await concurrent.registry.getRevision(prior.id))?.status, 'completed');
        assert.equal((await concurrent.registry.getAttempt(prior.id))?.status, 'completed');
      }
      const duplicates = await Promise.all(['copy-a.pdf', 'copy-b.pdf'].map(name => completed(app, later.get(name)!)));
      const canonical = duplicates.find(item => item.status === 'completed');
      assert.ok(canonical);
      assert.equal(duplicates.find(item => item.status === 'duplicate')?.canonicalRevisionId, canonical.id);
      assert.equal(server.calls.filter(call => call.path === '/extract').length, 4);
    } finally {
      await Promise.all([concurrent.close(), app.close()]);
    }
  });
});

journey('admits_current_revisions_after_a_configuration_change', async ({ root, env, t }) => {
  for (const oldState of ['completed', 'missing', 'pending', 'changed-source', 'suspended', 'active']) {
    await t.test(oldState, async () => {
      const beforeRoot = join(root, oldState);
      const afterRoot = oldState === 'changed-source' ? join(root, 'replacement-source') : beforeRoot;
      await mkdir(beforeRoot);
      await writeFile(join(beforeRoot, 'document.pdf'), pdf('document from the first deployment'));
      if (afterRoot !== beforeRoot) {
        await mkdir(afterRoot);
        await writeFile(join(afterRoot, 'document.pdf'), pdf('document from the replacement source'));
      }

      const paid = gate();
      let clock = Date.now();
      await withReducto(
        async server => {
          const profileId = `configuration-${oldState}`;
          const options = { env, baseURL: server.baseURL, profileId, limit: 1, now: () => clock };
          const prior = await openIntake({ ...options, root: beforeRoot });
          const currentSource = localSource(afterRoot, afterRoot === beforeRoot ? undefined : 'replacement-input');
          const currentVersion = afterRoot === beforeRoot ? 'v2' : 'v1';
          const current = await openIntake({
            ...options,
            root: afterRoot,
            source: currentSource,
            schemaVersion: currentVersion,
          });
          try {
            const beforeFile = (await list(localSource(beforeRoot))).get('document.pdf')!;
            const before = identity(beforeFile, { pipelineId: profileId });
            const afterFile = (await list(currentSource)).get('document.pdf')!;
            const after = identity(afterFile, {
              pipelineId: profileId,
              sourceId: currentSource.id,
              schemaVersion: currentVersion,
            });
            let old: RevisionClaim;

            if (oldState === 'completed' || oldState === 'active') {
              assert.equal((await prior.scan()).queued, 1);
              if (oldState === 'completed') {
                old = await completedRevision(prior, before, 'completed');
              } else {
                old = await until(async () => {
                  const revision = await prior.registry.findRevision(before);
                  const attempt = revision && (await prior.registry.getAttempt(revision.id));
                  return attempt?.status === 'intent' ? revision : undefined;
                }, 'the old deployment to persist its active extraction');
              }
            } else {
              const claim = await prior.registry.reserveDispatch(
                {
                  ...before,
                  runId: randomUUID(),
                  ownerToken: randomUUID(),
                  leaseExpiresAt: new Date(clock + 30_000).toISOString(),
                },
                1,
              );
              assert.ok(claim);
              old = claim;
              if (oldState === 'pending') await prior.worker.createRun({ runId: old.runId });
              if (oldState === 'suspended') {
                const store = await prior.database.storage.getStore('workflows');
                assert.ok(store);
                await store.persistWorkflowSnapshot({
                  workflowName: DOCUMENT_WORKFLOW_ID,
                  runId: old.runId,
                  snapshot: {
                    status: 'suspended',
                    runId: old.runId,
                    value: {},
                    context: {},
                    activePaths: [],
                    activeStepsPath: {},
                    suspendedPaths: {},
                    waitingPaths: {},
                    serializedStepGraph: [],
                    resumeLabels: {},
                    timestamp: clock,
                  },
                });
              }
            }

            assert.equal(old.holdsCapacity, 1);
            const snapshot = await prior.worker.getWorkflowRunById(old.runId);
            let attempt = await prior.registry.getAttempt(old.id);
            if (oldState !== 'suspended') clock += 120_000;
            if (oldState === 'active') {
              assert.equal(snapshot?.status, 'running');
              assert.deepEqual(await current.scan(), { scanned: 1, queued: 0, skipped: 1, failed: 0 });
              assert.deepEqual(await current.registry.getRevision(old.id), old);
              assert.deepEqual(await current.registry.getAttempt(old.id), attempt);
              assert.equal((await current.worker.getWorkflowRunById(old.runId))?.status, 'running');
              paid.release();
              old = await completedRevision(prior, before, 'completed');
              attempt = await prior.registry.getAttempt(old.id);
              assert.equal(attempt?.status, 'completed');
            }
            const requests = server.calls.length;
            assert.deepEqual(await current.scan(), { scanned: 1, queued: 1, skipped: 0, failed: 0 });
            const admitted = await completedRevision(current, after, 'completed');
            assert.notEqual(admitted.runId, old.runId);
            assert.deepEqual(await current.registry.getRevision(old.id), { ...old, holdsCapacity: 0 });
            assert.deepEqual(await current.registry.getAttempt(old.id), attempt);
            assert.equal(
              (await current.worker.getWorkflowRunById(old.runId))?.status,
              oldState === 'active' ? 'success' : snapshot?.status,
            );
            assert.deepEqual(
              server.calls.slice(requests).map(call => call.path),
              ['/upload', '/extract'],
            );

            if (oldState === 'pending') {
              const timeBeforeExpiry = new Date(clock - 120_000).toISOString();
              assert.equal(
                await prior.registry.authorizeStart(
                  old.id,
                  old.runId,
                  old.leaseVersion,
                  timeBeforeExpiry,
                  old.leaseExpiresAt,
                ),
                false,
              );
              assert.equal((await prior.scan()).queued, 1);
              const resumed = await completedRevision(prior, before, 'completed');
              assert.equal(resumed.runId, old.runId);
            }
          } finally {
            paid.release();
            await Promise.all([current.close(), prior.close()]);
          }
        },
        async call => {
          if (oldState === 'active' && call.extract?.input === 'reducto://upload-1.pdf') await paid.wait;
        },
      );
    });
  }
});

journey('restores_authorized_dispatch_after_replacing_its_profile', async ({ root, env }) => {
  const acquire = gate();
  const paid = gate();
  let clock = Date.now();
  await withReducto(
    async server => {
      await writeFile(join(root, 'document.pdf'), pdf('A dispatch crossing a profile change'));
      const file = (await list(localSource(root))).get('document.pdf')!;
      const before = identity(file);
      const after = identity(file, { schemaVersion: 'v2' });
      const options = { root, env, baseURL: server.baseURL, now: () => clock, limit: 1 };
      const prior = await openIntake(options);
      const replacement = await openIntake({ ...options, schemaVersion: 'v2' });
      let restored: Intake | undefined;
      let originalScan: ReturnType<Intake['scan']> | undefined;
      let acquiring: string | undefined;
      try {
        const store = await prior.database.storage.getStore('workflows');
        assert.ok(store);
        const claimOwnership = store.claimRunOwnership.bind(store);
        store.claimRunOwnership = async args => {
          const revision = await prior.registry.findRevision(before);
          if (args.runId === revision?.runId) {
            acquiring = args.runId;
            await acquire.wait;
          }
          return claimOwnership(args);
        };

        // The original start passed onStart and is about to take native ownership.
        originalScan = prior.scan();
        const originalRunId = await until(() => acquiring, 'the original document run to reach native ownership');
        const original = await prior.registry.findRevision(before);
        assert.equal(original?.runId, originalRunId);
        assert.equal((await prior.worker.getWorkflowRunById(originalRunId))?.status, 'pending');

        clock += 61_000;
        assert.deepEqual(await replacement.scan(), { scanned: 1, queued: 1, skipped: 0, failed: 0 });
        await until(
          () => (server.calls.some(call => call.path === '/extract') ? true : undefined),
          'replacement extraction',
        );
        const current = await replacement.registry.findRevision(after);
        assert.ok(current);
        assert.notEqual(current.runId, originalRunId);
        assert.equal((await replacement.worker.getWorkflowRunById(current.runId))?.status, 'running');

        acquire.release();
        assert.deepEqual(await originalScan, { scanned: 1, queued: 1, skipped: 0, failed: 0 });
        const settled = await until(async () => {
          const run = await prior.worker.getWorkflowRunById(originalRunId);
          const owner = await store.getRunOwnership({ runId: originalRunId });
          return !owner?.live && run && ['success', 'failed', 'suspended'].includes(run.status) ? run : undefined;
        }, 'the original start to settle while replacement capacity is occupied');

        restored = await openIntake(options);
        assert.equal(settled.status, 'suspended');
        assert.deepEqual(await restored.scan(), { scanned: 1, queued: 0, skipped: 1, failed: 0 });
        for (const app of [restored, replacement]) {
          const run = await app.worker.createRun({ runId: originalRunId });
          assert.equal((await run.resume({})).status, 'suspended');
        }
        assert.deepEqual(
          server.calls.map(call => call.path),
          ['/upload', '/extract'],
        );
        assert.equal(await restored.registry.getAttempt(original.id), undefined);

        paid.release();
        assert.equal((await completedRevision(replacement, after, 'completed')).runId, current.runId);
        assert.deepEqual(await restored.scan(), { scanned: 1, queued: 1, skipped: 1, failed: 0 });
        const recovered = await completedRevision(restored, before, 'completed');
        assert.equal(recovered.runId, originalRunId);
        assert.equal((await restored.registry.getAttempt(recovered.id))?.status, 'completed');
        assert.equal((await restored.worker.getWorkflowRunById(originalRunId))?.status, 'success');
        assert.deepEqual(await restored.scan(), { scanned: 1, queued: 0, skipped: 1, failed: 0 });
        assert.deepEqual(
          server.calls.map(call => call.path),
          ['/upload', '/extract', '/upload', '/extract'],
        );
      } finally {
        acquire.release();
        paid.release();
        await Promise.allSettled([originalScan]);
        await Promise.all([restored?.close(), replacement.close(), prior.close()]);
      }
    },
    async call => {
      if (call.extract?.input === 'reducto://upload-1.pdf') await paid.wait;
    },
  );
});

journey('restores_native_restarts_after_replacing_their_profile', async ({ root, cwd, env, t }) => {
  for (const checkpoint of ['download', 'waiting', 'known', 'unknown']) {
    await t.test(checkpoint, async () => {
      const folder = join(root, checkpoint);
      await mkdir(folder);
      await writeFile(join(folder, 'document.pdf'), pdf(`Interrupted at ${checkpoint}`));
      const file = (await list(localSource(folder))).get('document.pdf')!;
      const profileId = `interrupted-${checkpoint}`;
      const before = identity(file, { pipelineId: profileId });
      const after = identity(file, { pipelineId: profileId, schemaVersion: 'v2' });
      const paid = gate();
      const originalSubmitted = checkpoint === 'known' || checkpoint === 'unknown';
      const originalRequests = originalSubmitted ? ['/upload', '/extract'] : [];
      const clockBeforeRestart = Date.now();
      let clock = clockBeforeRestart + 120_000;
      await withReducto(
        async server => {
          const options = { root: folder, env, baseURL: server.baseURL, now: () => clock, limit: 1, profileId };
          const replacement = await openIntake({ ...options, schemaVersion: 'v2' });
          const runCountBefore = (await replacement.worker.listWorkflowRuns()).total;
          const childArgs = [folder, server.baseURL, '30000', checkpoint, profileId];
          const originalProcess = startIntakeProcess(cwd, env, childArgs);
          let restored: Intake | undefined;
          try {
            if (checkpoint === 'unknown') {
              await until(
                () => server.calls.find(call => call.path === '/extract' && call.responseStalled),
                'the first paid submission to reach the provider',
              );
            } else {
              assert.equal(await originalProcess.waitForCheckpoint(), checkpoint);
            }
            const original = await replacement.registry.findRevision(before);
            const store = await replacement.database.storage.getStore('workflows');
            assert.ok(original && store);
            const waiting = checkpoint === 'waiting';
            const nativeStatus = waiting ? 'waiting' : 'running';
            assert.equal(original.status, waiting ? 'dispatching' : 'processing');
            assert.equal(original.holdsCapacity, 1);
            assert.equal((await replacement.worker.getWorkflowRunById(original.runId))?.status, nativeStatus);
            const attempt = await replacement.registry.getAttempt(original.id);
            assert.equal(attempt?.status, originalSubmitted ? 'intent' : undefined);
            assert.equal(
              attempt?.providerJobId,
              checkpoint === 'known' ? 'job-1' : originalSubmitted ? null : undefined,
            );
            assert.deepEqual(
              server.calls.map(call => call.path),
              originalRequests,
            );

            const owner = await store.getRunOwnership({ runId: original.runId });
            assert.ok(owner?.live);
            await replacement.mastra.restartAllActiveWorkflowRuns();
            assert.deepEqual(await replacement.scan(), { scanned: 1, queued: 0, skipped: 1, failed: 0 });
            assert.deepEqual(await replacement.registry.getRevision(original.id), original);
            assert.equal((await replacement.worker.getWorkflowRunById(original.runId))?.status, nativeStatus);

            await originalProcess.stop();
            // Model expiry of the dead process's native lease while leaving its saved snapshot intact.
            if ((await store.getRunOwnership({ runId: original.runId }))?.live) {
              assert.equal(await store.releaseRunOwnership(owner), true);
            }
            await replacement.mastra.restartAllActiveWorkflowRuns();
            assert.equal((await replacement.worker.getWorkflowRunById(original.runId))?.status, 'suspended');
            assert.equal((await replacement.registry.getRevision(original.id))?.status, original.status);
            assert.deepEqual(await replacement.registry.getAttempt(original.id), attempt);
            if (!waiting) {
              assert.equal(
                await replacement.registry.finishWork(original, { issueCode: 'workflow_ended', hold: false }),
                false,
              );
            }
            assert.deepEqual(
              server.calls.map(call => call.path),
              originalRequests,
            );

            assert.deepEqual(await replacement.scan(), { scanned: 1, queued: 1, skipped: 0, failed: 0 });
            await until(
              () =>
                server.calls.filter(call => call.path === '/extract').length === (originalSubmitted ? 2 : 1)
                  ? true
                  : undefined,
              'the replacement profile to occupy the only slot',
            );
            const current = await replacement.registry.findRevision(after);
            assert.ok(current);
            assert.notEqual(current.runId, original.runId);
            assert.equal(current.holdsCapacity, 1);
            assert.equal((await replacement.registry.getRevision(original.id))?.holdsCapacity, 0);

            restored = await openIntake(options);
            assert.deepEqual(await restored.scan(), { scanned: 1, queued: 0, skipped: 1, failed: 0 });
            for (const app of [restored, replacement]) {
              const run = await app.worker.createRun({ runId: original.runId });
              assert.equal((await run.resume({})).status, 'suspended');
            }
            assert.deepEqual(await restored.registry.getAttempt(original.id), attempt);
            const replacementRequests = [...originalRequests, '/upload', '/extract'];
            assert.deepEqual(
              server.calls.map(call => call.path),
              replacementRequests,
            );

            paid.release();
            assert.equal((await completedRevision(replacement, after, 'completed')).runId, current.runId);
            await until(
              async () => !(await store.getRunOwnership({ runId: current.runId }))?.live || undefined,
              'the replacement workflow to release native ownership',
            );
            if (checkpoint === 'download') {
              const interruptedResume = startIntakeProcess(cwd, env, [
                folder,
                server.baseURL,
                '30000',
                'resume',
                profileId,
                original.runId,
                String(clock),
              ]);
              try {
                assert.equal(await interruptedResume.waitForCheckpoint(), 'resume');
                const reserved = await restored.registry.getRevision(original.id);
                assert.equal(reserved?.leaseVersion, original.leaseVersion + 1);
                assert.equal(reserved?.holdsCapacity, 1);
                assert.equal((await restored.worker.getWorkflowRunById(original.runId))?.status, 'suspended');
              } finally {
                await interruptedResume.stop();
              }
              assert.deepEqual(await restored.scan(), { scanned: 1, queued: 0, skipped: 1, failed: 0 });
              assert.deepEqual(
                server.calls.map(call => call.path),
                replacementRequests,
              );
              clock += 61_000;
            }

            assert.deepEqual(await restored.scan(), { scanned: 1, queued: 1, skipped: 1, failed: 0 });
            const recovered = await completedRevision(
              restored,
              before,
              checkpoint === 'unknown' ? 'held' : 'completed',
            );
            assert.equal(recovered.runId, original.runId);
            assert.equal(recovered.leaseVersion, original.leaseVersion + (checkpoint === 'download' ? 2 : 1));
            assert.equal((await restored.worker.getWorkflowRunById(original.runId))?.status, 'success');
            assert.equal((await restored.worker.listWorkflowRuns()).total, runCountBefore + 2);
            const finalRequests =
              checkpoint === 'known' ? ['/job/job-1'] : checkpoint === 'unknown' ? [] : ['/upload', '/extract'];
            assert.deepEqual(
              server.calls.map(call => call.path),
              [...replacementRequests, ...finalRequests],
            );
            const recoveredAttempt = await restored.registry.getAttempt(original.id);
            assert.equal(recoveredAttempt?.status, checkpoint === 'unknown' ? 'held' : 'completed');
            if (checkpoint === 'unknown') {
              assert.equal(recovered.issueCode, 'provider_outcome_unknown');
              assert.equal(recoveredAttempt?.providerJobId, null);
            }
            if (checkpoint === 'known') assert.equal(recoveredAttempt?.providerJobId, 'job-1');
          } finally {
            paid.release();
            await originalProcess.stop();
            await Promise.all([restored?.close(), replacement.close()]);
          }
        },
        async (call, calls) => {
          if (call.path === '/job/job-1') return { status: 'Completed', type: 'Extract', result: extraction('job-1') };
          if (call.path !== '/extract') return;
          const submission = calls.filter(item => item.path === '/extract').length;
          if (checkpoint === 'unknown' && submission === 1) return stallResponse;
          if (submission === (originalSubmitted ? 2 : 1)) await paid.wait;
        },
      );
    });
  }
});

test('local discovery and download agree on filename separators', async t => {
  const root = await mkdtemp(join(tmpdir(), 'local-names-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const source = localSource(root);
  const limits = { maxBytes: 1000, maxConcurrentRuns: 1 };
  const file = 'batch\\01.pdf';
  const unsafe = ['.', '..', 'dir/child', 'bad\0name'];
  if (process.platform === 'win32') unsafe.push(file);
  else {
    const bytes = pdf('regular document');
    await writeFile(join(root, file), bytes);
    const revision = (await list(source)).get(file);
    assert.ok(revision);
    assert.deepEqual((await source.download(revision, limits)).bytes, bytes);
  }
  for (const fileId of unsafe) {
    await assert.rejects(source.download({ fileId, sourceRevision: 'invalid' }, limits), { code: 'source_unsafe' });
  }
});

journey('refuses_unsafe_or_changed_source_content', async ({ root, cwd, env }) => {
  const local = localSource(root);
  const outside = join(cwd, 'outside.pdf');
  await writeFile(outside, pdf('external data'));
  await symlink(outside, join(root, 'escape.pdf'));
  await writeFile(join(root, 'large.pdf'), Buffer.alloc(1_001));
  await writeFile(join(root, 'wrong-mime.pdf'), 'this is not a PDF');
  await mkdir(join(root, 'nested'));
  await writeFile(join(root, 'nested', 'ignored.pdf'), pdf('not a direct child'));
  await writeFile(join(root, 'changing.pdf'), pdf('before'));
  const before = await list(local);
  let changed = false;
  const changing: DocumentSource = {
    id: local.id,
    download: (revision, limits) => local.download(revision, limits),
    async listPage(cursor) {
      const page = await local.listPage(cursor);
      if (!changed && page.revisions.some(revision => revision.fileId === 'changing.pdf')) {
        await writeFile(join(root, 'changing.pdf'), pdf('changed after listing'));
        changed = true;
      }
      return page;
    },
  };
  await withReducto(async server => {
    const app = await openIntake({ root, env, baseURL: server.baseURL, source: changing, limit: 5 });
    try {
      assert.deepEqual(await app.scan(), { scanned: 4, queued: 4, skipped: 0, failed: 0 });
      for (const [name, code] of [
        ['changing.pdf', 'source_changed'],
        ['escape.pdf', 'source_unsafe'],
        ['large.pdf', 'source_too_large'],
        ['wrong-mime.pdf', 'source_unsupported_mime'],
      ])
        assert.equal((await completed(app, before.get(name)!, 'failed')).issueCode, code);
      assert.equal(server.calls.length, 0);

      const after = await list(local);
      assert.deepEqual(await app.scan(), { scanned: 4, queued: 1, skipped: 3, failed: 0 });
      const current = await completed(app, after.get('changing.pdf')!, 'completed');
      assert.notEqual(current.sourceRevision, before.get('changing.pdf')!.sourceRevision);
      assert.deepEqual(
        server.calls.map(call => call.path),
        ['/upload', '/extract'],
      );
      assert.ok(server.calls[0]!.body.includes(pdf('changed after listing')));
      assert.equal(server.calls[0]!.body.includes(Buffer.from('changing.pdf')), false);
    } finally {
      await app.close();
    }
  });
});

journey('persists_nested_citations_and_missing_scores', async ({ root, env }) => {
  const filename = 'private-input-name.pdf';
  await writeFile(join(root, filename), pdf('private-raw-marker'));
  const file = (await list(localSource(root))).get(filename)!;
  const citation = {
    bbox: { page: 1, original_page: 3, left: 0, top: 0.4, width: 0.2, height: 0.02 },
    content: 'private-citation-excerpt',
    parentBlock: { type: 'Text', content: 'private-parent-context private-citation-excerpt' },
    confidence: 'low',
    granular_confidence: { extract_confidence: 0, parse_confidence: 0.3 },
  };
  const noScore = { ...citation, bbox: { ...citation.bbox, page: 2 }, parentBlock: null, granular_confidence: {} };
  const response = extraction('job-private-reference', {
    'tax/amount~net': { value: 0, citations: [citation] },
    lines: [
      { quantity: { value: null, citations: [] } },
      { label: { value: 'private-extracted-label', citations: [noScore] } },
    ],
  });
  const businessLink = { type: 'url', url: 'https://example.invalid/business-reference' };
  await withReducto(
    async server => {
      const schema = z.object({ type: z.string().optional(), url: z.string().optional() });
      const options = { root, env, baseURL: server.baseURL, schema };
      const initial = await openIntake(options);
      let claim: RevisionClaim;
      const links: RevisionClaim[] = [];
      try {
        await initial.scan();
        claim = await completed(initial, file, 'completed');
        assert.deepEqual(
          server.calls.map(call => call.path),
          ['/upload', '/extract'],
        );
        assert.match(server.calls[0]!.contentType ?? '', /^multipart\/form-data/);
        assert.ok(server.calls[0]!.body.includes(pdf('private-raw-marker')));
        const sent = server.calls[1]!.extract!;
        assert.deepEqual(sent.settings, { citations: { enabled: true, numerical_confidence: true } });
        assert.equal(Object.hasOwn(sent.instructions.schema as object, 'properties'), true);
        assert.match(sent.input, /^reducto:\/\//);
        for (const shape of ['array', 'object']) {
          const name = `business-link-${shape}.pdf`;
          await writeFile(join(root, name), pdf(`Business link returned as a V3 ${shape}`));
          await initial.scan();
          links.push(await completed(initial, (await list(localSource(root))).get(name)!, 'completed'));
        }
      } finally {
        await initial.close();
      }

      const restarted = await openIntake(options);
      try {
        for (const link of links)
          assert.deepEqual((await restarted.registry.getAttempt(link.id))?.values, businessLink);
        assert.deepEqual(
          server.calls.map(call => call.path),
          ['/upload', '/extract', '/upload', '/extract', '/upload', '/extract'],
        );
        const stored = await restarted.registry.getAttempt(claim.id);
        assert.deepEqual(stored, {
          providerId: 'reducto',
          providerJobId: 'job-private-reference',
          status: 'completed',
          usage: { pages: 2, credits: 0 },
          values: { 'tax/amount~net': 0, lines: [{ quantity: null }, { label: 'private-extracted-label' }] },
          evidence: {
            '/tax~1amount~0net': [
              {
                page: 1,
                originalPage: 3,
                bounds: { x: 0, y: 0.4, width: 0.2, height: 0.02 },
                text: 'private-citation-excerpt',
                confidence: { label: 'low', score: 0 },
              },
            ],
            '/lines/1/label': [
              {
                page: 2,
                originalPage: 3,
                bounds: { x: 0, y: 0.4, width: 0.2, height: 0.02 },
                text: 'private-citation-excerpt',
                confidence: { label: 'low', score: null },
              },
            ],
          },
        });
        const snapshots = JSON.stringify(
          await Promise.all([
            restarted.worker.getWorkflowRunById(claim.runId),
            restarted.mastra.getWorkflow(SCAN_WORKFLOW_ID).listWorkflowRuns(),
          ]),
        );
        for (const privateValue of [
          filename,
          root,
          'private-raw-marker',
          'private-citation-excerpt',
          'private-parent-context',
          'private-extracted-label',
          'job-private-reference',
          'reducto-test-key',
          'reducto://',
        ]) {
          assert.equal(snapshots.includes(privateValue), false, 'workflow state contains private data');
        }
      } finally {
        await restarted.close();
      }
    },
    call => {
      if (call.path !== '/extract') return undefined;
      if (call.extract?.input === 'reducto://upload-2.pdf')
        return extraction('job-business-link-array', [businessLink]);
      if (call.extract?.input === 'reducto://upload-3.pdf') return extraction('job-business-link-object', businessLink);
      return response;
    },
  );
});

journey('holds_ambiguous_paid_extraction', async ({ root, cwd, env }) => {
  await writeFile(join(root, 'a-unknown.pdf'), pdf('lost response fixture'));
  await writeFile(join(root, 'b-known.pdf'), pdf('known job fixture'));
  const files = await list(localSource(root));
  let jobReads = 0;
  const observer = openDatabase(env);
  const observedRegistry = new SqlDocumentRegistry(observer.registry);
  const intentAtSubmission: (string | undefined)[] = [];
  const providerTimeout = 500;
  let stalledPaidResponse: ProviderRequest | undefined;
  let stalledReadResponse: ProviderRequest | undefined;
  let stalledUploadResponse: ProviderRequest | undefined;
  let canceledReadResponse: ProviderRequest | undefined;
  const signedJobId = 'job-of-v3-signed-result';
  let signedJobReads = 0;
  const rejectedJobId = 'job-of-definitively-rejected-extraction';
  let rejectedJobReads = 0;
  let signedUrl: string;
  const signedCarrier = () => ({ result_id: 'v3-signed-result', type: 'url', url: signedUrl });
  await withReducto(
    async server => {
      signedUrl = new URL('/unexpected-signed-content?signature=fixture', server.baseURL).href;
      await execFile(process.execPath, [intakeFixture, root, server.baseURL, String(providerTimeout)], {
        cwd,
        env: { PATH: process.env.PATH, MASTRA_TELEMETRY_DISABLED: '1', ...env },
        timeout: 20_000,
      });
      assert.deepEqual(intentAtSubmission, ['intent', 'intent']);
      let clock = Date.now() + 120_000;
      const restarted = await openIntake({ root, env, baseURL: server.baseURL, now: () => clock, providerTimeout });
      try {
        const unknown = await completed(restarted, files.get('a-unknown.pdf')!, 'held');
        const known = await completed(restarted, files.get('b-known.pdf')!, 'held');
        assert.equal(unknown.issueCode, 'provider_outcome_unknown');
        assert.equal((await restarted.registry.getAttempt(unknown.id))?.providerJobId, null);
        assert.equal((await restarted.registry.getAttempt(known.id))?.providerJobId, 'job-of-known-extract');
        assert.equal(server.calls.filter(call => call.path === '/extract').length, 2);
        assert.equal(server.calls.filter(call => call.path === '/upload').length, 2);
        await until(
          () => stalledPaidResponse?.responseClosed || undefined,
          'the stuck extraction response to be aborted',
        );

        for (const count of [1, 2, 3, 4]) {
          await restarted.scan();
          assert.equal(jobReads, count);
          assert.equal((await restarted.registry.getAttempt(known.id))?.status, 'held');
          assert.equal((await restarted.registry.getAttempt(known.id))?.values, null);
          clock += 120_000;
        }
        await restarted.scan();
        assert.equal(jobReads, 6);
        await until(() => stalledReadResponse?.responseClosed || undefined, 'the stuck GET response to be aborted');
        assert.equal((await restarted.registry.getAttempt(unknown.id))?.status, 'held');
        assert.equal((await restarted.registry.getAttempt(known.id))?.status, 'completed');
        assert.equal((await completed(restarted, files.get('b-known.pdf')!, 'completed')).id, known.id);
        assert.equal(await restarted.registry.getRevision(unknown.id).then(item => item?.runId), unknown.runId);
        assert.equal((await restarted.worker.listWorkflowRuns()).total, 2);
        assert.deepEqual(
          server.calls.slice(4).map(call => [call.method, call.path]),
          [
            ['GET', '/job/job-of-known-extract'],
            ['GET', '/job/job-of-known-extract'],
            ['GET', '/job/job-of-known-extract'],
            ['GET', '/job/job-of-known-extract'],
            ['GET', '/job/job-of-known-extract'],
            ['GET', '/job/job-of-known-extract'],
          ],
        );
        const earlierRequests = server.calls.length;
        await writeFile(join(root, 'upload-stall.pdf'), pdf('upload response stalls'));
        await writeFile(join(root, 'redirect.pdf'), pdf('paid response redirects'));
        await restarted.scan();
        const added = await list(localSource(root));
        const uploadFailure = await completed(restarted, added.get('upload-stall.pdf')!, 'failed');
        assert.equal(uploadFailure.issueCode, 'provider_upload_failed');
        await until(
          () => stalledUploadResponse?.responseClosed || undefined,
          'the stuck upload response to be aborted',
        );
        const redirect = await completed(restarted, added.get('redirect.pdf')!, 'held');
        assert.equal(redirect.issueCode, 'provider_outcome_unknown');
        await restarted.scan();
        const paths = server.calls
          .slice(earlierRequests)
          .map(call => call.path)
          .sort();
        assert.deepEqual(paths, ['/extract', '/upload', '/upload']);

        const signedRequests = server.calls.length;
        await writeFile(join(root, 'signed-result.pdf'), pdf('provider returns a signed V3 result'));
        await restarted.scan();
        const signedFile = (await list(localSource(root))).get('signed-result.pdf')!;
        const signed = await completed(restarted, signedFile);
        assert.equal(signed.status, 'held');
        assert.equal(signed.issueCode, 'provider_invalid_response');
        assert.equal((await restarted.registry.getAttempt(signed.id))?.providerJobId, signedJobId);

        clock += 120_000;
        await restarted.scan();
        const held = await restarted.registry.getRevision(signed.id);
        const signedAttempt = await restarted.registry.getAttempt(signed.id);
        assert.equal(held?.status, 'held');
        assert.equal(signedAttempt?.status, 'held');
        assert.equal(signedAttempt?.values, null);
        const saved = JSON.stringify([
          held,
          signedAttempt,
          await restarted.worker.getWorkflowRunById(signed.runId),
          await restarted.mastra.getWorkflow(SCAN_WORKFLOW_ID).listWorkflowRuns(),
        ]);
        assert.equal(saved.includes(signedUrl), false, 'a signed result URL escaped the SDK response');
        assert.deepEqual(
          server.calls.slice(signedRequests).map(call => [call.method, call.path]),
          [
            ['POST', '/upload'],
            ['POST', '/extract'],
            ['GET', `/job/${signedJobId}`],
          ],
        );

        const provider = new ReductoProvider('reducto', { apiKey: 'reducto-test-key', baseURL: server.baseURL });
        const controller = new AbortController();
        const canceled = assert.rejects(provider.retrieve('job-canceled-read', controller.signal), {
          message: 'provider_outcome_unknown',
        });
        try {
          await until(() => canceledReadResponse?.responseStalled || undefined, 'the GET response body to stall');
        } finally {
          controller.abort();
          await canceled;
        }
        await until(
          () => canceledReadResponse?.responseClosed || undefined,
          'the parent abort to close the GET response',
        );
        assert.equal(server.calls.filter(call => call.path === '/job/job-canceled-read').length, 1);

        const rejectionRequests = server.calls.length;
        await writeFile(join(root, 'rejected-job.pdf'), pdf('known job that is definitively rejected'));
        const rejectedFile = (await list(localSource(root))).get('rejected-job.pdf')!;
        await restarted.scan();
        const pendingRejection = await completed(restarted, rejectedFile, 'held');
        assert.equal((await restarted.registry.getAttempt(pendingRejection.id))?.providerJobId, rejectedJobId);
        const store = await restarted.database.storage.getStore('workflows');
        assert.ok(store);
        const savedRun = await until(async () => {
          const owner = await store.getRunOwnership({ runId: pendingRejection.runId });
          if (owner?.live) return;
          return (
            (await store.getWorkflowRunById({
              runId: pendingRejection.runId,
              workflowName: DOCUMENT_WORKFLOW_ID,
            })) ?? undefined
          );
        }, 'the provider-deferred run to release native ownership');
        assert.equal((await restarted.worker.getWorkflowRunById(pendingRejection.runId))?.status, 'suspended');

        clock += 120_000;
        await restarted.scan();
        assert.equal(rejectedJobReads, 1);
        const stillHeld = await restarted.registry.getRevision(pendingRejection.id);
        assert.equal(stillHeld?.status, 'held');
        assert.equal(stillHeld?.holdsCapacity, 0);
        assert.deepEqual(
          await store.getWorkflowRunById({
            runId: pendingRejection.runId,
            workflowName: DOCUMENT_WORKFLOW_ID,
          }),
          savedRun,
        );

        const finishWork = restarted.registry.finishWork.bind(restarted.registry);
        let commitAcknowledgementLost = false;
        restarted.registry.finishWork = async (...args) => {
          const [claim, outcome, expectedStatus] = args;
          const committed = await finishWork(...args);
          if (
            claim.id === pendingRejection.id &&
            expectedStatus === 'held' &&
            committed &&
            'issueCode' in outcome &&
            outcome.issueCode === 'provider_rejected'
          ) {
            commitAcknowledgementLost = true;
            throw new Error('Simulated lost acknowledgement of the provider rejection commit.');
          }
          return committed;
        };
        clock += 120_000;
        const failedScan = await restarted.scan();
        assert.equal(failedScan.failed, 1);
        assert.ok(commitAcknowledgementLost);
        const failed = await restarted.registry.getRevision(pendingRejection.id);
        assert.equal(failed?.status, 'failed');
        assert.equal(failed?.issueCode, 'provider_rejected');
        assert.equal(failed?.holdsCapacity, 0);
        assert.equal((await restarted.registry.getAttempt(pendingRejection.id))?.status, 'failed');
        assert.deepEqual(
          await store.getWorkflowRunById({
            runId: pendingRejection.runId,
            workflowName: DOCUMENT_WORKFLOW_ID,
          }),
          savedRun,
        );

        assert.equal((await restarted.scan()).failed, 0);
        const settled = await completed(restarted, rejectedFile, 'failed');
        assert.equal(settled.id, pendingRejection.id);
        assert.equal(settled.runId, pendingRejection.runId);
        const terminal = await restarted.worker.getWorkflowRunById(settled.runId);
        assert.equal(terminal?.status, 'success');
        assert.deepEqual(terminal?.result, { revisionId: settled.id, status: 'failed', code: 'provider_rejected' });
        assert.equal(await restarted.registry.findReceipt(settled.id, 'future-archive'), undefined);
        assert.deepEqual(
          server.calls
            .slice(rejectionRequests)
            .filter(call => ['/upload', '/extract', `/job/${rejectedJobId}`].includes(call.path))
            .map(call => [call.method, call.path]),
          [
            ['POST', '/upload'],
            ['POST', '/extract'],
            ['GET', `/job/${rejectedJobId}`],
            ['GET', `/job/${rejectedJobId}`],
          ],
        );
      } finally {
        await restarted.close();
      }
    },
    async (call, calls) => {
      if (call.path === '/upload' && call.body.includes(pdf('upload response stalls'))) {
        stalledUploadResponse = call;
        return stallResponse;
      }
      if (call.path === '/extract') {
        const uploadNumber = Number(call.extract?.input.match(/upload-(\d+)/)?.[1]);
        const upload = calls.filter(item => item.path === '/upload')[uploadNumber - 1];
        if (upload?.body.includes(pdf('paid response redirects'))) {
          return { httpStatus: 307, headers: { location: '/unexpected-redirect' }, body: {} };
        }
        if (upload?.body.includes(pdf('provider returns a signed V3 result'))) {
          return extraction(signedJobId, signedCarrier());
        }
        if (upload?.body.includes(pdf('known job that is definitively rejected'))) {
          return { httpStatus: 504, body: { error: { job_id: rejectedJobId } } };
        }
        const lost = upload?.body.includes(pdf('lost response fixture'));
        const file = files.get(lost ? 'a-unknown.pdf' : 'b-known.pdf')!;
        const claim = await observedRegistry.findRevision(identity(file));
        intentAtSubmission.push(claim ? (await observedRegistry.getAttempt(claim.id))?.status : undefined);
        if (lost) {
          stalledPaidResponse = call;
          return stallResponse;
        }
        return {
          httpStatus: 504,
          body: { error: { job_id: 'job-of-known-extract', message: 'private provider diagnostic' } },
        };
      }
      if (call.path === '/job/job-of-known-extract') {
        jobReads++;
        if (jobReads === 1)
          return { status: 'Completed', type: 'Parse', result: { response_type: 'parse', result: {} } };
        if (jobReads === 2)
          return {
            status: 'Completed',
            type: 'Extract',
            result: {
              response_type: 'extract',
              result: { result_id: 'signed-result', type: 'url', url: signedUrl },
            },
          };
        if (jobReads === 3) {
          stalledReadResponse = call;
          return stallResponse;
        }
        if (jobReads === 4) return { httpStatus: 429, headers: { 'retry-after': '60' }, body: {} };
        if (jobReads === 5) return { httpStatus: 503, headers: { 'retry-after-ms': '0' }, body: {} };
        return { status: 'Completed', type: 'Extract', result: extraction('job-of-known-extract') };
      }
      if (call.path === '/job/job-canceled-read') {
        canceledReadResponse = call;
        return stallResponse;
      }
      if (call.path === `/job/${rejectedJobId}`) {
        rejectedJobReads++;
        return { status: rejectedJobReads === 1 ? 'Running' : 'Failed', type: 'Extract' };
      }
      if (call.path === `/job/${signedJobId}`) {
        if (++signedJobReads === 1) {
          return { status: 'Completed', type: 'Extract', result: extraction(signedJobId, signedCarrier()) };
        }
        return { status: 'Running', type: 'Extract' };
      }
    },
  ).finally(() => observer.close());
});
