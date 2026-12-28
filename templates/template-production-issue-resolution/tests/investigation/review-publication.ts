import { reportedPhaseOutcome } from '@mastra/factory/boards/phase-outcomes';
import type { FactoryAuthUser } from '@mastra/factory/auth';
import { Hono } from 'hono';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { copyFile, mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { findPublishedChange } from '../../src/extensions/observability/governance/published-change.ts';
import { awaitApproval, type Bound, currentCard, latch } from '../helpers/approval-scenario.ts';
import { createCheckout, executionAt, gitAt } from '../helpers/checkout-fixture.ts';
import { until } from '../helpers/intake-runtime.ts';
import { investigationFixture } from '../helpers/investigation-runtime.ts';
import { isRepositoryObject, repositoryResponse } from '../helpers/investigation-wire.ts';
import { json } from '../helpers/sentry-server.ts';

test('native_publication_requires_a_current_reviewer_verification', { timeout: 120000 }, async t => {
  const { wire, runtime } = await investigationFixture(t);
  const checkout = join(runtime.root, 'checkout');
  const remote = join(runtime.root, 'remote.git');
  const git = await createCheckout(checkout);
  git('init', '--bare', remote);
  git('remote', 'set-url', '--push', 'origin', remote);
  await writeFile(join(checkout, 'checkout.cjs'), 'module.exports = quantity => quantity > 1;\n');
  await copyFile(
    new URL('../fixtures/checkout-regression.cjs', import.meta.url),
    join(checkout, 'regression.test.cjs'),
  );
  git('add', '.');
  git('commit', '-m', 'Record checkout quantity regression');
  const base = git('rev-parse', 'HEAD');
  git('update-ref', 'refs/remotes/origin/main', base);
  await writeFile(join(checkout, 'checkout.cjs'), 'module.exports = quantity => quantity >= 1;\n');
  git('commit', '-am', 'Fix checkout quantity boundary');
  const originalHead = git('rev-parse', 'HEAD');
  let head = originalHead;
  let branch = '';
  let providerPosts = 0;
  let pullRequests = 0;
  let historyReads = 0;
  let expectedPost: 'deny' | 'lose-response' | undefined;
  let historyVisible = true;
  let replacement = false;
  let ambiguousReadback = false;
  let prState: 'open' | 'closed' = 'open';
  const url = 'https://github.com/example/checkout/pull/23';
  const pullRequest = () => ({
    html_url: url,
    state: prState,
    merged: false,
    head: { sha: head, ref: branch, repo: { full_name: 'example/checkout' } },
    base: { ref: 'main', repo: { full_name: 'example/checkout' } },
  });
  const postReached = latch();
  const releasePost = latch();
  wire.handle(request => {
    if (isRepositoryObject(request.url.pathname)) return repositoryResponse(request);
    assert.equal(request.authorization, 'Bearer fixture-installation-token');
    if (request.method === 'POST') {
      assert.equal(request.url.pathname, '/repos/example/checkout/pulls');
      assert.equal(request.body.headBranch, branch);
      assert.equal(git('--git-dir', remote, 'rev-parse', 'refs/heads/' + branch), head);
      providerPosts++;
      const action = expectedPost;
      expectedPost = undefined;
      assert.ok(action, 'Unexpected pull request creation');
      if (action === 'deny') return json(request.response, {}, {}, 403);
      postReached.resolve();
      void releasePost.promise.then(() => {
        pullRequests++;
        request.response.destroy();
      });
      return;
    }
    if (request.url.pathname === '/repos/example/checkout/pulls') {
      assert.equal(request.url.searchParams.get('head'), 'example:' + branch);
      assert.equal(request.url.searchParams.get('base'), 'main');
      assert.equal(request.url.searchParams.get('state'), 'all');
      historyReads++;
      return json(
        request.response,
        pullRequests === 0 || !historyVisible
          ? []
          : replacement
            ? [
                { ...pullRequest(), state: 'closed', html_url: 'https://github.com/example/checkout/pull/22' },
                pullRequest(),
              ]
            : ambiguousReadback
              ? [pullRequest(), pullRequest()]
              : [pullRequest()],
      );
    }
    assert.equal(request.url.pathname, '/repos/example/checkout/pulls/23');
    return json(request.response, pullRequest());
  });
  const incident = await runtime.deliver('checkout-quantity-review', 'direct', { release: base });
  await awaitApproval(runtime, incident.card.id);
  assert.equal((await runtime.move(incident.card.id, 'building')).status, 'accepted');
  const card = () => currentCard(runtime, incident.card.id);
  const stored = () => runtime.integration.store.investigation(incident.incidentId);
  const enterReview = async (builder: Bound) => {
    const transition = await runtime.move(
      incident.card.id,
      'review',
      { type: 'agent', bindingId: builder.binding.id },
      builder.binding.id,
    );
    assert.equal(transition.status, 'accepted', JSON.stringify(transition));
    return runtime.bind(await card(), 'review');
  };
  const buildExecution = executionAt(runtime.root);
  let builder = await runtime.bind(await card(), 'work');
  assert.equal((await builder.call('observability_verify', {}, buildExecution)).commit, head);
  branch = (await builder.call('source_control_push_branch', {}, buildExecution)).branch;
  assert.equal(git('--git-dir', remote, 'rev-parse', 'refs/heads/' + branch), head);
  const reviewRoot = join(runtime.root, 'review');
  const reviewCheckout = join(reviewRoot, 'checkout');
  await mkdir(reviewRoot);
  gitAt(reviewRoot, 'clone', '--branch', branch, remote, reviewCheckout);
  gitAt(reviewCheckout, 'remote', 'set-url', 'origin', 'https://github.com/example/checkout.git');
  const execution = executionAt(reviewRoot);
  const failedExecution = executionAt(reviewRoot, { FIXTURE_FAIL_REVIEW: '1' });
  let reviewer = await enterReview(builder);
  const approve = (findings = 'Checked the checkout quantity boundary.'): Promise<{ outcome: string }> =>
    reviewer.call('factory_report_outcome', { outcome: 'approve', headSha: head, reason: findings }, execution);
  const requestChanges = (findings: string): Promise<{ outcome: string }> =>
    reviewer.call('factory_report_outcome', {
      outcome: 'request-changes',
      headSha: head,
      reason: findings,
    });
  const publish = (): Promise<{ url: string; existing?: boolean }> =>
    reviewer.call('source_control_create_change_request', { title: 'Fix checkout quantity boundary' }, execution);
  const handoff = () =>
    runtime.move(
      incident.card.id,
      'human-review',
      { type: 'agent', bindingId: reviewer.binding.id },
      reviewer.binding.id,
    );
  const replaceReviewer = async () => {
    const previous = reviewer.binding.id;
    await runtime.ctx.runtime!.workItems.revokeRunBinding({
      orgId: 'local',
      factoryProjectId: runtime.project.id,
      bindingId: previous,
      revokedAt: new Date(),
    });
    reviewer = await runtime.bind(await card(), 'review');
    assert.notEqual(reviewer.binding.id, previous);
  };
  const rejectsUnverified = async (expectedWrites = 0) => {
    await assert.rejects(approve(), /Current reviewer verification/);
    await assert.rejects(publish(), /Current reviewer verification/);
    assert.equal(pullRequests, expectedWrites);
  };
  const holdNativeVerdict = async (
    findings: string,
    holdAfterUpdate: boolean,
    record: () => Promise<{ outcome: string }>,
    during: () => Promise<void>,
  ) => {
    const workItems = runtime.ctx.runtime!.workItems;
    const update = workItems.update;
    const entered = latch();
    const release = latch();
    workItems.update = async input => {
      if ((input.patch.metadata?.phaseOutcome as { reason?: string } | undefined)?.reason !== findings)
        return update.call(workItems, input);
      if (holdAfterUpdate) {
        const result = await update.call(workItems, input);
        entered.resolve();
        await release.promise;
        return result;
      }
      entered.resolve();
      await release.promise;
      return update.call(workItems, input);
    };
    const recorded = record().then(
      value => ({ value, error: undefined }),
      (error: Error) => ({ value: undefined, error }),
    );
    try {
      await Promise.race([
        entered.promise,
        recorded.then(result => {
          throw result.error ?? new Error('Verdict completed before reaching the held native update');
        }),
      ]);
      await during();
    } finally {
      release.resolve();
      await recorded;
      workItems.update = update;
    }
    const result = await recorded;
    assert.ifError(result.error);
    return result.value;
  };
  await rejectsUnverified();
  const buildingEvidence = (await stored())!.verification;
  assert.equal(buildingEvidence?.bindingId, builder.binding.id);
  assert.equal((await reviewer.call('observability_verify', {}, execution)).commit, head);
  assert.equal((await approve()).outcome, 'approve');
  await assert.rejects(
    reviewer.call('factory_report_outcome', { outcome: 'approve', reason: 'Missing SHA' }, execution),
    /headSha/,
  );
  await assert.rejects(
    reviewer.call(
      'factory_report_outcome',
      { outcome: 'human_review', headSha: head, reason: 'Skip approval' },
      execution,
    ),
    /outcome/,
  );
  await assert.rejects(
    reviewer.call('source_control_create_change_request', { title: 'Wrong head', headSha: 'a'.repeat(40) }, execution),
    /verified commit/,
  );
  assert.equal((await stored())!.reviewPublication, undefined);
  assert.equal(providerPosts, 0);
  const firstReceipt = (await stored())!.reviewVerification;
  assert.equal(firstReceipt?.bindingId, reviewer.binding.id);
  await assert.rejects(reviewer.call('observability_verify', {}, failedExecution), /did not pass/);
  await rejectsUnverified();
  assert.deepEqual((await stored())!.reviewVerification, firstReceipt);
  assert.deepEqual((await stored())!.verification, buildingEvidence);

  await reviewer.call('observability_verify', {}, execution);
  const formerReceipt = (await stored())!.reviewVerification;
  await replaceReviewer();
  assert.equal((await stored())!.reviewVerificationAttemptId, formerReceipt?.attemptId);
  await rejectsUnverified();
  const findings = 'The checkout should reject fractional quantities.';
  assert.equal(
    (
      await reviewer.call(
        'factory_report_outcome',
        {
          outcome: 'request-changes',
          headSha: head,
          reason: findings,
        },
        execution,
      )
    ).outcome,
    'request-changes',
  );
  assert.equal(reportedPhaseOutcome(await card(), 'review')?.reason, findings);
  await runtime.completeInvokedPhase();
  assert.equal(
    (
      await runtime.move(incident.card.id, 'building', {
        type: 'agent',
        role: 'review',
        bindingId: reviewer.binding.id,
      })
    ).status,
    'accepted',
  );
  builder = await runtime.bind(await card(), 'work');
  await writeFile(
    join(checkout, 'checkout.cjs'),
    'module.exports = quantity => Number.isInteger(quantity) && quantity >= 1;\n',
  );
  git('commit', '-am', 'Reject fractional checkout quantities');
  head = git('rev-parse', 'HEAD');
  assert.notEqual(head, originalHead);
  assert.equal((await builder.call('observability_verify', {}, buildExecution)).commit, head);
  assert.equal((await builder.call('source_control_push_branch', {}, buildExecution)).branch, branch);
  reviewer = await enterReview(builder);
  gitAt(reviewCheckout, 'fetch', remote, 'refs/heads/' + branch);
  await assert.rejects(reviewer.call('observability_verify', {}, execution), /Review must check the verified commit/);
  gitAt(reviewCheckout, 'reset', '--hard', 'FETCH_HEAD');
  await rejectsUnverified();
  assert.equal((await stored())!.reviewVerification?.commit, originalHead);
  assert.equal((await stored())!.verification?.commit, head);

  await reviewer.call('observability_verify', {}, execution);
  const receiptBeforeRetry = (await stored())!.reviewVerification;
  await approve();
  const latchPath = join(runtime.root, 'review-check');
  const blockedExecution = executionAt(reviewRoot, { FIXTURE_REVIEW_LATCH: latchPath });
  const olderAttempt = assert.rejects(
    reviewer.call('observability_verify', {}, blockedExecution),
    /Review verification attempt changed/,
  );
  try {
    await until(async () => existsSync(latchPath + '.started'), Boolean, 'Reviewer check did not start');
    await rejectsUnverified();
    await assert.rejects(reviewer.call('observability_verify', {}, failedExecution), /did not pass/);
  } finally {
    await writeFile(latchPath + '.release', '');
    await olderAttempt;
  }
  await rejectsUnverified();
  assert.deepEqual((await stored())!.reviewVerification, receiptBeforeRetry);

  assert.equal((await reviewer.call('observability_verify', {}, execution)).commit, head);
  const reviewBindingId = reviewer.binding.id;
  await runtime.restartObservability();
  reviewer = await runtime.connectBound(reviewer.requestContext);
  assert.equal(reviewer.binding.id, reviewBindingId);
  const saved = (await stored())!;
  let receipt = saved.reviewVerification!;
  assert.equal(receipt.attemptId, saved.reviewVerificationAttemptId);
  assert.equal(receipt.version, (await runtime.integration.store.incident(incident.incidentId))!.version);
  assert.equal(receipt.workItemId, incident.card.id);
  assert.equal(receipt.bindingId, reviewBindingId);
  assert.equal(receipt.commit, head);
  assert.deepEqual(receipt.commands, [{ command: 'node', args: ['--test', 'regression.test.cjs'] }]);
  assert.ok(Number.isFinite(Date.parse(receipt.verifiedAt)));
  assert.equal(saved.verification?.commit, head);
  assert.equal(saved.verification.bindingId, builder.binding.id);
  const heldApproval = 'Approve after the native card records the checkout result.';
  assert.equal(
    (
      await holdNativeVerdict(
        heldApproval,
        true,
        () => approve(heldApproval),
        async () => {
          assert.equal(reportedPhaseOutcome(await card(), 'review')?.reason, heldApproval);
          await assert.rejects(requestChanges('A competing revision request.'), /Review verdict is in progress/);
          await assert.rejects(publish(), /Review verdict is in progress/);
          assert.equal(providerPosts, 0);
        },
      )
    ).outcome,
    'approve',
  );
  expectedPost = 'deny';
  await assert.rejects(publish(), /Configured GitHub operation unavailable/);
  assert.equal(providerPosts, 1);
  assert.equal(pullRequests, 0);
  const failed = (await stored())!.reviewPublication!;
  assert.ok(failed);
  await assert.rejects(publish(), /No matching PR yet/);
  assert.equal((await stored())!.reviewPublication?.token, failed.token);
  const clearance = { incidentId: incident.incidentId, version: receipt.version, token: failed.token };
  const api = new Hono<{ Variables: { factoryAuthUser: FactoryAuthUser } }>();
  let role = 'member';
  api.use(async (c, next) => {
    if (role)
      c.set('factoryAuthUser', { id: 'operator', organizationId: 'local', organizationRoles: { local: [role] } });
    await next();
  });
  const route = runtime.integration.routes(runtime.ctx).find(route => route.path.endsWith('/publications/clear'))!;
  assert.ok('handler' in route);
  api.post(route.path, route.handler as never);
  const clear = async (input: unknown) =>
    (
      await api.request(route.path.replace(':connectionId', incident.connection.id), {
        method: 'POST',
        body: JSON.stringify(input),
        headers: { 'Content-Type': 'application/json' },
      })
    ).status;
  assert.equal(await clear(clearance), 403);
  role = '';
  assert.equal(await clear(clearance), 403);
  role = 'admin';
  assert.equal(await clear(clearance), 400);
  const confirmed = { ...clearance, confirmation: 'provider-confirmed-no-write' };
  assert.equal(await clear(confirmed), 200);
  assert.equal((await stored())!.publicationClearance?.operator, 'operator');
  assert.equal(await clear(confirmed), 409);
  const deniedFindings = 'Keep the review open for another coverage check.';
  assert.equal(
    (
      await holdNativeVerdict(
        deniedFindings,
        false,
        () => requestChanges(deniedFindings),
        async () => {
          assert.equal(reportedPhaseOutcome(await card(), 'review')?.outcome, 'approve');
          await assert.rejects(approve(), /Review verdict is in progress/);
          await assert.rejects(publish(), /Review verdict is in progress/);
          assert.equal(providerPosts, 1);
        },
      )
    ).outcome,
    'request-changes',
  );
  assert.equal(reportedPhaseOutcome(await card(), 'review')?.reason, deniedFindings);
  assert.equal((await stored())!.reviewPublication, undefined);
  assert.equal(historyReads, 2);
  await assert.rejects(reviewer.call('observability_verify', {}, failedExecution), /did not pass/);
  await rejectsUnverified();
  assert.equal(providerPosts, 1);
  assert.equal((await reviewer.call('observability_verify', {}, execution)).commit, head);
  receipt = (await stored())!.reviewVerification!;
  assert.equal(receipt.bindingId, reviewBindingId);
  await approve();
  expectedPost = 'lose-response';

  const publication = publish().then(
    value => ({ value, error: undefined }),
    (error: Error) => ({ value: undefined, error }),
  );
  try {
    await Promise.race([
      postReached.promise,
      publication.then(result => {
        throw result.error ?? new Error('Publication finished before the held provider response');
      }),
    ]);
    await runtime.restartObservability({ keepPrevious: true });
    reviewer = await runtime.connectBound(reviewer.requestContext);
    assert.equal(reviewer.binding.id, reviewBindingId);
    await assert.rejects(reviewer.call('observability_verify', {}, failedExecution), /publication is in progress/i);
    await assert.rejects(publish(), /publication is in progress/i);
    assert.equal((await stored())!.reviewVerificationAttemptId, receipt.attemptId);
    assert.equal(pullRequests, 0);
  } finally {
    releasePost.resolve();
    await publication;
  }
  const published = await publication;
  assert.match(published.error?.message ?? '', /fetch failed/);
  assert.equal((await stored())!.changeRequest, undefined);
  assert.equal(pullRequests, 1);
  assert.equal(providerPosts, 2);
  // The write becomes visible only after an initially empty lookup.
  historyVisible = false;
  await assert.rejects(publish(), /No matching PR yet/);
  assert.equal(providerPosts, 2);
  assert.ok((await stored())!.reviewPublication);
  historyVisible = true;
  assert.equal(await clear({ ...confirmed, token: (await stored())!.reviewPublication!.token }), 409);
  replacement = true;
  const matched = await findPublishedChange(
    runtime.integration.governance,
    { incident: (await runtime.integration.store.incident(incident.incidentId))! },
    { repository: 'example/checkout', branch, base: 'main', commit: head },
  );
  assert.deepEqual(matched, { url, open: true });
  replacement = false;
  prState = 'closed';
  ambiguousReadback = true;
  await assert.rejects(publish(), /Change request history is ambiguous/);
  ambiguousReadback = false;
  await replaceReviewer();
  await assert.rejects(approve(), /Run verification to reconcile the previous publication/);
  await assert.rejects(publish(), /Current reviewer verification/);
  assert.equal(pullRequests, 1);
  assert.equal((await reviewer.call('observability_verify', {}, execution)).commit, head);
  const recovered = (await stored())!;
  assert.equal(recovered.reviewPublication, undefined);
  assert.deepEqual(recovered.changeRequest, { url, commit: head, closed: true });
  const newReceipt = recovered.reviewVerification!;
  assert.equal(newReceipt.bindingId, reviewer.binding.id);
  assert.notEqual(newReceipt.attemptId, receipt.attemptId);
  await assert.rejects(publish(), /Current review must approve/);
  assert.equal((await handoff()).status, 'rejected');
  await approve();
  await assert.rejects(publish(), /change request is closed or merged/);
  assert.deepEqual((await stored())!.changeRequest, { url, commit: head, closed: true });
  assert.equal((await handoff()).status, 'rejected');
  assert.equal(providerPosts, 2);

  prState = 'open';
  const reconciled = await publish();
  assert.equal(reconciled.url, url);
  assert.equal(reconciled.existing, true);
  assert.equal(pullRequests, 1);

  // A previously persisted receipt with the same display string but different argument boundaries is stale.
  await runtime.integration.store.updateInvestigation(
    incident.connection,
    incident.incidentId,
    newReceipt.version,
    current => ({
      value: {
        ...current!,
        reviewVerification: { ...newReceipt, commands: [{ command: 'node', args: ['--test regression.test.cjs'] }] },
      },
      result: undefined,
    }),
  );
  assert.equal((await handoff()).status, 'rejected');
  await rejectsUnverified(1);
  await reviewer.call('observability_verify', {}, execution);
  await approve();
  const retry = await publish();
  assert.equal(retry.url, url);
  assert.equal(retry.existing, true);
  assert.equal(pullRequests, 1);
  assert.equal(providerPosts, 2);
  assert.equal((await handoff()).status, 'accepted');
});
