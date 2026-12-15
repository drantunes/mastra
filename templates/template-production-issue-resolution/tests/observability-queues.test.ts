import type { FactoryStorageOps } from '@mastra/core/storage';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { test } from 'node:test';
import { tables } from '../src/core/contracts/intake-collection-contracts.ts';
import type { Task } from '../src/core/contracts/intake-storage-contracts.ts';
import { connectionSchema } from '../src/core/contracts/observability-config-contracts.ts';
import { createFactoryStorage } from '../src/core/storage.ts';
import { IntakeStorage } from '../src/extensions/observability/storage.ts';
import { claimPageSize, issueActionsIndexed } from '../src/extensions/observability/storage/queue-index.ts';
import { signal } from './helpers/intake-runtime.ts';

const require = createRequire(import.meta.url);
const postgres = process.env.QUEUE_TEST_POSTGRES_URL || process.env.OBSERVABILITY_TEST_POSTGRES_URL;
const median = (values: number[]) => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)];
for (const backend of ['libsql', 'postgres'] as const)
  test(
    `${backend} indexed queues survive upgrades, competing workers and large completed histories`,
    {
      timeout: 120000,
      skip:
        backend === 'postgres' && !postgres ? 'Set QUEUE_TEST_POSTGRES_URL to an isolated PostgreSQL database' : false,
    },
    async t => {
      const root = await mkdtemp(join(tmpdir(), 'observability-queue-'));
      const url = `file:${join(root, 'queues.db')}`;
      const configuration =
        backend === 'libsql'
          ? { provider: 'local' as const, url }
          : { provider: 'postgres' as const, connectionString: postgres! };
      let factory: ReturnType<typeof createFactoryStorage> | undefined;
      let replicaFactory: ReturnType<typeof createFactoryStorage> | undefined;
      t.after(async () => {
        try {
          const results = await Promise.allSettled([replicaFactory?.close(), factory?.close()]);
          const failures = results.filter(result => result.status === 'rejected').map(result => result.reason);
          if (failures.length) throw new AggregateError(failures, 'Queue stores failed to close');
        } finally {
          await rm(root, { recursive: true, force: true });
        }
      });
      factory = createFactoryStorage(configuration);
      replicaFactory = createFactoryStorage(configuration);
      const connection = connectionSchema.parse({
        id: `queue-${randomUUID()}`,
        orgId: 'local',
        provider: 'generic',
        installation: 'installation',
        secretEnv: 'UNUSED',
        projects: ['checkout'],
        policy: { cooldownMs: 0, budget: 10000 },
        applications: [
          {
            project: 'checkout',
            service: 'checkout',
            orgId: 'local',
            userId: 'operator',
            factoryProjectId: 'factory-project',
            repository: 'https://github.com/example/checkout',
            branch: 'main',
            language: 'TypeScript',
            applicationType: 'web',
          },
        ],
      });
      // Construct the pre-upgrade collection through the same public DDL API.
      await factory.ensureCollections([
        {
          name: tables.tasks,
          columns: {
            id: { type: 'text', primaryKey: true },
            connection: { type: 'text' },
            incident: { type: 'text', nullable: true },
            data: { type: 'json' },
          },
          indexes: [{ name: `${tables.tasks}_connection`, columns: ['connection'] }],
        },
      ]);
      const store = new IntakeStorage(factory);
      await store.init([connection]);
      const replica = new IntakeStorage(replicaFactory);
      await replica.init([]);
      const reads: { table: string; returned: number; limit?: number; where: unknown }[] = [];
      let handoffReads = 0;
      const observe = (ops: FactoryStorageOps): FactoryStorageOps =>
        new Proxy(ops, {
          get(target, key) {
            if (key === 'findOne')
              return (table: string, where: Parameters<FactoryStorageOps['findOne']>[1]) => {
                if (table === tables.handoffs) handoffReads++;
                return target.findOne(table, where);
              };
            if (key === 'findMany')
              return async (table: string, where: any, options: any) => {
                const rows = await target.findMany(table, where, options);
                reads.push({ table, returned: rows.length, limit: options?.limit, where });
                return rows;
              };
            const value = Reflect.get(target, key);
            return typeof value === 'function' ? value.bind(target) : value;
          },
        });
      for (const storage of [factory, replicaFactory]) {
        const original = storage.withTransaction.bind(storage);
        storage.withTransaction = (fn, options) => original(ops => fn(observe(ops)), options);
      }
      const emptyCheckpoint = await store.queueMigration(connection.id, 'status');
      assert.equal(emptyCheckpoint.mode, 'compatibility');
      assert.equal(await issueActionsIndexed(factory.ops, connection.id), false);
      await assert.rejects(store.queueMigration(connection.id, 'activate'), /reconciliation/);

      const rolling = { ...connection, id: randomUUID() };
      await store.init([rolling]);
      const admittedDuringUpgrade = await store.receive(rolling, 'generic', 'old-writer', signal('old-writer'));
      const readyDuringUpgrade = await factory.ops.findOne<{ id: string; data: Task }>(tables.tasks, {
        incident: admittedDuringUpgrade.incidentId,
      });
      assert.ok(readyDuringUpgrade);
      await factory.withTransaction(async ops => {
        // This checkpoint could have been created automatically by the previous release.
        await ops.updateMany(
          tables.queueIndex,
          { id: rolling.id },
          { data: { ...emptyCheckpoint, mode: 'indexed', table: 4, complete: true } },
        );
        await ops.deleteMany(tables.tasks, { id: readyDuringUpgrade.id });
        await ops.insertOne(tables.tasks, {
          id: readyDuringUpgrade.id,
          connection: rolling.id,
          incident: admittedDuringUpgrade.incidentId,
          data: readyDuringUpgrade.data,
        });
      });
      await replica.init([rolling]);
      assert.equal((await replica.claim(rolling, 60000, 3))?.task.id, readyDuringUpgrade.id);

      const task = (id: string): Task => ({
        id,
        incidentId: 'historic',
        version: 1,
        status: 'complete',
        attempts: 1,
        due: 0,
        leaseUntil: 0,
      });
      let inserted = 0;
      for (const completed of [0, 1000, 10000]) {
        await factory.withTransaction(async ops => {
          for (; inserted < completed; inserted++) {
            const id = `${connection.id}-completed-${String(inserted).padStart(5, '0')}`;
            // Simulate an old process: JSON remains authoritative, columns default.
            await ops.insertOne(tables.tasks, { id, connection: connection.id, incident: 'historic', data: task(id) });
          }
        });
        await store.queueMigration(connection.id, 'reconcile', 100, true);
        let migration;
        do {
          migration = await store.queueMigration(connection.id, 'backfill', 250);
        } while (!migration.complete);
        await store.queueMigration(connection.id, 'activate');
        if (completed === 0) {
          await replica.init([connection]);
          assert.ok(await issueActionsIndexed(factory.ops, connection.id));
          reads.length = 0;
          await replica.claim(connection, 60000, 3);
          assert.ok(reads.some(read => read.table === tables.tasks && read.limit === claimPageSize));
        }
        const times: number[] = [];
        let bytes = 0;
        for (let call = 0; call < 12; call++) {
          const start = performance.now();
          assert.equal(await store.claim(connection, 60000, 3), undefined);
          if (call >= 3) times.push(performance.now() - start);
          bytes = Buffer.byteLength(JSON.stringify(await store.summary(connection.id)));
        }
        assert.ok(bytes < 2048, 'Normal operator summary must not scale with completed history');
        const legacy = JSON.stringify(await store.snapshot(connection.id));
        if (completed === 10000)
          assert.ok(Buffer.byteLength(legacy) > 1477059, 'Fixture covers the reviewed response size');
        t.diagnostic(
          JSON.stringify({
            backend,
            completed,
            warmups: 3,
            measured: 9,
            idleClaimMedianMs: median(times),
            summaryBytes: bytes,
            legacyBytes: Buffer.byteLength(legacy),
            reviewMedianMs: completed === 10000 ? 19.33 : null,
            reviewBytes: completed === 10000 ? 1477059 : null,
          }),
        );
      }
      await store.queueMigration(connection.id, 'rollback');
      const admitted = await store.receive(connection, 'generic', 'ready', signal('ready'));
      const incidentTasks = await factory.ops.findMany<{ id: string; data: Task }>(tables.tasks, {
        incident: admitted.incidentId,
      });
      const ready = incidentTasks[0];
      assert.ok(ready);
      assert.equal((await store.queueMigration(connection.id, 'status')).mode, 'compatibility');
      await assert.rejects(store.queueMigration(connection.id, 'activate'), /reconciliation/);
      // Resume a partially completed backfill with a new storage instance. A new
      // writer adds work while the sweep is in flight; the final pass covers both.
      await store.queueMigration(connection.id, 'backfill', 17);
      await replica.receive(connection, 'generic', 'during-backfill', signal('during-backfill'));
      let state = await replica.queueMigration(connection.id, 'status');
      while (!state.complete) state = await replica.queueMigration(connection.id, 'backfill', 250);
      const oldId = `${connection.id}-completed-00000`;
      await factory.ops.updateMany(tables.tasks, { id: oldId }, { data: { ...task(oldId), status: 'pending' } });
      await assert.rejects(store.queueMigration(connection.id, 'reconcile'), /active writers/);
      await store.queueMigration(connection.id, 'reconcile', 100, true);
      do {
        state = await store.queueMigration(connection.id, 'backfill', 250);
      } while (!state.complete);
      assert.ok(state.repaired >= 1, 'Final reconciliation catches old-writer changes behind the backfill cursor');
      await store.queueMigration(connection.id, 'activate');
      assert.equal((await store.summary(connection.id)).queueIndex?.mode, 'indexed');
      // Verify old/new runnable sets and ordering after upgrade, including delayed
      // retries and expired claims. All terminal history stays out of the query.
      const all = await factory.ops.findMany<{ id: string; data: Task; runnable: boolean }>(tables.tasks, {
        connection: connection.id,
      });
      assert.deepEqual(
        all
          .filter(row => row.runnable)
          .map(row => row.id)
          .sort(),
        all
          .filter(row => ['pending', 'running'].includes(row.data.status))
          .map(row => row.id)
          .sort(),
      );
      // The two admitted tasks must be claimed by readiness, even when ID order disagrees.
      const pending = all.filter(row => row.runnable && row.id !== oldId).sort((a, b) => (a.id < b.id ? -1 : 1));
      assert.equal(pending.length, 2);
      const [later, earlier] = pending;
      await store.transaction(connection.id, async ops => {
        await ops.updateMany(tables.tasks, { id: oldId }, { data: task(oldId) });
        await ops.updateMany(tables.tasks, { id: earlier.id }, { data: { ...earlier.data, due: 1 } });
        await ops.updateMany(tables.tasks, { id: later.id }, { data: { ...later.data, due: 2 } });
      });
      assert.equal((await store.claim(connection, 60000, 3))?.task.id, earlier.id);
      // Isolate the racing task; other admitted tasks are intentionally delayed.
      await store.transaction(connection.id, async ops => {
        for (const row of all.filter(row => row.runnable && row.id !== ready.id))
          await ops.updateMany(tables.tasks, { id: row.id }, { data: { ...row.data, due: Date.now() + 600000 } });
      });
      for (let race = 0; race < 20; race++) {
        await store.transaction(connection.id, ops =>
          ops.updateMany(
            tables.tasks,
            { id: ready.id },
            {
              data: {
                ...ready.data,
                status: 'running',
                attempts: 0,
                due: 0,
                leaseUntil: Date.now() - 1000,
                token: 'expired',
              },
            },
          ),
        );
        reads.length = 0;
        const claims = await Promise.all([store.claim(connection, 60000, 3), replica.claim(connection, 60000, 3)]);
        assert.equal(claims.filter(Boolean).length, 1, 'Exactly one worker may own the recovered claim');
        assert.equal(claims.find(Boolean)!.task.id, ready.id);
        assert.ok(
          reads.filter(read => read.table === tables.tasks).every(read => read.limit && read.returned <= claimPageSize),
          'Claim reads must stay bounded with retained history',
        );
        const selections = reads.filter(read => read.table === tables.tasks && (read.where as any).runnable === true);
        assert.ok(selections.length >= 2, 'Both workers select candidates even if a transaction is retried');
        assert.ok(selections.every(read => read.limit === claimPageSize && read.returned <= claimPageSize));
      }
      const owner = await factory.ops.findOne<{ data: Task }>(tables.tasks, { id: ready.id });
      await store.finish(connection, { ...owner!.data, token: 'expired' });
      assert.equal(
        (await factory.ops.findOne<{ data: Task }>(tables.tasks, { id: ready.id }))!.data.token,
        owner!.data.token,
        'An expired owner cannot finish a replacement claim',
      );
      handoffReads = 0;
      await store.finish(connection, owner!.data, {
        disposition: 'forward',
        reason: 'Investigate checkout failure',
        symptom: 'Checkout failure',
        category: 'exception',
        impact: 'Checkout fails',
        supportingFacts: ['Provider observed the failure'],
      });
      assert.equal(handoffReads, 1);
      const handoffs = await Promise.all([store.claimHandoff(connection), replica.claimHandoff(connection)]);
      assert.equal(handoffs.filter(Boolean).length, 1);
      await store.finishHandoff(connection, handoffs.find(Boolean)!, {
        workItemId: 'native-card',
        investigationStarted: true,
      });
      assert.equal(await store.claimHandoff(connection), undefined);
      await store.cardIntent(connection, admitted.incidentId, connection.applications[0]);
      const cardId = `native-card-${admitted.incidentId}`;
      await store.bindCard(connection, admitted.incidentId, cardId, connection.applications[0]);
      assert.equal(await replica.ownsCard(cardId), true);
      assert.equal((await replica.cardBinding(admitted.incidentId))?.cardId, cardId);
      assert.equal(await replica.ownsCard('foreign-card'), false);
      // Stable keyset pages traverse the complete collection once, never returning
      // completed history in one database read or duplicating a boundary row.
      let cursor: string | undefined;
      const ids: string[] = [];
      do {
        const page = await store.detail(connection.id, 'tasks', 37, cursor);
        assert.ok(page.rows.length <= 37);
        ids.push(...page.rows.map(row => row.id));
        cursor = page.nextCursor ?? undefined;
      } while (cursor);
      assert.equal(new Set(ids).size, ids.length);
      assert.deepEqual(ids, all.map(row => row.id).sort());
      const page = await store.detail(connection.id, 'tasks', 1);
      await assert.rejects(store.detail('another-connection', 'tasks', 1, page.nextCursor!), /scope/);
      await assert.rejects(store.detail(connection.id, 'tasks', 101), /page/);
      await assert.rejects(store.detail(connection.id, 'tasks', 1, 'broken'), /./);
      // Query-plan evidence uses a separate diagnostic connection, never a private
      // adapter property. Queries mirror the public API's equality/order/limit.
      const plans: string[] = [];
      const statements = [
        `SELECT * FROM ${tables.tasks} WHERE connection = '${connection.id}' AND runnable = ${backend === 'libsql' ? '1' : 'true'} ORDER BY "readyAt", id LIMIT 32`,
        `SELECT * FROM ${tables.bindings} WHERE "cardId" = 'native-card' LIMIT 1`,
        `SELECT * FROM ${tables.tasks} WHERE connection = '${rolling.id}' ORDER BY id LIMIT 38`,
      ];
      if (backend === 'libsql') {
        const client = require('@libsql/client').createClient({ url });
        try {
          for (const sql of statements)
            plans.push(JSON.stringify((await client.execute(`EXPLAIN QUERY PLAN ${sql}`)).rows));
        } finally {
          client.close();
        }
      } else {
        const client = new (require('pg').Client)({ connectionString: postgres });
        await client.connect();
        try {
          // Refresh estimates for the 10,000 rows just added under a new connection ID.
          await client.query(`ANALYZE ${tables.tasks}`);
          // Tiny binding collections may legitimately prefer a sequential scan;
          // disabling it here verifies the available index path on both schemas.
          await client.query('SET enable_seqscan = off');
          for (const sql of statements) plans.push(JSON.stringify((await client.query(`EXPLAIN ${sql}`)).rows));
        } finally {
          await client.end();
        }
      }
      assert.match(plans[0], /observability_pretriage_ready/);
      assert.match(plans[1], /observability_card_bindings_card/);
      assert.match(plans[2], /observability_pretriage_connection(?:_page)?\b/);
      t.diagnostic(JSON.stringify({ backend, plans }));
      await store.receive(
        connection,
        'generic',
        'changed-facts',
        signal('ready', {
          occurrenceId: 'ready-2',
          summary: 'A new release fails checkout',
          release: 'new-release',
          observedAt: new Date(Date.now() + 1000).toISOString(),
        }),
      );
      const retry = await store.claim(connection, 60000, 3);
      assert.ok(retry);
      await store.finish(connection, retry.task, undefined, 5000, 1);
      assert.equal(
        (await factory.ops.findOne<{ runnable: boolean }>(tables.tasks, { id: retry.task.id }))!.runnable,
        false,
      );
      await store.replay(connection);
      assert.equal(
        (await factory.ops.findOne<{ runnable: boolean }>(tables.tasks, { id: retry.task.id }))!.runnable,
        true,
        'Replay must restore the queryable runnable projection',
      );
      await store.pause(connection, true);
      assert.equal(
        (await factory.ops.findOne<{ runnable: boolean }>(tables.tasks, { id: retry.task.id }))!.runnable,
        false,
        'Invalidation must remove work from the indexed candidate set',
      );
      await store.queueMigration(connection.id, 'rollback');
      await replica.init([connection]);
      assert.equal((await store.queueMigration(connection.id, 'status')).mode, 'compatibility');
      await assert.rejects(store.queueMigration(connection.id, 'activate'), /reconciliation/);
      assert.ok((await store.snapshot(connection.id)).tasks.length > 10000, 'Rollback retains authoritative JSON');

      // A database predating queue checkpoints can have JSON-only card bindings.
      const legacy = { ...connection, id: randomUUID() };
      const legacyCardId = randomUUID();
      await factory.ops.insertOne(tables.bindings, {
        id: randomUUID(),
        connection: legacy.id,
        data: { cardId: legacyCardId },
      });
      await store.init([legacy]);
      assert.equal((await store.summary(legacy.id)).queueIndex?.mode, 'compatibility');
      assert.ok(await store.ownsCard(legacyCardId));
    },
  );

for (const backend of ['libsql', 'postgres'] as const) {
  test(
    `${backend} snapshots count only events outside their inclusive interval across an upgrade`,
    {
      skip:
        backend === 'postgres' && !postgres ? 'Set QUEUE_TEST_POSTGRES_URL to an isolated PostgreSQL database' : false,
    },
    async t => {
      const root = await mkdtemp(join(tmpdir(), 'observability-overlap-'));
      const factory = createFactoryStorage(
        backend === 'libsql'
          ? { provider: 'local', url: `file:${join(root, 'overlap.db')}` }
          : { provider: 'postgres', connectionString: postgres! },
      );
      t.after(async () => {
        try {
          await factory.close();
        } finally {
          await rm(root, { recursive: true, force: true });
        }
      });
      const connection = connectionSchema.parse({
        id: `overlap-${randomUUID()}`,
        orgId: 'local',
        provider: 'generic',
        projects: ['checkout'],
        secretEnv: 'SIGNING',
        installation: 'installation',
        applications: [],
      });
      const store = new IntakeStorage(factory);
      await store.init([connection]);
      const from = '2026-12-14T10:00:00Z';
      const through = '2026-12-14T12:00:00Z';
      const receive = (occurrenceId: string, observedAt: string) =>
        store.receive(connection, 'generic', occurrenceId, signal('snapshot-overlap', { occurrenceId, observedAt }));
      const { incidentId } = await receive('before', '2026-12-14T09:59:59.999Z');
      await receive('from', '2026-12-14T07:00:00-03:00');
      await receive('through', '2026-12-14T12:00:00.000Z');
      for (let i = 0; i < 103; i++) await receive(`after-${i}`, '2026-12-14T12:00:00.001Z');
      await factory.ops.updateMany(
        tables.occurrences,
        { incident: incidentId, observedAtMs: Date.parse('2026-12-14T09:59:59.999Z') },
        { mode: null, observedAtMs: null },
      );
      const legacy = await factory.ops.findOne<{ data: { observedAt: string } }>(tables.occurrences, {
        incident: incidentId,
        mode: null,
        observedAtMs: null,
      });
      assert.equal(
        legacy?.data.observedAt,
        '2026-12-14T09:59:59.999Z',
        'The pre-window event must lack both projections',
      );
      const snapshot = (count: number, lastSeen = through) =>
        store.receive(
          connection,
          'generic',
          'snapshot-' + count + '-' + lastSeen,
          signal('snapshot-overlap', {
            occurrenceId: 'snapshot-' + count + '-' + lastSeen,
            countMode: 'snapshot',
            count,
            firstSeen: from,
            lastSeen,
            observedAt: lastSeen,
          }),
        );
      await snapshot(500);
      assert.equal((await store.incident(incidentId))!.count, 604);
      await store.init([connection]);
      assert.equal(
        (await factory.ops.findMany(tables.occurrences, { incident: incidentId, observedAtMs: null })).length,
        0,
      );
      await snapshot(501);
      assert.equal((await store.incident(incidentId))!.count, 605);
      await snapshot(501, '2026-12-14T12:00:00.001Z');
      assert.equal((await store.incident(incidentId))!.count, 502);
      await receive('after-new-snapshot', '2026-12-14T12:00:00.002Z');
      assert.equal((await store.incident(incidentId))!.count, 503);
    },
  );
}

for (const backend of ['libsql', 'postgres'] as const)
  test(
    backend + ' resume after budget reset preserves deferred work and forwards late traces',
    { skip: backend === 'postgres' && !postgres },
    async t => {
      const root = await mkdtemp(join(tmpdir(), 'queue-pause-'));
      const factory = createFactoryStorage(
        backend === 'libsql'
          ? { provider: 'local', url: 'file:' + join(root, 'queue.db') }
          : { provider: 'postgres', connectionString: postgres! },
      );
      t.after(async () => {
        try {
          await factory.close();
        } finally {
          await rm(root, { recursive: true, force: true });
        }
      });
      const store = new IntakeStorage(factory);
      const connection = connectionSchema.parse({
        id: randomUUID(),
        orgId: 'local',
        provider: 'generic',
        installation: 'install',
        secretEnv: 'KEY',
        projects: ['checkout'],
        policy: { budget: 1, budgetWindowMs: 1000, cooldownMs: 2000 },
        applications: [
          {
            project: 'checkout',
            service: 'checkout',
            orgId: 'local',
            userId: 'local',
            factoryProjectId: 'p',
            repository: 'example/checkout',
            branch: 'main',
            language: 'TS',
            applicationType: 'web',
          },
        ],
      });
      await store.init([connection]);
      let now = Date.now();
      t.mock.method(Date, 'now', () => now);
      await store.receive(connection, 'generic', 'first', signal('first'));
      const first = await store.claim(connection, 60000, 3);
      assert.ok(first);
      await store.finish(connection, first.task, {
        disposition: 'dismiss',
        category: 'exception',
        reason: 'expected',
        symptom: 'expected',
        impact: 'none',
        supportingFacts: ['fact'],
      });
      await store.pause(connection, true);
      const full = signal('deferred', {
        countMode: 'snapshot',
        references: [
          ...Array.from({ length: 19 }, (_, i) => ({ kind: 'release' as const, id: 'r' + i })),
          { kind: 'issue', id: 'deferred' },
        ],
      });
      const { incidentId } = await store.receive(connection, 'generic', 'second', full);
      await store.pause(connection, false);
      assert.equal((await store.incident(incidentId))?.triageHeldByPause, true);
      assert.equal(await store.claim(connection, 60000, 3), undefined);
      now += 1001;
      await store.pause(connection, true);
      await store.pause(connection, false);
      const claim = await store.claim(connection, 60000, 3);
      assert.equal(claim?.incident.id, incidentId);
      assert.equal(claim!.incident.triageHeldByPause, undefined);
      const late = async (id: string, age: number) =>
        store.receive(
          connection,
          'generic',
          id,
          signal('deferred', {
            occurrenceId: id,
            observedAt: new Date(Date.parse(full.observedAt) - age).toISOString(),
            references: [{ kind: 'trace', id }],
          }),
        );
      await late('initial-trace', 2000);
      await store.finish(connection, claim!.task, {
        disposition: 'forward',
        category: 'exception',
        reason: 'error',
        symptom: 'error',
        impact: 'checkout',
        supportingFacts: ['fact'],
      });
      assert.ok((await store.handoff(incidentId))?.references.some(ref => ref.id === 'initial-trace'));
      await late('later-trace', 1000);
      const handoff = await store.claimHandoff(connection);
      assert.equal(handoff?.references.length, 20);
      assert.ok(handoff?.references.some(ref => ref.id === 'later-trace'));
      assert.ok(handoff?.references.some(ref => ref.kind === 'issue'));
      assert.ok(!handoff?.references.some(ref => ref.id === 'initial-trace'));

      now += 1001;
      await store.pause(connection, true);
      await store.receive(connection, 'generic', 'changed', {
        ...full,
        occurrenceId: 'changed',
        summary: 'New evidence',
        observedAt: new Date(now).toISOString(),
      });
      await store.pause(connection, false);
      const cooling = await store.incident(incidentId);
      assert.equal(cooling?.eligibility, 'cooldown');
      assert.equal(cooling?.triageHeldByPause, true);
      now += 1001;
      await store.pause(connection, true);
      await store.pause(connection, false);
      assert.equal((await store.claim(connection, 60000, 3))?.incident.id, incidentId);
    },
  );
