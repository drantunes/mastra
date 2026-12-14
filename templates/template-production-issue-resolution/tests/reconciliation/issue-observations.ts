import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { setTimeout } from 'node:timers/promises';
import { tables } from '../../src/core/contracts/intake-collection-contracts.ts';
import { providerRegistry } from '../../src/extensions/observability/providers/index.ts';
import { PollingWorker } from '../../src/extensions/observability/workers/polling-worker.ts';
import { backends } from '../helpers/investigation-backends.ts';
import { issue, json } from '../helpers/sentry-server.ts';
import { terminalRecurrence } from '../helpers/terminal-recurrence.ts';

import { fixture } from '../helpers/reconciliation-fixture.ts';
test('event_only_reconciliation_preserves_real_recurrences', { timeout: 120000 }, async t => {
  for (const backend of backends)
    await t.test(backend, async subtest => {
      const f = await fixture(backend, subtest);
      const deliverEvent = async (id: string, eventId: string, datetime: string) =>
        f.receiver.send(
          {
            installation: { uuid: 'installation' },
            action: 'triggered',
            data: {
              event: {
                issue_id: id,
                event_id: eventId,
                project: 'checkout',
                environment: 'production',
                title: 'Checkout application exception',
                datetime,
              },
            },
          },
          randomUUID(),
          'event_alert',
        );
      const members = [];
      const concurrentRecurrences = ['during-write', 'during-lost-ack', 'during-lost-ack-with-webhook'];
      for (const id of [
        'event-only',
        'distinct-recurrence',
        'unknown-history',
        'already-resolved-after-recurrence',
        ...concurrentRecurrences,
      ]) {
        const snapshot = issue(id, { count: id === 'unknown-history' ? '3' : '2' });
        f.issues.set(id, snapshot);
        assert.equal(
          (await deliverEvent(id, `${id}-first`, new Date(Date.parse(snapshot.lastSeen) - 1000).toISOString())).body
            .duplicate,
          false,
        );
        assert.equal((await deliverEvent(id, `${id}-second`, snapshot.lastSeen)).body.duplicate, false);
        assert.equal((await deliverEvent(id, `${id}-second`, snapshot.lastSeen)).body.duplicate, true);
        members.push(await f.investigate());
      }
      await f.resolve(members);
      assert.ok(
        (await f.actions()).every(action => action.baseline.count === 1 && action.baseline.eventCountLowerBound === 2),
      );
      const recurrent = f.issues.get('distinct-recurrence')!;
      recurrent.count = '3';
      assert.equal((await deliverEvent(recurrent.id, 'third-event-at-the-same-time', recurrent.lastSeen)).status, 202);
      const resolvedLater = f.issues.get('already-resolved-after-recurrence')!;
      resolvedLater.status = 'resolved';
      resolvedLater.count = '3';
      resolvedLater.lastSeen = new Date(Date.parse(resolvedLater.lastSeen) + 1000).toISOString();
      f.fault((request, id) => {
        if (request.method !== 'PUT' || !concurrentRecurrences.includes(id)) return false;
        const snapshot = f.issues.get(id)!;
        snapshot.status = 'resolved';
        snapshot.count = '3';
        f.mutations.push(id);
        if (id === 'during-write') json(request.response, []);
        else request.response.destroy();
        return true;
      });
      await f.worker().tick();
      const awaitingReadback = (await f.actions()).filter(action => action.issueId.startsWith('during-lost-ack'));
      assert.equal(awaitingReadback.length, 2);
      assert.ok(awaitingReadback.every(action => action.status === 'pending' && action.writeStartedAt));
      assert.equal(
        (
          await f.receiver.send(
            {
              installation: { uuid: 'installation' },
              action: 'resolved',
              data: { issue: f.issues.get('during-lost-ack-with-webhook') },
            },
            randomUUID(),
          )
        ).status,
        202,
      );
      const webhookOutcome = (await f.actions()).find(
        action => action.issueId === 'during-lost-ack-with-webhook',
      )!.status;
      await f.runtime.restartObservability();
      await setTimeout(2200);
      await f.worker().tick();
      const actions = await f.actions();
      const outcomes = Object.fromEntries(actions.map(action => [action.issueId, action.status]));
      assert.deepEqual(
        { ...outcomes, webhookOutcome },
        {
          'event-only': 'confirmed',
          'distinct-recurrence': 'retired',
          'unknown-history': 'blocked',
          'already-resolved-after-recurrence': 'retired',
          'during-write': 'retired',
          'during-lost-ack': 'retired',
          'during-lost-ack-with-webhook': 'retired',
          webhookOutcome: 'retired',
        },
      );
      for (const action of actions.filter(action => concurrentRecurrences.includes(action.issueId))) {
        assert.equal(action.baseline.issueCount, undefined);
        assert.equal(action.writeBaselineIssueCount, 2);
        assert.equal(f.issues.get(action.issueId)!.lastSeen, action.baseline.observedAt);
        if (action.issueId !== 'during-lost-ack-with-webhook') assert.equal(action.observed?.count, 3);
      }
      const initialMutations = ['event-only', ...concurrentRecurrences];
      assert.deepEqual(f.mutations.toSorted(), initialMutations.toSorted());
      await f.worker().tick();
      assert.deepEqual(f.mutations.toSorted(), initialMutations.toSorted());
      const original = members.find(member => member.id === recurrent.id)!;
      assert.ok((await f.runtime.integration.store.incident(original.incidentId))!.version > original.version);
      const later = await f.investigate();
      assert.equal(later.incidentId, original.incidentId);
      assert.ok(later.version > original.version);
      await f.resolve([later]);
      await f.worker().tick();
      assert.deepEqual(f.mutations.toSorted(), [...initialMutations, 'distinct-recurrence'].toSorted());
      assert.deepEqual(
        (await f.actions())
          .filter(action => action.incidentId === later.incidentId)
          .map(action => action.status)
          .sort(),
        ['confirmed', 'retired'],
      );
    });
});

for (const backend of backends)
  test(`${backend} reconcile polled Sentry issues using their issue-wide observation`, { timeout: 120000 }, async t => {
    const f = await fixture(backend, t, true);
    const ids = [
      'older-other-environment',
      'newer-event',
      'same-second-event',
      'legacy-baseline',
      'legacy-matched',
      'unreadable-detail',
    ];
    for (const id of ids)
      f.issues.set(
        id,
        issue(id, {
          firstSeen: '2025-01-01T00:00:00Z',
          count: ['unreadable-detail', 'legacy-matched'].includes(id) ? '1' : '2',
        }),
      );
    f.fault((request, id) => {
      if (id !== 'unreadable-detail' || request.authorization !== 'Bearer fixture-scoped-token') return false;
      json(request.response, {}, {}, 404);
      return true;
    });
    const poll = new PollingWorker(f.runtime.integration.store, f.runtime.config, providerRegistry(), {
      SENTRY_READ: 'fixture-scoped-token',
    });
    await poll.start();
    try {
      const deadline = Date.now() + 10000;
      while (!(await f.runtime.integration.store.pollSchedule(f.receiver.connection))?.pages) {
        assert.ok(Date.now() < deadline, 'The scoped polling page must commit');
        await setTimeout(25);
      }
    } finally {
      await poll.stop();
    }
    const unchanged = f.issues.get('older-other-environment')!;
    assert.equal(
      (
        await f.receiver.send(
          {
            installation: { uuid: 'installation' },
            action: 'triggered',
            data: {
              event: {
                issue_id: unchanged.id,
                event_id: 'signed-observation-of-the-polled-issue',
                project: 'checkout',
                environment: unchanged.environment,
                title: unchanged.title,
                datetime: unchanged.lastSeen,
              },
            },
          },
          randomUUID(),
          'event_alert',
        )
      ).status,
      202,
    );
    const members = [];
    for (let index = 0; index < ids.length; index++) members.push(await f.investigate());
    await f.resolve(members);
    for (const action of await f.actions()) {
      assert.equal(action.baseline.count, 1);
      assert.equal(
        action.baseline.issueCount,
        action.issueId === 'unreadable-detail' ? undefined : action.issueId === 'legacy-matched' ? 1 : 2,
      );
      if (action.issueId === 'older-other-environment') assert.equal(action.baseline.eventCountLowerBound, 1);
    }
    for (const legacy of (await f.actions()).filter(action => action.issueId.startsWith('legacy-'))) {
      delete legacy.baseline.issueCount;
      delete legacy.baseline.countMode;
      delete legacy.baseline.eventCountLowerBound;
      await f.runtime.integration.store.storage.ops.updateMany(
        tables.issueActions,
        { id: legacy.id },
        { data: legacy },
      );
    }
    const newer = f.issues.get('newer-event')!;
    newer.lastSeen = new Date(Date.parse(newer.lastSeen) + 1000).toISOString();
    f.issues.get('same-second-event')!.count = '3';
    // An issue webhook carries the global total for the same polled incident.
    assert.equal(
      (
        await f.receiver.send(
          { installation: { uuid: 'installation' }, action: 'updated', data: { issue: unchanged } },
          randomUUID(),
        )
      ).status,
      202,
    );
    await f.worker().tick();
    await f.worker().tick();
    const statuses = Object.fromEntries((await f.actions()).map(action => [action.issueId, action.status]));
    assert.deepEqual(statuses, {
      'older-other-environment': 'confirmed',
      'newer-event': 'retired',
      'same-second-event': 'retired',
      'legacy-baseline': 'blocked',
      'legacy-matched': 'confirmed',
      'unreadable-detail': 'blocked',
    });
    assert.deepEqual(f.mutations.toSorted(), ['legacy-matched', 'older-other-environment']);
  });

test('same_release_recurrence_reopens_card_after_action_retirement', { timeout: 60000 }, async t => {
  for (const backend of backends) await t.test(backend, terminalRecurrence(false, backend));
});
