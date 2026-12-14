import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { buildIntents, report } from '../helpers/approval-scenario.ts';
import { createCheckout, executionAt } from '../helpers/checkout-fixture.ts';
import { signal } from '../helpers/intake-runtime.ts';
import { investigationFixture } from '../helpers/investigation-runtime.ts';
import { repositoryResponse } from '../helpers/investigation-wire.ts';

test('superseded_direct_build_and_review_require_human_reinvestigation', { timeout: 120000 }, async t => {
  const { wire, runtime } = await investigationFixture(t);
  wire.handle(repositoryResponse);
  const direct = await runtime.deliver('superseded-direct', 'direct');
  const currentCard = () => runtime.ctx.runtime!.workItems.get({ orgId: 'local', id: direct.card.id });
  const checkout = join(runtime.root, 'checkout');
  const git = await createCheckout(checkout);
  await writeFile(join(checkout, 'checkout.cjs'), 'module.exports = quantity => quantity >= 1;\n');
  await writeFile(
    join(checkout, 'regression.test.cjs'),
    "require('node:assert/strict').equal(require('./checkout.cjs')(1), true);\n",
  );
  git('add', '.');
  git('commit', '-m', 'Add passing checkout regression');
  git('update-ref', 'refs/remotes/origin/main', git('rev-parse', 'HEAD'));
  const execution = executionAt(runtime.root);
  let investigator = await runtime.bind(direct.card);
  await report(investigator);
  assert.equal((await runtime.move(direct.card.id, 'awaiting-approval')).status, 'accepted');
  await runtime.ctx.runtime!.workItems.revokeRunBinding({
    orgId: 'local',
    factoryProjectId: runtime.project.id,
    bindingId: investigator.binding.id,
    revokedAt: new Date(),
  });
  await runtime.completeInvokedPhase();
  assert.equal((await runtime.move(direct.card.id, 'building')).status, 'accepted');
  for (const stage of ['building', 'review']) {
    const active = await runtime.bind((await currentCard())!, stage === 'building' ? 'work' : 'review');
    const before = (await runtime.integration.store.incident(direct.incidentId))!;
    const next = signal('superseded-direct', {
      occurrenceId: randomUUID(),
      observedAt: new Date(Date.parse(before.signal.observedAt) + 1000).toISOString(),
      release: `release-${stage}`,
    });
    await runtime.integration.store.receive(direct.connection, 'generic', randomUUID(), next);
    const updated = (await runtime.integration.store.incident(direct.incidentId))!;
    assert.ok(updated.version > before.version);
    await runtime.forward(direct.connection);
    await runtime.worker().tick();
    assert.equal((await currentCard())!.stages[0], stage, 'Fresh facts never automatically reset an underway phase');
    if (stage === 'review') {
      const requestCount = wire.requests.length;
      await assert.rejects(
        active.call('observability_repository', { path: 'checkout.cjs' }),
        /denied|no longer authorized/,
      );
      assert.equal(wire.requests.length, requestCount);
    }
    await assert.rejects(
      active.call('observability_checkout', { operation: 'read', path: 'checkout.cjs' }, execution),
      /denied|no longer authorized/,
    );
    await assert.rejects(active.call('source_control_push_branch', {}, execution), /denied|no longer authorized/);
    assert.equal(
      (await runtime.move(direct.card.id, stage === 'building' ? 'review' : 'human-review')).status,
      'rejected',
    );
    assert.equal(
      (await runtime.move(direct.card.id, 'investigating', { type: 'agent', bindingId: active.binding.id })).status,
      'rejected',
    );
    await runtime.completeInvokedPhase();
    const recovery = await runtime.move(direct.card.id, 'investigating');
    assert.equal(recovery.status, 'accepted', JSON.stringify(recovery));
    await assert.rejects(
      active.call('observability_evidence', { kind: 'summary' }),
      /binding required|current observability phase/,
    );
    assert.deepEqual(await buildIntents(runtime.integration.store, direct.incidentId), []);
    investigator = await runtime.bind((await currentCard())!);
    assert.equal(
      (await runtime.move(direct.card.id, 'awaiting-approval')).status,
      'rejected',
      'Stale report is not reusable',
    );
    await report(investigator);
    const refreshed = (await runtime.integration.store.investigation(direct.incidentId))!;
    assert.equal(refreshed.version, updated.version);
    assert.equal(refreshed.verification, undefined);
    assert.equal(refreshed.changeRequest, undefined);
    assert.equal((await runtime.move(direct.card.id, 'awaiting-approval')).status, 'accepted');
    await runtime.ctx.runtime!.workItems.revokeRunBinding({
      orgId: 'local',
      factoryProjectId: runtime.project.id,
      bindingId: investigator.binding.id,
      revokedAt: new Date(),
    });
    await runtime.completeInvokedPhase();
    assert.equal((await runtime.move(direct.card.id, 'building')).status, 'accepted');
    assert.equal((await buildIntents(runtime.integration.store, direct.incidentId))[0].version, updated.version);
    assert.equal(
      (await runtime.move(direct.card.id, 'investigating')).status,
      'rejected',
      'Current approval cannot be reset casually',
    );
    const resumed = await runtime.bind((await currentCard())!, 'work');
    const file = await resumed.call('observability_checkout', { operation: 'read', path: 'checkout.cjs' }, execution);
    assert.equal(file.result, 'module.exports = quantity => quantity >= 1;\n');
    const verified = await resumed.call('observability_verify', {}, execution);
    assert.equal(verified.commit, git('rev-parse', 'HEAD'));
    await assert.rejects(
      active.call('observability_checkout', { operation: 'read', path: 'checkout.cjs' }, execution),
      /binding required|current observability phase|no longer authorized/,
    );
    if (stage === 'building') {
      assert.equal(
        (
          await runtime.move(
            direct.card.id,
            'review',
            { type: 'agent', bindingId: resumed.binding.id },
            resumed.binding.id,
          )
        ).status,
        'accepted',
      );
    }
  }
});
