import type { FactoryStorage, FactoryStorageOps } from '@mastra/core/storage';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout } from 'node:timers/promises';
import { tables } from '../../src/core/contracts/intake-collection-contracts.ts';
import type { IssueAction } from '../../src/core/contracts/reconciliation-contracts.ts';
import { backends } from '../helpers/investigation-backends.ts';
import { issue } from '../helpers/sentry-server.ts';

import { fixture, type StoredIssueAction } from '../helpers/reconciliation-fixture.ts';
const require = createRequire(import.meta.url);
test('issue_action_reads_are_bounded_by_incident', { timeout: 120000 }, async t => {
  for (const backend of backends)
    await t.test(backend, async subtest => {
      const f = await fixture(backend, subtest, true);
      const tracked = await f.deliver('tracked');
      await f.resolve([tracked]);
      let store = f.runtime.integration.store;
      const settings = f.receiver.connection;
      const connection = settings.id;
      const [action] = await f.actions();
      assert.ok(action);
      const currentCheckpoint = await store.queueMigration(connection, 'status');
      const legacyCheckpoint = { mode: 'indexed', table: 3, complete: true, checked: 0, repaired: 0 };
      const stored = (id: string) => store.storage.ops.findOne<StoredIssueAction>(tables.issueActions, { id });
      assert.equal(
        (await stored(action.id))!.incident,
        tracked.incidentId,
        'Disposition writes include the projection',
      );
      const historical = (id: string, incidentId = id): IssueAction => ({
        ...action,
        id,
        incidentId,
        status: 'confirmed',
      });
      await store.storage.withTransaction(async ops => {
        // The pre-upgrade process only wrote JSON, even for a previously indexed connection.
        for (let index = 0; index < 10000; index++) {
          const id = `${connection}-historical-${String(index).padStart(5, '0')}`;
          await ops.insertOne(tables.issueActions, { id, connection, data: historical(id) });
        }
        await ops.updateMany(tables.queueIndex, { id: connection }, { data: legacyCheckpoint });
      });
      const reads: { table: string; where: unknown; returned: number; limit?: number }[] = [];
      const observe = (ops: FactoryStorageOps) =>
        new Proxy(ops, {
          get(target, key) {
            if (key === 'findMany')
              return async (
                table: string,
                where: Parameters<FactoryStorageOps['findMany']>[1],
                options: Parameters<FactoryStorageOps['findMany']>[2],
              ) => {
                const rows = await target.findMany(table, where, options);
                reads.push({ table, where, returned: rows.length, limit: options?.limit });
                return rows;
              };
            const value = Reflect.get(target, key);
            return typeof value === 'function' ? value.bind(target) : value;
          },
        });
      const watch = (storage: FactoryStorage) => {
        const original = storage.withTransaction.bind(storage);
        storage.withTransaction = (fn, options) => original(ops => fn(observe(ops)), options);
      };
      const actionReads = () =>
        reads
          .splice(0)
          .filter(read => read.table === tables.issueActions)
          .map(({ where, returned }) => ({ where, returned }));
      const scopedRead = (incident: string, returned: number) => ({ where: { connection, incident }, returned });
      watch(store.storage);
      await assert.rejects(store.queueMigration(connection, 'activate'), /reconciliation/);
      // An older upgrade tool can preserve a version field it does not understand.
      await store.storage.ops.updateMany(
        tables.queueIndex,
        { id: connection },
        { data: { ...currentCheckpoint, ...legacyCheckpoint } },
      );
      await assert.rejects(store.queueMigration(connection, 'activate'), /reconciliation/);
      reads.length = 0;
      const preUpgrade = await f.receiver.send(
        { installation: { uuid: 'installation' }, action: 'created', data: { issue: issue('before-migration') } },
        randomUUID(),
      );
      assert.equal(preUpgrade.status, 202);
      assert.deepEqual(actionReads(), [{ where: { connection }, returned: 10001 }]);
      const checkpoint = await store.queueMigration(connection, 'backfill', 37);
      assert.ok(checkpoint.cursor);
      assert.equal(checkpoint.checked, 37);
      await f.runtime.restartObservability();
      store = f.runtime.integration.store;
      watch(store.storage);
      assert.deepEqual(await store.queueMigration(connection, 'status'), checkpoint);
      reads.length = 0;
      assert.ok(await store.claim(settings, 60000, 3));
      assert.ok(
        reads.some(
          read => read.table === tables.tasks && (read.where as { runnable?: boolean }).runnable && read.limit === 32,
        ),
        'Previously indexed task readers stay on the runnable index during migration',
      );
      const oldId = '0-' + connection;
      const mixedId = 'maintained-during-backfill-' + connection;
      await store.storage.ops.insertOne(tables.issueActions, { id: oldId, connection, data: historical(oldId) });
      await store.transaction(connection, ops =>
        ops.insertOne(tables.issueActions, { id: mixedId, connection, data: historical(mixedId) }),
      );
      await assert.rejects(
        store.transaction(connection, async ops => {
          await ops.updateMany(
            tables.issueActions,
            { id: mixedId },
            { data: historical(mixedId, 'rolled-back-incident') },
          );
          throw new Error('Abort issue action update');
        }),
        /Abort issue action update/,
      );
      assert.equal((await stored(mixedId))!.incident, mixedId);
      assert.equal((await stored(mixedId))!.data.incidentId, mixedId);
      const sweep = async () => {
        let progress;
        do {
          progress = await store.queueMigration(connection, 'backfill', 250);
        } while (!progress.complete);
        return progress;
      };
      await sweep();
      assert.equal((await stored(oldId))!.incident, null, 'The old writer inserted behind the checkpoint');
      await assert.rejects(store.queueMigration(connection, 'activate'), /reconciliation/);
      await store.queueMigration(connection, 'reconcile', 100, true);
      assert.ok((await sweep()).repaired >= 1);
      await store.queueMigration(connection, 'activate');
      assert.deepEqual((await stored(oldId))!.data, historical(oldId));
      assert.equal((await stored(oldId))!.incident, oldId);

      reads.length = 0;
      const snapshot = issue('unrelated');
      const receipt = await f.receiver.send(
        { installation: { uuid: 'installation' }, action: 'created', data: { issue: snapshot } },
        randomUUID(),
      );
      assert.equal(receipt.status, 202);
      assert.deepEqual(actionReads(), [scopedRead(receipt.body.incidentId, 0)]);
      f.issues.set(snapshot.id, snapshot);
      const poll = f.runtime.polling();
      await poll.start();
      try {
        const deadline = Date.now() + 10000;
        while (!(await store.pollSchedule(settings))?.pages) {
          assert.ok(Date.now() < deadline, 'The bounded Sentry page must commit');
          await setTimeout(25);
        }
      } finally {
        await poll.stop();
      }
      assert.deepEqual(actionReads(), [scopedRead(tracked.incidentId, 1), scopedRead(receipt.body.incidentId, 0)]);
      const list = f.wire.requests.filter(request => request.url.pathname === '/api/0/organizations/checkout/issues/');
      assert.equal(list.length, 1);
      assert.equal(list[0]!.url.searchParams.get('limit'), String(settings.polling!.pageSize));
      await f.worker().tick();
      assert.ok(
        reads.some(
          read =>
            read.table === tables.issueActions && (read.where as { runnable?: boolean }).runnable && read.limit === 32,
        ),
        'Only a bounded page of pending actions should reach the worker',
      );
      const emptyConnections = f.runtime.config.connections
        .filter(candidate => candidate.id !== connection)
        .map(candidate => ({ where: { connection: candidate.id, runnable: true }, returned: 0 }));
      assert.deepEqual(actionReads(), [
        ...emptyConnections,
        { where: { connection, runnable: true }, returned: 1 },
        scopedRead(tracked.incidentId, 1),
        scopedRead(tracked.incidentId, 1),
        scopedRead(tracked.incidentId, 1),
      ]);
      assert.deepEqual(f.mutations, ['tracked']);
      assert.equal((await stored(action.id))!.data.status, 'confirmed');
      assert.deepEqual((await stored(oldId))!.data, historical(oldId));

      const lookup = `SELECT * FROM ${tables.issueActions} WHERE connection = `;
      const index = `${tables.issueActions}_connection_incident`;
      if (backend === 'libsql') {
        const client = require('@libsql/client').createClient({ url: `file:${join(f.runtime.root, 'factory.db')}` });
        try {
          const plan = await client.execute({
            sql: `EXPLAIN QUERY PLAN ${lookup}? AND incident = ?`,
            args: [connection, tracked.incidentId],
          });
          assert.match(JSON.stringify(plan.rows), new RegExp(`${index} \\(connection=\\? AND incident=\\?\\)`));
        } finally {
          client.close();
        }
      } else {
        const client = new (require('pg').Client)({ connectionString: process.env.GOVERNANCE_TEST_POSTGRES_URL });
        await client.connect();
        try {
          await client.query(`ANALYZE ${tables.issueActions}`);
          const plan = await client.query(`EXPLAIN (ANALYZE, FORMAT JSON) ${lookup}$1 AND incident = $2`, [
            connection,
            tracked.incidentId,
          ]);
          const scan = plan.rows[0]['QUERY PLAN'][0].Plan;
          assert.equal(scan['Index Name'], index);
          assert.match(scan['Index Cond'], /connection.*AND.*incident/);
          assert.equal(scan['Actual Rows'], 1);
        } finally {
          await client.end();
        }
      }

      await store.queueMigration(connection, 'rollback');
      await assert.rejects(store.queueMigration(connection, 'activate'), /reconciliation/);
      const rollbackId = 'old-writer-after-rollback-' + connection;
      await store.storage.ops.insertOne(tables.issueActions, {
        id: rollbackId,
        connection,
        data: { ...action, id: rollbackId },
      });
      const recurrence = issue('tracked', {
        count: '8',
        lastSeen: new Date(Date.parse(action.baseline.observedAt) + 1000).toISOString(),
      });
      reads.length = 0;
      const delivered = await f.receiver.send(
        { installation: { uuid: 'installation' }, action: 'reopened', data: { issue: recurrence } },
        randomUUID(),
      );
      assert.equal(delivered.status, 202);
      assert.deepEqual(actionReads(), [{ where: { connection }, returned: 10004 }]);
      assert.equal((await stored(rollbackId))!.data.status, 'retired');
      assert.equal((await stored(action.id))!.data.status, 'retired');
      assert.deepEqual((await stored(oldId))!.data, historical(oldId));
      subtest.diagnostic(
        `10,000 historical actions. Rows returned per request after activation: receipt 0, poll [1, 0], supersession [1, 1]. Native lookup used ${index}.`,
      );
    });
});
