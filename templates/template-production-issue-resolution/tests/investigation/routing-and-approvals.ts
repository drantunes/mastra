import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { tables } from '../../src/core/contracts/intake-collection-contracts.ts';
import {
  arrivedAtNative,
  awaitApproval,
  type Bound,
  buildIntents,
  currentCard,
  nativeGate,
  type Runtime,
} from '../helpers/approval-scenario.ts';
import { createCheckout, executionAt } from '../helpers/checkout-fixture.ts';
import { signal } from '../helpers/intake-runtime.ts';
import { backends } from '../helpers/investigation-backends.ts';
import { investigationRuntime } from '../helpers/investigation-runtime.ts';
import { fixtureBlob, investigationWire, repositoryResponse } from '../helpers/investigation-wire.ts';

test('current_routing_authorizes_bound_factory_access', { timeout: 120000 }, async t => {
  for (const backend of backends)
    await t.test(backend, async subtest => {
      const wire = await investigationWire();
      let runtime: Runtime | undefined;
      subtest.after(async () => {
        try {
          await runtime?.close();
        } finally {
          await wire.close();
        }
      });
      runtime = await investigationRuntime({ backend, alternateRoute: true });
      wire.handle(repositoryResponse);
      const receiver = await runtime.directReceiver();
      const timestamp = Date.now();
      const observe = async (service: string, index: number) => {
        const response = await receiver.send(
          signal('route-change', {
            service,
            occurrenceId: `observation-${index}`,
            observedAt: new Date(timestamp + index * 1000).toISOString(),
          }),
        );
        assert.equal(response.status, 202);
        return response.body.incidentId as string;
      };
      const id = await observe('checkout', 0);
      await runtime.forward(receiver.connection);
      await runtime.worker().tick();
      const store = runtime.integration.store;
      const pinned = (await store.cardBinding(id))!;
      const initial = await currentCard(runtime, pinned.cardId);
      const active = await runtime.bind(initial);
      const readRepository = () => active.call('observability_repository', { path: 'checkout.cjs' });
      const expectedCitation = 'repository:example/checkout:' + fixtureBlob + ':checkout.cjs';
      assert.equal((await readRepository()).citation, expectedCitation);
      const reads = wire.requests.length;
      for (const [index, service] of ['billing', 'unmapped'].entries()) {
        assert.equal(await observe(service, index + 1), id);
        assert.equal((await store.incident(id))!.application, undefined);
        await assert.rejects(readRepository(), /authority mismatch/);
        assert.equal(wire.requests.length, reads, 'A changed route must stop at the repository boundary');
      }
      assert.equal(await observe('checkout', 3), id);
      assert.equal((await readRepository()).citation, expectedCitation);
      await runtime.forward(receiver.connection);
      await runtime.worker().tick();
      await awaitApproval(runtime, pinned.cardId);
      const waiting = await currentCard(runtime, pinned.cardId);
      for (const [index, service] of ['billing', 'unmapped'].entries()) {
        assert.equal(await observe(service, index + 4), id);
        const blocked = await runtime.move(pinned.cardId, 'building');
        assert.equal(blocked.status, 'rejected');
        assert.match(blocked.reason, /Trusted incident\/card binding unavailable/);
        assert.deepEqual((await currentCard(runtime, pinned.cardId)).stageHistory, waiting.stageHistory);
      }

      assert.equal(await observe('checkout', 6), id);
      const restored = (await store.incident(id))!;
      assert.deepEqual(restored.application, pinned.application);
      assert.ok(restored.version > (await store.investigation(id))!.version);
      await runtime.forward(receiver.connection);
      await runtime.worker().tick();
      assert.equal((await runtime.move(pinned.cardId, 'building')).status, 'rejected', 'Earlier report is stale');
      assert.equal((await runtime.move(pinned.cardId, 'investigating')).status, 'accepted');
      await awaitApproval(runtime, pinned.cardId);
      const approved = await runtime.move(pinned.cardId, 'building');
      assert.equal(approved.status, 'accepted');
      assert.equal((await store.investigation(id))!.version, restored.version);
      const [intent] = await buildIntents(store, id);
      assert.equal(intent.version, restored.version);
      assert.ok('transitionId' in intent);
      assert.equal(intent.transitionId, approved.transitionId);
      const cards = await runtime.ctx.runtime!.workItems.list({ orgId: 'local', factoryProjectId: runtime.project.id });
      assert.deepEqual(
        cards.map(card => card.id),
        [pinned.cardId],
      );
      assert.deepEqual(await store.cardBinding(id), pinned);
      assert.deepEqual(cards[0].stageHistory.slice(0, -4), waiting.stageHistory.slice(0, -1));
      assert.deepEqual(
        cards[0].stageHistory.slice(-4).map(entry => entry.stage),
        ['awaiting-approval', 'investigating', 'awaiting-approval', 'building'],
      );
    });
});

test('concurrent_approvals_preserve_the_accepted_transition', { timeout: 120000 }, async t => {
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
      const gates = new Map<string, ReturnType<typeof nativeGate>>();
      const runtime = await investigationRuntime({
        backend,
        async transition(request, native) {
          const gate = gates.get(request.ingress.identity);
          return gate ? gate.pause(native) : native();
        },
      });
      closeRuntime = () => runtime.close();
      wire.handle(repositoryResponse);
      const checkout = join(runtime.root, 'checkout');
      await createCheckout(checkout);
      const source = 'module.exports = quantity => quantity > 1;\n';
      await writeFile(join(checkout, 'checkout.cjs'), source);
      const execution = executionAt(runtime.root);
      const verifyAccess = async (bound: Bound) => {
        assert.equal(
          (await bound.call('observability_checkout', { operation: 'read', path: 'checkout.cjs' }, execution)).result,
          source,
        );
      };
      const nativeResult = (ingress: string) =>
        runtime.ctx.runtime!.workItems.getTransitionResultByIngress('local', runtime.project.id, ingress);
      const start = (id: string, user: string, revision: number) => {
        const ingress = randomUUID();
        const gate = nativeGate();
        gates.set(ingress, gate);
        const send = () => runtime.move(id, 'building', { type: 'human', id: user }, undefined, ingress, revision);
        const move = send();
        const ready = arrivedAtNative(gate, move);
        return { gate, ingress, move, send, ready };
      };

      for (const winnerIndex of [0, 1]) {
        const direct = await runtime.deliver(`approval-order-${winnerIndex}`, 'direct');
        const investigator = await awaitApproval(runtime, direct.card.id);
        const waiting = await currentCard(runtime, direct.card.id);
        const rejectedIngress = randomUUID();
        const rejectNative = () =>
          runtime.move(
            waiting.id,
            'building',
            { type: 'human', id: 'local' },
            investigator.binding.id,
            rejectedIngress,
            waiting.revision,
          );
        const rejected = await rejectNative();
        assert.equal(rejected.status, 'rejected');
        assert.equal(rejected.code, 'binding_revoked');
        assert.deepEqual(await nativeResult(rejectedIngress), rejected);
        const before = await runtime.move(waiting.id, 'building', {
          type: 'agent',
          role: 'triage',
          bindingId: investigator.binding.id,
        });
        assert.equal(before.status, 'rejected');
        const first = start(waiting.id, 'local', waiting.revision);
        const requests = [first];
        try {
          await first.ready;
          const second = start(waiting.id, 'another-operator', waiting.revision);
          requests.push(second);
          await second.ready;
          const winner = requests[winnerIndex];
          const sibling = requests[1 - winnerIndex];
          winner.gate.commit.resolve();
          const accepted = await Promise.race([winner.gate.committed.promise, winner.move]);
          assert.equal(accepted.status, 'accepted', JSON.stringify(accepted));
          assert.deepEqual(await nativeResult(winner.ingress), accepted);
          const builder = await runtime.bind(await currentCard(runtime, waiting.id), 'work');
          await verifyAccess(builder);
          const store = runtime.integration.store;
          const intents = await buildIntents(store, direct.incidentId);
          assert.deepEqual(
            new Set(intents.map(intent => intent.ingressId)),
            new Set([first.ingress, second.ingress, rejectedIngress]),
          );

          sibling.gate.commit.resolve();
          sibling.gate.reply.resolve();
          const lost = await sibling.move;
          assert.equal(lost.status, 'rejected');
          assert.equal(lost.code, 'stale');
          assert.equal(await nativeResult(sibling.ingress), null);
          assert.deepEqual(await rejectNative(), rejected);
          await runtime.restartObservability();
          const reopened = await runtime.bind(await currentCard(runtime, waiting.id), 'work');
          await verifyAccess(reopened);
          assert.deepEqual(await winner.send(), accepted);
          assert.equal((await sibling.send()).status, 'rejected');
          assert.equal((await runtime.move(waiting.id, 'investigating')).status, 'rejected');
          assert.equal(
            (await currentCard(runtime, waiting.id)).stageHistory.filter(entry => entry.stage === 'building').length,
            1,
          );

          const incident = (await runtime.integration.store.incident(direct.incidentId))!;
          await runtime.integration.store.receive(direct.connection, 'generic', randomUUID(), {
            ...incident.signal,
            occurrenceId: randomUUID(),
            release: 'checkout-next',
            observedAt: new Date(Date.parse(incident.signal.observedAt) + 1000).toISOString(),
          });
          await assert.rejects(
            reopened.call('observability_checkout', { operation: 'read', path: 'checkout.cjs' }, execution),
            /no longer authorized|denied/,
          );
          assert.deepEqual(await winner.send(), accepted, 'Native replay does not approve the new incident version');
          await runtime.completeInvokedPhase();
          const declinedRecovery = await runtime.move(
            waiting.id,
            'investigating',
            { type: 'human', id: 'local' },
            investigator.binding.id,
          );
          assert.equal(declinedRecovery.status, 'rejected');
          assert.equal(declinedRecovery.code, 'binding_revoked');
          assert.equal((await currentCard(runtime, waiting.id)).stages[0], 'building');
          assert.deepEqual(await buildIntents(runtime.integration.store, direct.incidentId, incident.version), intents);
          await runtime.forward(direct.connection);
          await runtime.worker().tick();
        } finally {
          for (const { gate } of requests) {
            gate.commit.resolve();
            gate.reply.resolve();
          }
          await Promise.allSettled(requests.map(request => request.move));
        }
      }

      const direct = await runtime.deliver('legacy-build-approval', 'direct');
      await awaitApproval(runtime, direct.card.id);
      const ingressId = randomUUID();
      const waiting = await currentCard(runtime, direct.card.id);
      const stale = await runtime.move(waiting.id, 'building', undefined, undefined, ingressId, waiting.revision - 1);
      assert.equal(stale.status, 'rejected');
      assert.equal(stale.code, 'stale');
      assert.equal(await nativeResult(ingressId), null);
      assert.equal(
        (await runtime.move(direct.card.id, 'building', undefined, undefined, ingressId)).status,
        'accepted',
      );
      const version = (await runtime.integration.store.incident(direct.incidentId))!.version;
      // Represent a database upgraded from the single-row format. Keep the native
      // ingress from the real move and replace only the template's approval row.
      await runtime.storage.ops.deleteMany(tables.buildIntents, { incident: direct.incidentId });
      const legacy = {
        id: direct.incidentId,
        connection: direct.connection.id,
        data: { cardId: direct.card.id, version, userId: 'local', transitionId: randomUUID() },
      };
      await runtime.storage.ops.insertOne(tables.approvals, legacy);
      const legacyCard = await currentCard(runtime, direct.card.id);
      const denied = await runtime.bind(legacyCard, 'work');
      await assert.rejects(verifyAccess(denied), /denied/);
      await runtime.storage.ops.updateMany(
        tables.approvals,
        { id: legacy.id },
        { data: { ...legacy.data, transitionId: ingressId } },
      );
      await verifyAccess(await runtime.bind(legacyCard, 'work'));
    });
});
