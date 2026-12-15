import type { FactoryTransitionResult } from '@mastra/factory';
import { toBoardSource } from '@mastra/factory/boards/project-boards';
import type { AuditStorage } from '@mastra/factory/storage/domains/audit/base';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { setTimeout } from 'node:timers/promises';
import { tables } from '../../src/core/contracts/intake-collection-contracts.ts';
import {
  arrivedAtNative,
  awaitApproval,
  type Bound,
  buildIntents,
  currentCard,
  latch,
  nativeGate,
  type Runtime,
} from '../helpers/approval-scenario.ts';
import { signal, until } from '../helpers/intake-runtime.ts';
import { backends } from '../helpers/investigation-backends.ts';
import { investigationFixture } from '../helpers/investigation-runtime.ts';
import { fixtureBlob, repositoryResponse } from '../helpers/investigation-wire.ts';

test('superseded_build_move_recovers_visible_state', { timeout: 120000 }, async t => {
  for (const backend of backends) {
    const recoveryStage = 'approval-superseded';
    const repositoryCitation = 'repository:example/checkout:' + fixtureBlob + ':checkout.cjs';
    const readRepository = (bound: Bound) => bound.call('observability_repository', { path: 'checkout.cjs' });
    const repositoryDenial =
      /authority mismatch|denied|no longer authorized|binding required|current observability phase/;
    function holdApproval(
      runtime: Runtime,
      card: Awaited<ReturnType<typeof currentCard>>,
      userId: string,
      ingress: ReturnType<typeof randomUUID>,
    ) {
      const send = () =>
        runtime.move(card.id, 'building', { type: 'human', id: userId }, undefined, ingress, card.revision);
      return { send, result: send() };
    }
    await t.test(`${backend}: accepted Building recovers after restart while routing is unmapped`, async subtest => {
      const winningIngress = randomUUID();
      const staleIngress = randomUUID();
      const gates = new Map<string, ReturnType<typeof nativeGate>>([
        [winningIngress, nativeGate()],
        [staleIngress, nativeGate()],
      ]);
      let recoveryAttempts = 0;
      const { wire, runtime } = await investigationFixture(subtest, {
        backend,
        async transition(request, native) {
          const gate = gates.get(request.ingress.identity);
          if (gate) return gate.pause(native);
          if (request.stage === recoveryStage && ++recoveryAttempts === 1)
            throw new Error('Factory temporarily unavailable during approval recovery');
          if (request.stage === recoveryStage && recoveryAttempts === 2)
            return {
              status: 'rejected',
              code: 'approval_required',
              reason: 'Fixture policy changed',
              itemId: request.workItemId,
              transitionId: randomUUID(),
            };
          return native();
        },
      });
      wire.handle(repositoryResponse);
      let receiver = await runtime.directReceiver();
      const incidentName = 'approval-route-loss';
      const initial = signal(incidentName);
      const observed = await receiver.send(initial);
      assert.equal(observed.status, 202);
      const incidentId = observed.body.incidentId as string;
      const store = () => runtime.integration.store;
      await runtime.forward(receiver.connection);
      await runtime.worker().tick();
      const ownership = await store().cardBinding(incidentId);
      assert.ok(ownership);
      const cardId = ownership.cardId;
      const card = () => currentCard(runtime, cardId);
      const moves = runtime.ctx.runtime!.workItems;
      const receipt = (ingress: string) => moves.getTransitionResultByIngress('local', runtime.project.id, ingress);
      await awaitApproval(runtime, cardId);
      const priorReport = await store().investigation(incidentId);
      assert.ok(priorReport?.findings);
      const waiting = await card();
      const winningGate = gates.get(winningIngress)!;
      const staleGate = gates.get(staleIngress)!;
      const winner = holdApproval(runtime, waiting, 'local', winningIngress);
      let sibling: ReturnType<typeof holdApproval> | undefined;
      try {
        await arrivedAtNative(winningGate, winner.result);
        sibling = holdApproval(runtime, waiting, 'another-operator', staleIngress);
        await arrivedAtNative(staleGate, sibling.result);
        assert.deepEqual(
          new Set((await buildIntents(store(), incidentId)).map(intent => intent.ingressId)),
          new Set([winningIngress, staleIngress]),
        );
        const unmapped = signal(incidentName, {
          service: 'unmapped',
          occurrenceId: randomUUID(),
          observedAt: new Date(Date.parse(initial.observedAt) + 1000).toISOString(),
        });
        const changed = await receiver.send(unmapped);
        assert.equal(changed.status, 202);
        assert.equal(changed.body.incidentId, incidentId);
        const superseded = await store().incident(incidentId);
        assert.ok(superseded && superseded.version > priorReport.version);
        assert.equal(superseded.application, undefined);

        winningGate.commit.resolve();
        const accepted = await Promise.race([winningGate.committed.promise, winner.result]);
        assert.equal(accepted.status, 'accepted');
        assert.deepEqual(await receipt(winningIngress), accepted);
        staleGate.commit.resolve();
        staleGate.reply.resolve();
        const stale = await sibling.result;
        assert.equal(stale.status, 'rejected');
        assert.equal(stale.code, 'stale');
        assert.equal(await receipt(staleIngress), null);
        const intentRows = await runtime.storage.ops.findMany(tables.buildIntents, {
          connection: receiver.connection.id,
          incident: incidentId,
        });
        assert.ok(
          intentRows.some(row => row.recoveryPending === true),
          `A stale accepted native move remains indexed for recovery: ${JSON.stringify(intentRows.map(row => ({ pending: row.recoveryPending, data: row.data })))}`,
        );

        const building = await card();
        assert.deepEqual(building.stages, ['building']);
        const builder = await runtime.bind(building, 'work');
        const requestCount = wire.requests.length;
        await assert.rejects(readRepository(builder), repositoryDenial);
        await assert.rejects(
          builder.call('observability_checkout', { operation: 'read', path: 'checkout.cjs' }),
          repositoryDenial,
        );
        assert.equal(wire.requests.length, requestCount);
        assert.equal((await runtime.move(cardId, 'review')).status, 'rejected');

        // Leave the accepted response behind the boundary. Only the replacement
        // integration can recover this visit from the durable intent and native receipt.
        await runtime.restartObservability();
        receiver = await runtime.directReceiver();
        const worker = runtime.worker();
        assert.equal(await store().claimHandoff(receiver.connection), undefined);
        await until(
          async () => {
            await worker.tick();
            return recoveryAttempts;
          },
          attempts => attempts > 0,
          'Restart must find the accepted but superseded Building visit without an ordinary handoff',
          5000,
        );
        assert.deepEqual((await card()).stages, ['building'], 'The failed native move must leave the retry pending');
        await worker.tick();
        assert.equal(recoveryAttempts, 1, 'A failed move should back off before retrying');
        const deferred = await runtime.storage.ops.findMany(tables.buildIntents, {
          connection: receiver.connection.id,
          incident: incidentId,
        });
        assert.ok(deferred.some(row => Number(row.recoveryNextAt) > Date.now()));
        assert.equal((await receiver.send(unmapped)).body.duplicate, true);
        const recovered = await until(
          async () => {
            await worker.tick();
            return card();
          },
          value => value.stages[0] === recoveryStage,
          'Retry must recover the original card to the visible resting phase',
          10000,
        );
        assert.ok(recoveryAttempts >= 3);
        assert.deepEqual(recovered.stages, [recoveryStage]);
        assert.ok(recovered.stageHistory.find(entry => entry.stage === 'building')?.exitedAt);
        assert.equal(recovered.stageHistory.filter(entry => entry.stage === recoveryStage).length, 1);
        const audit = await runtime.storage.getDomain<AuditStorage>('audit').list({
          orgId: 'local',
          factoryProjectId: runtime.project.id,
          actions: ['factory.work_item.stage_moved', 'factory.work_item.needs_attention'],
        });
        assert.ok(
          audit.events.some(
            event =>
              event.action === 'factory.work_item.needs_attention' &&
              String(event.metadata?.detail).includes('approval_required'),
          ),
        );
        const recovery = audit.events.find(
          event =>
            event.targets.some(target => target.type === 'work_item' && target.id === cardId) &&
            event.metadata?.from === 'building' &&
            event.metadata.to === recoveryStage,
        );
        assert.match(String(recovery?.metadata?.cause), /supersed/i);
        assert.deepEqual(await store().investigation(incidentId), priorReport);
        assert.deepEqual(await store().cardBinding(incidentId), ownership);
        assert.deepEqual(recovered.externalSource, waiting.externalSource);
        assert.equal(recovered.board, waiting.board);
        await assert.rejects(readRepository(builder), repositoryDenial);
        assert.equal((await runtime.move(cardId, 'building')).status, 'rejected');
        assert.equal((await runtime.move(cardId, 'investigating')).status, 'rejected');

        winningGate.reply.resolve();
        assert.deepEqual(await winner.result, accepted);
        assert.deepEqual(await winner.send(), accepted);
        assert.equal((await sibling.send()).status, 'rejected');
        await worker.tick();
        assert.deepEqual((await card()).stageHistory, recovered.stageHistory);

        const restored = await receiver.send(
          signal(incidentName, {
            occurrenceId: randomUUID(),
            observedAt: new Date(Date.parse(initial.observedAt) + 2000).toISOString(),
          }),
        );
        assert.equal(restored.status, 202);
        assert.equal(restored.body.incidentId, incidentId);
        assert.deepEqual((await store().incident(incidentId))?.application, ownership.application);
        await runtime.forward(receiver.connection);
        await worker.tick();
        assert.deepEqual((await card()).stages, [recoveryStage]);
        await runtime.completeInvokedPhase();
        assert.equal(
          (await runtime.move(cardId, 'investigating', { type: 'agent', bindingId: builder.binding.id })).status,
          'rejected',
        );
        assert.equal((await runtime.move(cardId, 'investigating')).status, 'accepted');
        assert.equal((await runtime.move(cardId, 'building')).status, 'rejected');
        const investigator = await awaitApproval(runtime, cardId);
        assert.deepEqual(await winner.send(), accepted);
        assert.deepEqual((await card()).stages, ['awaiting-approval']);
        assert.equal(
          (await runtime.move(cardId, 'building', { type: 'agent', bindingId: investigator.binding.id })).status,
          'rejected',
        );
        const fresh = await runtime.move(cardId, 'building');
        assert.equal(fresh.status, 'accepted');
        assert.notEqual(fresh.transitionId, accepted.transitionId);
        assert.equal((await readRepository(await runtime.bind(await card(), 'work'))).citation, repositoryCitation);
        assert.equal((await store().investigation(incidentId))?.version, (await store().incident(incidentId))?.version);
        const history = await store().detail(receiver.connection.id, 'investigationHistory');
        assert.deepEqual(
          history.rows.map(row => row.data),
          [priorReport],
        );
        assert.deepEqual(
          (await moves.list({ orgId: 'local', factoryProjectId: runtime.project.id })).map(value => value.id),
          [cardId],
        );
      } finally {
        for (const gate of gates.values()) {
          gate.commit.resolve();
          gate.reply.resolve();
        }
        await Promise.allSettled([winner.result, sibling?.result]);
      }
    });

    await t.test(`${backend}: a fresh human approval survives a delayed recovery move`, async subtest => {
      const ingress = randomUUID();
      const approval = nativeGate();
      const recovery = nativeGate();
      recovery.reply.resolve();
      let heldRecovery = false;
      const { wire, runtime } = await investigationFixture(subtest, {
        backend,
        async transition(request, native) {
          if (request.ingress.identity === ingress) return approval.pause(native);
          if (request.stage !== recoveryStage || heldRecovery) return native();
          heldRecovery = true;
          return recovery.pause(native);
        },
      });
      wire.handle(repositoryResponse);
      const incidentName = 'approval-release-change';
      const direct = await runtime.deliver(incidentName, 'direct');
      const card = () => currentCard(runtime, direct.card.id);
      await awaitApproval(runtime, direct.card.id);
      const outdated = holdApproval(runtime, await card(), 'local', ingress);
      let tick: Promise<void> | undefined;
      try {
        await arrivedAtNative(approval, outdated.result);
        const store = runtime.integration.store;
        const original = await store.incident(direct.incidentId);
        assert.ok(original?.application);
        await store.receive(
          direct.connection,
          'generic',
          randomUUID(),
          signal(incidentName, {
            occurrenceId: randomUUID(),
            release: 'checkout-next',
            observedAt: new Date(Date.parse(original.signal.observedAt) + 1000).toISOString(),
          }),
        );
        const updated = await store.incident(direct.incidentId);
        assert.ok(updated && updated.version > original.version);
        assert.deepEqual(updated.application, original.application);
        approval.commit.resolve();
        const accepted = await Promise.race([approval.committed.promise, outdated.result]);
        assert.equal(accepted.status, 'accepted');
        const oldBuild = await runtime.bind(await card(), 'work');
        const requestCount = wire.requests.length;
        await assert.rejects(
          readRepository(oldBuild),
          repositoryDenial,
          'The accepted old approval must not allow a repository read on a newer incident with the same mapping',
        );
        assert.equal(wire.requests.length, requestCount);

        approval.reply.resolve();
        tick = runtime.worker().tick();
        await until(async () => heldRecovery, Boolean, 'Accepted approval must lead to a native recovery move', 5000);
        await runtime.completeInvokedPhase();
        assert.equal((await runtime.move(direct.card.id, 'investigating')).status, 'accepted');
        await awaitApproval(runtime, direct.card.id);
        const approved = await runtime.move(direct.card.id, 'building');
        assert.equal(approved.status, 'accepted');
        assert.notEqual(approved.transitionId, accepted.transitionId);
        const newBuild = await runtime.bind(await card(), 'work');
        assert.equal((await readRepository(newBuild)).citation, repositoryCitation);
        const beforeRecovery = await card();

        recovery.commit.resolve();
        const staleRecovery = await recovery.committed.promise;
        assert.equal(staleRecovery.status, 'rejected');
        assert.equal(staleRecovery.code, 'stale');
        await tick;
        assert.deepEqual(await outdated.result, accepted);
        await runtime.worker().tick();
        assert.deepEqual((await card()).stages, ['building']);
        assert.deepEqual((await card()).stageHistory, beforeRecovery.stageHistory);
        assert.equal((await readRepository(newBuild)).citation, repositoryCitation);
        assert.deepEqual(
          (await runtime.ctx.runtime!.workItems.list({ orgId: 'local', factoryProjectId: runtime.project.id })).map(
            value => value.id,
          ),
          [direct.card.id],
        );
      } finally {
        approval.commit.resolve();
        approval.reply.resolve();
        recovery.commit.resolve();
        await Promise.allSettled([outdated.result, tick]);
      }
    });

    await t.test(`${backend}: an operator board without the recovery phase exposes a blocked reason`, async subtest => {
      const ingress = randomUUID();
      const approval = nativeGate();
      const { wire, runtime } = await investigationFixture(subtest, {
        backend,
        customBoard: true,
        async transition(request, native) {
          if (request.ingress.identity === ingress) return approval.pause(native);
          return native();
        },
      });
      wire.handle(repositoryResponse);
      const summary = 'Checkout logged Observability approval recovery status: while processing a payment';
      const direct = await runtime.deliver('custom-board-recovery', 'direct', { summary });
      await awaitApproval(runtime, direct.card.id);
      const waiting = await currentCard(runtime, direct.card.id);
      const move = holdApproval(runtime, waiting, 'local', ingress);
      try {
        await arrivedAtNative(approval, move.result);
        const initial = (await runtime.integration.store.incident(direct.incidentId))!;
        await runtime.integration.store.receive(
          direct.connection,
          'generic',
          randomUUID(),
          signal('custom-board-recovery', {
            occurrenceId: randomUUID(),
            release: 'next-release',
            observedAt: new Date(Date.parse(initial.signal.observedAt) + 1000).toISOString(),
          }),
        );
        approval.commit.resolve();
        assert.equal((await Promise.race([approval.committed.promise, move.result])).status, 'accepted');
        approval.reply.resolve();
        assert.equal((await move.result).status, 'accepted');
        await runtime.worker().tick();
        const recovered = await currentCard(runtime, direct.card.id);
        assert.deepEqual(recovered.stages, ['building']);
        const recoveryStatus = recovered.metadata?.observabilityApprovalRecovery as
          | { status?: string; reason?: string; intentId?: string }
          | undefined;
        assert.equal(recoveryStatus?.status, 'blocked');
        assert.match(String(recoveryStatus?.reason), /superseded/i);
        const [description, note] = (recovered.description || '').split(
          '\n\nObservability approval recovery status: BLOCKED\n',
        );
        assert.equal(description, waiting.description);
        assert.equal(JSON.parse(description!).summary, summary);
        assert.match(note || '', /superseded/i);
        assert.match(recovered.description || '', /superseded/i);
        const store = runtime.integration.store;
        assert.ok(recoveryStatus?.intentId);
        // Resume the intent as if the worker stopped after writing the note but before clearing it.
        assert.ok(
          await store.setBuildIntentTransitionPending(
            direct.connection,
            direct.incidentId,
            recoveryStatus.intentId,
            true,
          ),
        );
        const editedDescription = recovered.description + '\n\nOperator follow-up: waiting for checkout rollout.';
        assert.ok(
          await runtime.ctx.runtime!.workItems.update({
            orgId: 'local',
            id: recovered.id,
            userId: 'local',
            expectedRevision: recovered.revision,
            patch: { description: editedDescription },
          }),
        );
        await runtime.worker().tick();
        assert.equal((await currentCard(runtime, recovered.id)).description, editedDescription);
        const board = toBoardSource(runtime.ctx.runtime!.boards).load({
          orgId: 'local',
          factoryProjectId: runtime.project.id,
        });
        assert.equal((await board).get('operator-observability')?.phases[recoveryStage], undefined);
        const staleBuild = await runtime.bind(recovered, 'work');
        await assert.rejects(staleBuild.call('observability_repository', { path: 'checkout.cjs' }), repositoryDenial);
      } finally {
        approval.commit.resolve();
        approval.reply.resolve();
        await Promise.allSettled([move.result]);
      }
    });

    await t.test(
      `${backend}: an aged in-flight approval still recovers when acceptance wins the race with expiry`,
      async subtest => {
        const ingressId = randomUUID();
        const approval = nativeGate();
        const { wire, runtime } = await investigationFixture(subtest, {
          backend,
          async transition(request, native) {
            if (request.ingress.identity === ingressId) return approval.pause(native);
            return native();
          },
        });
        wire.handle(repositoryResponse);
        const direct = await runtime.deliver('delayed-approval-intent', 'direct');
        await awaitApproval(runtime, direct.card.id);
        const waiting = await currentCard(runtime, direct.card.id);
        const move = runtime.move(
          direct.card.id,
          'building',
          { type: 'human', id: 'local' },
          undefined,
          ingressId,
          waiting.revision,
        );
        try {
          await arrivedAtNative(approval, move);
          const intent = (await buildIntents(runtime.integration.store, direct.incidentId)).find(
            candidate => candidate.ingressId === ingressId,
          );
          assert.ok(intent && 'transitionId' in intent);
          const saved = (await runtime.storage.ops.findOne(tables.buildIntents, {
            transitionId: String(intent.transitionId),
          })) as { id: string; data: Record<string, unknown> };
          const pendingAt = Date.now() - 121_000;
          await runtime.storage.ops.updateMany(
            tables.buildIntents,
            { id: saved.id },
            {
              recoveryPendingAt: pendingAt,
              data: { ...saved.data, transitionPendingAt: pendingAt },
            },
          );
          await runtime.worker().tick();
          const pending = [];
          for await (const candidate of runtime.integration.store.buildIntentsForConnection(direct.connection))
            pending.push(candidate);
          assert.deepEqual(pending, [], 'An ambiguous row backs off instead of being rescanned every tick');
          const intentRow = (await runtime.storage.ops.findOne(tables.buildIntents, {
            transitionId: String(intent.transitionId),
          })) as { recoveryPending?: boolean; recoveryAttempts?: number; recoveryNextAt?: number };
          assert.equal(intentRow.recoveryPending, true, 'The approval stays pending during the dispatch window');
          assert.equal(intentRow.recoveryAttempts, 1);
          assert.ok(Number(intentRow.recoveryNextAt) > Date.now());
          const pendingAudit = await runtime.storage.getDomain<AuditStorage>('audit').list({
            orgId: 'local',
            factoryProjectId: runtime.project.id,
            actions: ['factory.work_item.needs_attention'],
          });
          assert.ok(
            pendingAudit.events.every(event => event.metadata?.intentId !== intent.transitionId),
            'Awaiting approval does not need operator attention while the dispatch window is open',
          );
          await runtime.worker().tick();
          assert.equal(
            (await runtime.storage.ops.findOne(tables.buildIntents, { transitionId: String(intent.transitionId) }))
              ?.recoveryAttempts,
            1,
            'A worker tick before nextAttemptAt does no repeat native lookup',
          );
          assert.deepEqual((await currentCard(runtime, direct.card.id)).stages, ['awaiting-approval']);

          const incident = (await runtime.integration.store.incident(direct.incidentId))!;
          await runtime.integration.store.receive(
            direct.connection,
            'generic',
            randomUUID(),
            signal('delayed-approval-intent', {
              service: 'unmapped',
              occurrenceId: randomUUID(),
              observedAt: new Date(Date.parse(incident.signal.observedAt) + 1000).toISOString(),
            }),
          );
          const expiredAt = Date.now() - 301_000;
          await runtime.storage.ops.updateMany(
            tables.buildIntents,
            { id: saved.id },
            {
              recoveryPendingAt: expiredAt,
              recoveryNextAt: expiredAt,
              data: { ...saved.data, transitionPendingAt: expiredAt },
            },
          );
          const workItems = runtime.ctx.runtime!.workItems;
          const commitTransition = workItems.commitTransition.bind(workItems);
          let attemptedExpiry = false;
          workItems.commitTransition = async input => {
            if (input.ingress.transitionId === intent.transitionId && input.evaluation.outcome === 'rejected') {
              attemptedExpiry = true;
              approval.commit.resolve();
              assert.equal((await approval.committed.promise).status, 'accepted');
            }
            return commitTransition(input);
          };
          await runtime.worker().tick();
          assert.equal(attemptedExpiry, true, 'Native acceptance landed between receipt lookup and expiry commit');
          assert.deepEqual((await currentCard(runtime, direct.card.id)).stages, [recoveryStage]);
          approval.reply.resolve();
          assert.equal((await move).status, 'accepted');
        } finally {
          approval.commit.resolve();
          approval.reply.resolve();
          await Promise.allSettled([move]);
        }
      },
    );

    await t.test(
      `${backend}: an ambiguous throw without a receipt keeps a late native acceptance recoverable`,
      async subtest => {
        const ingressId = randomUUID();
        const arrived = latch();
        let lateNative: (() => Promise<FactoryTransitionResult>) | undefined;
        const { wire, runtime } = await investigationFixture(subtest, {
          backend,
          async transition(request, native) {
            if (request.ingress.identity === ingressId) {
              lateNative = native;
              arrived.resolve();
              throw new Error('Native response interrupted before receipt became visible');
            }
            return native();
          },
        });
        wire.handle(repositoryResponse);
        const direct = await runtime.deliver('ambiguous-approval', 'direct');
        await awaitApproval(runtime, direct.card.id);
        const waiting = await currentCard(runtime, direct.card.id);
        const move = runtime.move(
          direct.card.id,
          'building',
          { type: 'human', id: 'local' },
          undefined,
          ingressId,
          waiting.revision,
        );
        await assert.rejects(move, /Native response interrupted/);
        await arrived.promise;
        assert.ok(lateNative);
        const recordedIntent = (await buildIntents(runtime.integration.store, direct.incidentId)).find(
          candidate => candidate.ingressId === ingressId,
        );
        assert.ok(recordedIntent && 'transitionId' in recordedIntent);
        const marked = (await runtime.storage.ops.findOne(tables.buildIntents, {
          transitionId: String(recordedIntent.transitionId),
        })) as { recoveryPending?: boolean; recoveryAttempts?: number };
        assert.equal(
          marked.recoveryPending,
          true,
          'The durable pending marker is committed immediately before the native transition call',
        );
        await runtime.restartObservability();
        await runtime.worker().tick();
        const pendingBeforeAcceptance = [];
        for await (const candidate of runtime.integration.store.buildIntentsForConnection(direct.connection))
          pendingBeforeAcceptance.push(candidate);
        assert.deepEqual(pendingBeforeAcceptance, [], 'Ambiguous native outcome is deferred with bounded backoff');
        const incident = (await runtime.integration.store.incident(direct.incidentId))!;
        await runtime.integration.store.receive(
          direct.connection,
          'generic',
          randomUUID(),
          signal('ambiguous-approval', {
            service: 'unmapped',
            occurrenceId: randomUUID(),
            observedAt: new Date(Date.parse(incident.signal.observedAt) + 1000).toISOString(),
          }),
        );
        const accepted = await lateNative!();
        assert.equal(accepted.status, 'accepted');
        await setTimeout(2200);
        await runtime.worker().tick();
        assert.deepEqual((await currentCard(runtime, direct.card.id)).stages, [recoveryStage]);
        assert.ok((await runtime.integration.store.investigation(direct.incidentId))?.findings);
      },
    );

    await t.test(
      `${backend}: a route change after intent persistence still marks and recovers the native approval`,
      async subtest => {
        const { wire, runtime } = await investigationFixture(subtest, { backend });
        wire.handle(repositoryResponse);
        const direct = await runtime.deliver('approval-route-race', 'direct');
        await awaitApproval(runtime, direct.card.id);
        const waiting = await currentCard(runtime, direct.card.id);
        const store = runtime.integration.store;
        const originalRecord = store.recordBuildIntent.bind(store);
        let changedAfterPersistence = false;
        let recordedTransitionId: string | undefined;
        store.recordBuildIntent = async (...args) => {
          const intent = await originalRecord(...args);
          if (intent && !changedAfterPersistence) {
            changedAfterPersistence = true;
            recordedTransitionId = intent.transitionId;
            const incident = (await store.incident(direct.incidentId))!;
            await store.receive(
              direct.connection,
              'generic',
              randomUUID(),
              signal('approval-route-race', {
                service: 'unmapped',
                occurrenceId: randomUUID(),
                observedAt: new Date(Date.parse(incident.signal.observedAt) + 1000).toISOString(),
              }),
            );
          }
          return intent;
        };
        const moved = await runtime.move(
          direct.card.id,
          'building',
          { type: 'human', id: 'local' },
          undefined,
          randomUUID(),
          waiting.revision,
        );
        assert.equal(moved.status, 'accepted');
        assert.equal(changedAfterPersistence, true, 'The route change happened after durable intent insertion');
        const incident = (await store.incident(direct.incidentId))!;
        assert.ok(recordedTransitionId);
        const saved = await store.buildIntentByTransition(direct.connection, direct.incidentId, recordedTransitionId);
        assert.equal(
          saved?.version,
          incident.version - 1,
          'The native boundary found the original intent by stable identity',
        );
        assert.equal(saved?.transitionPending, true, 'The accepted old-version move remains eligible for recovery');
        await runtime.restartObservability();
        await runtime.worker().tick();
        assert.deepEqual((await currentCard(runtime, direct.card.id)).stages, [recoveryStage]);
        const builder = await runtime.bind(await currentCard(runtime, direct.card.id), 'work');
        await assert.rejects(builder.call('observability_repository', { path: 'checkout.cjs' }), repositoryDenial);
      },
    );

    await t.test(`${backend}: a crash before delegate dispatch leaves no pending recovery orphan`, async subtest => {
      const { wire, runtime } = await investigationFixture(subtest, { backend });
      wire.handle(repositoryResponse);
      const direct = await runtime.deliver('pre-dispatch-crash', 'direct');
      await awaitApproval(runtime, direct.card.id);
      const waiting = await currentCard(runtime, direct.card.id);
      const incident = (await runtime.integration.store.incident(direct.incidentId))!;
      const intent = await runtime.integration.store.recordBuildIntent(direct.connection, direct.incidentId, {
        cardId: waiting.id,
        userId: 'local',
        ingressId: randomUUID(),
        version: incident.version,
        expectedRevision: waiting.revision,
      });
      assert.ok(intent, 'The approval intent is durable before Factory dispatch');
      assert.equal(intent.transitionPending, false, 'Only native transition dispatch enters the recovery queue');
      await runtime.restartObservability();
      await runtime.worker().tick();
      const pending = [];
      for await (const candidate of runtime.integration.store.buildIntentsForConnection(direct.connection))
        pending.push(candidate);
      assert.deepEqual(pending, []);
      assert.deepEqual((await currentCard(runtime, direct.card.id)).stages, ['awaiting-approval']);
    });

    await t.test(
      `${backend}: a crash after marking pending leaves the card ready for fresh approval`,
      async subtest => {
        const ingressId = randomUUID();
        let nativeDispatched = false;
        const { wire, runtime } = await investigationFixture(subtest, {
          backend,
          async transition(request, native) {
            if (request.ingress.identity === ingressId) nativeDispatched = true;
            return native();
          },
        });
        wire.handle(repositoryResponse);
        const direct = await runtime.deliver('approval-pending-crash', 'direct');
        await awaitApproval(runtime, direct.card.id);
        const waiting = await currentCard(runtime, direct.card.id);
        const store = runtime.integration.store;
        const markPending = store.setBuildIntentTransitionPending.bind(store);
        // Lose the process immediately after the durable marker, before Factory receives the move.
        store.setBuildIntentTransitionPending = async (...args) => {
          const marked = await markPending(...args);
          if (marked && args[3]) throw new Error('Process interrupted before dispatch');
          return marked;
        };
        const approve = (identity = randomUUID()) =>
          runtime.move(waiting.id, 'building', { type: 'human', id: 'local' }, undefined, identity, waiting.revision);
        await assert.rejects(approve(ingressId), /Process interrupted before dispatch/);
        assert.equal(nativeDispatched, false);
        const intent = (await buildIntents(store, direct.incidentId)).find(
          candidate => candidate.ingressId === ingressId,
        );
        assert.ok(intent && 'transitionId' in intent && typeof intent.transitionId === 'string');
        const row = await runtime.storage.ops.findOne<{ recoveryPending: boolean; data: Record<string, unknown> }>(
          tables.buildIntents,
          { transitionId: intent.transitionId },
        );
        assert.equal(row?.recoveryPending, true);

        await runtime.restartObservability();
        await runtime.worker().tick();
        const audit = await runtime.storage.getDomain<AuditStorage>('audit').list({
          orgId: 'local',
          factoryProjectId: runtime.project.id,
          actions: ['factory.work_item.needs_attention'],
        });
        assert.ok(
          audit.events.every(event => event.metadata?.intentId !== intent.transitionId),
          'A card waiting for approval should not show a false recovery diagnostic',
        );
        const pendingAt = Date.now() - 301_000;
        await runtime.storage.ops.updateMany(
          tables.buildIntents,
          { transitionId: intent.transitionId },
          {
            recoveryPendingAt: pendingAt,
            recoveryNextAt: pendingAt,
            data: { ...row.data, transitionPendingAt: pendingAt },
          },
        );
        await runtime.worker().tick();
        const retired = await runtime.storage.ops.findOne(tables.buildIntents, { transitionId: intent.transitionId });
        assert.equal(retired?.recoveryPending, false, 'The abandoned intent leaves the worker index');
        const card = await currentCard(runtime, waiting.id);
        assert.deepEqual(card.stages, ['awaiting-approval']);
        assert.equal(card.revision, waiting.revision);
        assert.equal((await approve(ingressId)).status, 'rejected', 'The abandoned ingress has a durable rejection');
        assert.equal((await approve()).status, 'accepted', 'The operator can approve again on the same card');
        assert.deepEqual((await currentCard(runtime, waiting.id)).stages, ['building']);
      },
    );
  }
});
