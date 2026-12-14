import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { setTimeout } from 'node:timers/promises';
import { observabilityBoard } from '../../src/configs/observability-board.ts';
import { providerRegistry } from '../../src/extensions/observability/providers/index.ts';
import { backends } from '../helpers/investigation-backends.ts';
import { json } from '../helpers/sentry-server.ts';

import { fixture } from '../helpers/reconciliation-fixture.ts';
test('archive_only_final_no_remediation', { timeout: 120000 }, async t => {
  for (const backend of backends)
    await t.test(backend, async subtest => {
      const f = await fixture(backend, subtest);
      const expected = await f.deliver('expected-behavior', 'expected_behavior');
      const waiting = await f.deliver('awaiting-evidence', 'insufficient_evidence');
      await assert.rejects(
        waiting.bound.call('observability_finalize_no_remediation', { rationale: 'Evidence is incomplete' }),
        /final no-remediation/,
      );
      assert.equal((await f.runtime.move(waiting.cardId, 'closed')).status, 'accepted');
      assert.equal(
        (
          await expected.bound.call('observability_finalize_no_remediation', {
            rationale: 'The cited behavior is intentional and requires no change.',
          })
        ).status,
        'accepted',
      );
      await f.worker().tick();
      assert.equal(f.issues.get(expected.id)!.status, 'ignored');
      assert.equal((f.issues.get(expected.id) as any).substatus, 'archived_forever');
      assert.equal(f.issues.get(waiting.id)!.status, 'unresolved');
      const records = await f.actions();
      assert.equal(records.length, 1);
      assert.equal(records[0]!.status, 'confirmed');
      const snapshot = await f.runtime.integration.store.snapshot(f.receiver.connection.id);
      assert.equal(
        (snapshot.dispositions[0] as any).data.rationale,
        'The cited behavior is intentional and requires no change.',
      );
      assert.ok(await f.runtime.integration.store.investigation(expected.incidentId));
    });
});

test('recover_partial_group_without_stale_closure', { timeout: 120000 }, async t => {
  for (const backend of backends)
    await t.test(backend, async subtest => {
      const f = await fixture(backend, subtest);
      const group = [];
      for (const id of ['normal', 'lost-ack', 'throttled', 'denied', 'reopened', 'webhook-ack'])
        group.push(await f.deliver(id));
      await f.resolve(group);
      let throttle = true;
      let lost = true;
      let webhookLost = true;
      f.fault((request, id) => {
        if (id === 'denied') {
          json(request.response, { detail: 'denied' }, {}, 403);
          return true;
        }
        if (id === 'throttled' && throttle) {
          request.response.writeHead(429, { 'Retry-After': '1' });
          request.response.end('{}');
          return true;
        }
        if (((id === 'lost-ack' && lost) || (id === 'webhook-ack' && webhookLost)) && request.method === 'PUT') {
          if (id === 'webhook-ack') webhookLost = false;
          else lost = false;
          f.issues.get(id)!.status = 'resolved';
          f.mutations.push(id);
          request.response.destroy();
          return true;
        }
        return false;
      });
      await f.worker().tick();
      let records = await f.actions();
      assert.equal(records.find(action => action.issueId === 'denied')!.status, 'blocked');
      assert.equal(records.find(action => action.issueId === 'lost-ack')!.status, 'pending');
      assert.equal(records.find(action => action.issueId === 'throttled')!.status, 'pending');
      const confirmation = {
        installation: { uuid: 'installation' },
        action: 'resolved',
        data: { issue: f.issues.get('webhook-ack') },
      };
      const delivery = randomUUID();
      assert.equal((await f.receiver.send(confirmation, delivery)).status, 202);
      assert.equal((await f.receiver.send(confirmation, delivery)).body.duplicate, true);
      assert.equal((await f.actions()).find(action => action.issueId === 'webhook-ack')!.status, 'confirmed');
      const reopened = f.issues.get('reopened')!;
      reopened.status = 'unresolved';
      reopened.lastSeen = new Date().toISOString();
      reopened.count = '8';
      assert.equal(
        (
          await f.receiver.send(
            { installation: { uuid: 'installation' }, action: 'reopened', data: { issue: reopened } },
            randomUUID(),
          )
        ).status,
        202,
      );
      const oldConfirmation = {
        ...reopened,
        status: 'resolved',
        count: '7',
        lastSeen: records.find(action => action.issueId === 'reopened')!.baseline.observedAt,
      };
      assert.equal(
        (
          await f.receiver.send(
            { installation: { uuid: 'installation' }, action: 'resolved', data: { issue: oldConfirmation } },
            randomUUID(),
          )
        ).status,
        202,
      );
      throttle = false;
      await setTimeout(2200);
      await f.worker().tick();
      records = await f.actions();
      assert.equal(records.find(action => action.issueId === 'lost-ack')!.status, 'confirmed');
      assert.equal(records.find(action => action.issueId === 'throttled')!.status, 'confirmed');
      assert.equal(records.find(action => action.issueId === 'reopened')!.status, 'retired');
      assert.equal(f.issues.get('reopened')!.status, 'unresolved');
      assert.equal(f.mutations.filter(id => id === 'lost-ack').length, 1);
      await f.runtime.forward(f.receiver.connection);
      await f.runtime.worker().tick();
      const recurrent = await f.runtime.ctx.runtime!.workItems.get({
        orgId: 'local',
        id: group.find(member => member.id === 'reopened')!.cardId,
      });
      assert.equal(recurrent?.stages[0], 'investigating', 'A later recurrence returns through ordinary intake');
      const ambiguous = await f.deliver('manual-reopening');
      await f.resolve([ambiguous]);
      f.fault((request, id) => {
        if (id === ambiguous.id && request.method === 'PUT') {
          // The provider applied the write, then a person reopened without a new
          // event. The unchanged lastSeen/count cannot distinguish those states.
          f.mutations.push(id);
          request.response.destroy();
          return true;
        }
        return false;
      });
      await f.worker().tick();
      await setTimeout(2200);
      await f.worker().tick();
      assert.equal((await f.actions()).find(action => action.issueId === ambiguous.id)!.status, 'blocked');
      assert.equal(f.mutations.filter(id => id === ambiguous.id).length, 1);
      f.fault(() => false);
      const older = await f.deliver('older-accepted');
      const linked = await f.deliver('linked-rejected');
      await f.resolve([older, linked]);
      assert.equal((await f.runtime.move(linked.cardId, 'closed')).status, 'accepted');
      const card = await f.runtime.ctx.runtime!.workItems.get({ orgId: 'local', id: linked.cardId });
      assert.ok(card);
      await f.runtime.factory.upsertBoard(
        {
          ...observabilityBoard,
          phases: observabilityBoard.phases.map(phase =>
            phase.key === 'closed' ? { ...phase, nextPhases: [] } : phase,
          ),
        },
        { projects: [{ orgId: 'local', factoryProjectId: f.runtime.project.id }] },
      );
      const rejected = await f.runtime.integration.governance.requestDisposition({
        orgId: 'local',
        factoryProjectId: f.runtime.project.id,
        workItemId: card.id,
        expectedRevision: card.revision,
        ingressId: randomUUID(),
        actor: { type: 'human', id: 'local' },
        disposition: 'resolved',
        rationale: 'Another final intent that the current board refuses.',
        members: [{ incidentId: linked.incidentId, cardId: linked.cardId, version: linked.version }],
      });
      assert.equal(rejected.status, 'rejected');
      await f.runtime.factory.upsertBoard(observabilityBoard, {
        projects: [{ orgId: 'local', factoryProjectId: f.runtime.project.id }],
      });
      await f.worker().tick();
      assert.equal(
        f.issues.get(linked.id)!.status,
        'resolved',
        'A newer rejected intent must not retire accepted work',
      );
      assert.equal(
        (await f.actions()).filter(action => action.issueId === linked.id && action.status === 'confirmed').length,
        1,
      );
      assert.equal(
        (await f.actions()).filter(action => action.issueId === linked.id && action.status === 'blocked').length,
        1,
      );
      const unsupported = await f.deliver('read-only-provider');
      await f.resolve([unsupported]);
      const registry = providerRegistry();
      registry.set('sentry', {
        ...registry.get('sentry')!,
        capabilities: { webhook: true, polling: true, evidence: true },
      });
      await f.worker(registry).tick();
      assert.equal((await f.actions()).find(action => action.issueId === unsupported.id)!.status, 'blocked');
    });
});

test('verify_archive_policy_after_lost_ack_webhook', { timeout: 120000 }, async t => {
  for (const backend of backends)
    await t.test(backend, async subtest => {
      const f = await fixture(backend, subtest);
      const group = [];
      for (const id of ['archive-matched', 'archive-mismatched', 'archive-reopened']) {
        const linked = await f.deliver(id, 'expected_behavior');
        group.push(linked);
        assert.equal(
          (
            await linked.bound.call('observability_finalize_no_remediation', {
              rationale: 'The reviewed behavior needs no remediation and can be archived indefinitely.',
            })
          ).status,
          'accepted',
        );
      }
      f.fault((request, id) => {
        if (request.method !== 'PUT') return false;
        const snapshot = f.issues.get(id)!;
        snapshot.status = 'ignored';
        Object.assign(snapshot, {
          substatus: id === 'archive-mismatched' ? 'archived_until_condition_met' : 'archived_forever',
          statusDetails: id === 'archive-mismatched' ? { ignoreDuration: 60 } : {},
        });
        f.mutations.push(id);
        request.response.destroy();
        return true;
      });
      await f.worker().tick();
      for (const linked of group) {
        const action = (await f.actions()).find(action => action.issueId === linked.id)!;
        assert.equal(action.status, 'pending');
        assert.equal(action.attempts, 1);
        assert.ok(action.writeStartedAt);
        const confirmation = {
          installation: { uuid: 'installation' },
          action: 'ignored',
          data: { issue: f.issues.get(linked.id) },
        };
        const delivery = randomUUID();
        assert.equal((await f.receiver.send(confirmation, delivery)).status, 202);
        assert.equal((await f.receiver.send(confirmation, delivery)).body.duplicate, true);
        assert.equal((await f.actions()).find(action => action.issueId === linked.id)!.status, 'pending');
        assert.equal(
          (await f.runtime.integration.store.incident(linked.incidentId))!.version,
          linked.version,
          'A status acknowledgement must preserve authority for the pending policy readback',
        );
      }
      const reopened = f.issues.get('archive-reopened')!;
      const baseline = Date.parse(reopened.lastSeen);
      reopened.status = 'unresolved';
      reopened.lastSeen = new Date(baseline + 1000).toISOString();
      reopened.count = '8';
      assert.equal(
        (
          await f.receiver.send(
            { installation: { uuid: 'installation' }, action: 'reopened', data: { issue: reopened } },
            randomUUID(),
          )
        ).status,
        202,
      );
      assert.equal(
        (
          await f.receiver.send(
            {
              installation: { uuid: 'installation' },
              action: 'ignored',
              data: {
                issue: { ...reopened, status: 'ignored', count: '7', lastSeen: new Date(baseline + 1).toISOString() },
              },
            },
            randomUUID(),
          )
        ).status,
        202,
      );
      const reads = () =>
        f.wire.requests.filter(request => request.method === 'GET' && request.url.hostname === 'de.sentry.io').length;
      const readsBeforeRecovery = reads();
      await setTimeout(2200);
      await f.worker().tick();
      assert.equal(
        reads() - readsBeforeRecovery,
        2,
        'Pending archives require real Sentry readback; a reopened action stays retired',
      );
      const records = await f.actions();
      const matched = records.find(action => action.issueId === 'archive-matched')!;
      const mismatched = records.find(action => action.issueId === 'archive-mismatched')!;
      assert.equal(matched.status, 'confirmed');
      assert.equal(matched.observed?.substatus, 'archived_forever');
      assert.equal(mismatched.status, 'blocked');
      assert.equal(mismatched.observed?.substatus, 'archived_until_condition_met');
      assert.equal(mismatched.observed?.ignoreDuration, 60);
      assert.equal(records.find(action => action.issueId === 'archive-reopened')!.status, 'retired');
      assert.equal(reopened.status, 'unresolved');
      for (const linked of group) assert.equal(f.mutations.filter(id => id === linked.id).length, 1);
      for (const terminal of [matched, mismatched]) {
        const snapshot = f.issues.get(terminal.issueId)!;
        assert.equal(
          (
            await f.receiver.send(
              {
                installation: { uuid: 'installation' },
                action: 'ignored',
                data: { issue: { ...snapshot, lastSeen: new Date(Date.parse(snapshot.lastSeen) + 2).toISOString() } },
              },
              randomUUID(),
            )
          ).status,
          202,
        );
        assert.deepEqual(
          (await f.actions()).find(action => action.id === terminal.id),
          terminal,
          'Later status acknowledgements preserve confirmed and blocked audit records',
        );
      }
    });
});
