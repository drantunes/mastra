import type { AuditStorage } from '@mastra/factory/storage/domains/audit/base';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout } from 'node:timers/promises';
import { IntakeStorage } from '../../src/extensions/observability/storage.ts';
import { HandoffWorker } from '../../src/extensions/observability/workers/handoff-worker.ts';
import type { Snapshot } from '../helpers/intake-runtime.ts';
import { until } from '../helpers/intake-runtime.ts';
import { backends } from '../helpers/investigation-backends.ts';
import { investigationFixture, investigationRuntime } from '../helpers/investigation-runtime.ts';
import { investigationModel, investigationWire } from '../helpers/investigation-wire.ts';
import { issue, json } from '../helpers/sentry-server.ts';

const require = createRequire(import.meta.url);
test('handoff_restart_creates_one_investigation', { timeout: 120000 }, async t => {
  for (const backend of backends)
    await t.test(backend, async subtest => {
      const wire = await investigationWire();
      let closeRuntime: (() => Promise<void>) | undefined;
      subtest.after(async () => {
        try {
          await closeRuntime?.();
        } finally {
          await wire.close();
        }
      });
      const runtime = await investigationRuntime({ backend, hybridSentry: true });
      closeRuntime = () => runtime.close();
      const receiver = await runtime.sentryReceiver();
      const snapshot = issue('checkout-replay', { count: '10' });
      const modelRequests: any[] = [];
      wire.handle(request => {
        if (request.url.pathname.endsWith('/chat/completions')) {
          modelRequests.push(request.body);
          investigationModel(request);
          return;
        }
        assert.equal(request.url.hostname, 'de.sentry.io');
        assert.equal(request.url.pathname, '/api/0/organizations/checkout/issues/');
        assert.equal(request.authorization, 'Bearer fixture-scoped-token');
        assert.deepEqual(request.url.searchParams.getAll('project'), ['checkout']);
        assert.deepEqual(request.url.searchParams.getAll('environment'), ['production']);
        json(request.response, [snapshot]);
      });
      const payload = (index: number) => ({
        installation: { uuid: 'installation' },
        action: 'created',
        data: {
          issue: snapshot,
          event: { event_id: `checkout-event-${index}`, datetime: snapshot.lastSeen, environment: 'production' },
        },
      });
      for (let index = 0; index < 10; index++)
        assert.equal((await receiver.send(payload(index), `event-${index}`)).status, 202);
      const admitted = await runtime.forward(receiver.connection);
      const currentState = () => runtime.integration.store.snapshot(receiver.connection.id) as Promise<Snapshot>;
      let state = await currentState();
      assert.equal(state.incidents.length, 1);
      assert.equal(state.incidents[0].data.count, 10);
      assert.equal(state.occurrences.length, 10);
      // Interrupt a real native move after its upsert, scoped to this disposable
      // project's card. No runtime, board engine or persistence API is replaced.
      let restore: () => Promise<void>;
      if (backend === 'libsql') {
        const { createClient } = require('@libsql/client');
        const client = createClient({ url: `file:${join(runtime.root, 'factory.db')}` });
        try {
          await client.execute(
            `CREATE TRIGGER fail_investigation_move BEFORE UPDATE ON factory_board_items WHEN NEW.factory_project_id = '${runtime.project.id}' BEGIN SELECT RAISE(ABORT, 'fixture storage interruption'); END`,
          );
        } catch (error) {
          client.close();
          throw error;
        }
        restore = async () => {
          try {
            await client.execute('DROP TRIGGER fail_investigation_move');
          } finally {
            client.close();
          }
        };
      } else {
        const { Pool } = require('pg');
        const pool = new Pool({ connectionString: process.env.GOVERNANCE_TEST_POSTGRES_URL });
        const name = `approval_move_${randomUUID().replaceAll('-', '')}`;
        let installedFunction = false;
        let installedTrigger = false;
        restore = async () => {
          try {
            if (installedTrigger) await pool.query(`DROP TRIGGER ${name} ON factory_board_items`);
            if (installedFunction) await pool.query(`DROP FUNCTION ${name}()`);
          } finally {
            await pool.end();
          }
        };
        try {
          await pool.query(
            `CREATE FUNCTION ${name}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.factory_project_id::text = '${runtime.project.id}' THEN RAISE EXCEPTION 'fixture storage interruption'; END IF; RETURN NEW; END; $$`,
          );
          installedFunction = true;
          await pool.query(
            `CREATE TRIGGER ${name} BEFORE UPDATE ON factory_board_items FOR EACH ROW EXECUTE FUNCTION ${name}()`,
          );
          installedTrigger = true;
        } catch (error) {
          await restore();
          throw error;
        }
      }
      try {
        await runtime.worker().tick();
        const cards = await runtime.ctx.runtime!.workItems.list({
          orgId: 'local',
          factoryProjectId: runtime.project.id,
        });
        assert.equal(cards.length, 1);
        assert.deepEqual(cards[0].stages, ['received']);
        assert.equal(
          (await runtime.ctx.runtime!.workItems.listRunBindings('local', runtime.project.id, cards[0].id)).length,
          0,
        );
      } finally {
        await restore();
      }
      await setTimeout(2200);
      const restartedStore = new IntakeStorage(runtime.storage);
      await restartedStore.init(runtime.config.connections);
      const restartedWorker = new HandoffWorker(
        restartedStore,
        runtime.config,
        runtime.ctx.runtime,
        () => runtime.integration.governance.engine,
      );
      await restartedWorker.tick();
      let cards = await runtime.ctx.runtime!.workItems.list({ orgId: 'local', factoryProjectId: runtime.project.id });
      assert.equal(cards.length, 1);
      const card = cards[0];
      assert.deepEqual(card.stages, ['investigating']);
      const owned = await restartedStore.cardBinding(admitted.incidentId);
      assert.deepEqual(owned!.application, receiver.connection.applications[0]);
      await runtime.integration.governance.authorizeCard(card);
      // The actual polling worker fetches and commits Sentry's aggregate for the
      // same ten events; it cannot turn reconciliation into ten more occurrences.
      const poller = runtime.polling();
      await poller.start();
      try {
        await until(
          currentState,
          value => value.polls[0]?.data.pages === 1 && !value.polls[0].data.backlog,
          'Sentry reconciliation must commit its real scoped HTTP page',
        );
      } finally {
        await poller.stop();
      }
      state = await currentState();
      assert.equal(state.incidents.length, 1);
      assert.equal(state.incidents[0].data.count, 10);
      assert.equal(state.occurrences.length, 11, 'Ten event identities plus one Sentry snapshot');
      assert.equal(state.tasks.filter(task => task.data.status === 'complete').length, 1);
      await Promise.all([restartedWorker.tick(), runtime.worker().tick()]);
      await runtime.startDispatcher(wire.modelEndpoint);
      await until(
        async () => {
          await runtime.approveRuns();
          return runtime.ctx.runtime!.workItems.get({ orgId: 'local', id: card.id });
        },
        current => current?.stages[0] === 'closed',
        'Recovered native handoff must execute one Factory investigation and close',
      );
      const report = await runtime.integration.store.investigation(admitted.incidentId);
      assert.equal(report?.classification, 'external_dependency');
      assert.ok(report!.citations.length > 0);
      for (let index = 0; index < 10; index++) {
        const duplicate = await receiver.send(payload(index), `event-${index}`);
        assert.equal(duplicate.status, 202);
        assert.equal(duplicate.body.duplicate, true);
        assert.equal((await receiver.send(payload(index), `redelivery-${index}`)).status, 202);
      }
      await runtime.integration.store.replay(receiver.connection);
      await restartedWorker.tick();
      cards = await runtime.ctx.runtime!.workItems.list({ orgId: 'local', factoryProjectId: runtime.project.id });
      assert.equal(cards.length, 1);
      assert.equal(cards[0].id, card.id);
      assert.deepEqual(cards[0].stages, ['closed']);
      assert.equal((await restartedStore.incident(admitted.incidentId))!.count, 10);
      assert.equal((cards[0].metadata!.observability as any).count, 10);
      assert.equal(cards[0].stageHistory.filter(entry => entry.stage === 'investigating').length, 1);
      assert.equal(cards[0].stageHistory.filter(entry => entry.stage === 'closed').length, 1);
      const bindings = await runtime.ctx.runtime!.workItems.listRunBindings('local', runtime.project.id, card.id);
      assert.equal(bindings.length, 1);
      assert.equal(bindings[0].role, 'triage');
      assert.equal((await restartedStore.cardBinding(admitted.incidentId))!.cardId, card.id);
      const audit = runtime.storage.getDomain<AuditStorage>('audit');
      const auditPage = await until(
        () =>
          audit.list({
            orgId: 'local',
            factoryProjectId: runtime.project.id,
            actions: ['factory.run.started', 'factory.run.ended'],
          }),
        page => page.events.some(event => event.action === 'factory.run.ended'),
        'Native run audit must settle',
      );
      const runs = auditPage.events.filter(event =>
        event.targets.some(target => target.type === 'work_item' && target.id === card.id),
      );
      assert.equal(runs.filter(event => event.action === 'factory.run.started').length, 1);
      assert.equal(runs.filter(event => event.action === 'factory.run.ended').length, 1);
      const calls = modelRequests
        .at(-1)
        .messages.filter((message: any) => message.role === 'assistant')
        .flatMap((message: any) => message.tool_calls || []);
      assert.equal(calls.filter((call: any) => call.function.name === 'factory_report_outcome').length, 1);
      assert.ok(calls.some((call: any) => call.function.name === 'observability_record_investigation'));
      assert.equal(wire.requests.filter(request => request.url.hostname === 'api.github.com').length, 0);
    });
});

test('a failed native card write preserves the storage error without a revision race', async t => {
  const { runtime } = await investigationFixture(t);
  const { connection, incidentId } = await runtime.deliver('card-write');
  const store = runtime.integration.store;
  const before = (await store.incident(incidentId))!;
  await store.receive(connection, connection.provider, randomUUID(), { ...before.signal, occurrenceId: 'another' });
  const claim = await store.claimHandoff(connection);
  assert.ok(claim);
  const { createClient } = require('@libsql/client');
  const client = createClient({ url: 'file:' + join(runtime.root, 'factory.db') });
  try {
    await client.execute(
      "CREATE TRIGGER deny_card_write BEFORE UPDATE ON factory_board_items BEGIN SELECT RAISE(ABORT, 'fixture write refused'); END",
    );
    await assert.rejects(runtime.worker().deliver(connection, claim), /fixture write refused/);
  } finally {
    client.close();
  }
});
