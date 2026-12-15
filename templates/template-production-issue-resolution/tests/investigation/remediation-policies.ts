import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { buildIntents, report } from '../helpers/approval-scenario.ts';
import { createCheckout, executionAt } from '../helpers/checkout-fixture.ts';
import { investigationFixture, investigationRuntime } from '../helpers/investigation-runtime.ts';
import { isRepositoryObject, repositoryResponse } from '../helpers/investigation-wire.ts';
import { json } from '../helpers/sentry-server.ts';

test('remediation_respects_all_three_policies', { timeout: 120000 }, async t => {
  let beforeRepositoryAccess: (() => Promise<void>) | undefined;
  const { wire, runtime } = await investigationFixture(t, {
    beforeRepositoryAccess: async () => beforeRepositoryAccess?.(),
  });
  let issue: any;
  let ambiguous = true;
  let visible = false;
  let duplicateOnSecondPage = false;
  let mixedIssueMatches = false;
  let issuePosts = 0;
  let issueNumber = 16;
  let publishedHead = '';
  let comparisonBase = '';
  let comparisons = 0;
  let comparisonUnavailable = false;
  let publishedBranch = '';
  let publishedOpen = true;
  let pullRequests = 0;
  let extraFiles = 0;
  let issueRejection: number | undefined;
  wire.handle(request => {
    if (isRepositoryObject(request.url.pathname)) return repositoryResponse(request, undefined, extraFiles);
    if (request.url.pathname.startsWith('/repos/example/checkout/compare/')) {
      comparisons++;
      assert.equal(request.url.pathname, '/repos/example/checkout/compare/' + comparisonBase + '...' + publishedHead);
      if (comparisonUnavailable) return json(request.response, {}, {}, 404);
      return json(request.response, {
        base_commit: { sha: comparisonBase },
        merge_base_commit: { sha: comparisonBase },
        files: [
          { filename: 'checkout.cjs', status: 'modified', patch: '@@ -1 +1 @@\n-old\n+new' },
          ...['secrets', 'credentials', 'node_modules', 'lib/SECRETS', 'lib/Credentials', 'lib/node_modules'].map(
            filename => ({ filename, status: 'modified', patch: 'protected-value' }),
          ),
        ],
      });
    }
    if (request.url.pathname === '/repos/example/checkout/pulls/23') {
      return json(request.response, {
        state: publishedOpen ? 'open' : 'closed',
        merged: false,
        html_url: 'https://github.com/example/checkout/pull/23',
        head: { sha: publishedHead, ref: publishedBranch, repo: { full_name: 'Example/Checkout' } },
        base: { ref: 'main', repo: { full_name: 'Example/Checkout' } },
      });
    }
    if (request.url.pathname === '/repos/example/checkout/pulls') {
      assert.equal(request.method, 'POST');
      pullRequests++;
      publishedBranch = request.body.headBranch;
      return json(request.response, {
        id: '23',
        url: 'https://github.com/example/checkout/pull/23',
        headSha: publishedHead,
        headBranch: request.body.headBranch,
        baseBranch: 'main',
        state: 'open',
        merged: false,
      });
    }
    assert.equal(request.url.pathname, '/repos/example/checkout/issues');
    if (request.method === 'POST') {
      issuePosts++;
      if (issueRejection) return json(request.response, {}, {}, issueRejection);
      const number = ++issueNumber;
      issue = {
        user: { type: 'Bot', login: 'fixture[bot]' },
        number,
        html_url: `https://github.com/Example/Checkout/issues/${number}`,
        body: request.body.body,
      };
      if (ambiguous) {
        request.response.destroy();
        return;
      }
      return json(request.response, issue);
    }
    if (visible && issue && duplicateOnSecondPage) {
      const duplicate = { ...issue, number: 160, html_url: 'https://github.com/Example/Checkout/issues/160' };
      return json(
        request.response,
        request.url.searchParams.get('page') === '1'
          ? [issue, ...Array.from({ length: 99 }, () => ({ body: 'Unrelated issue' }))]
          : [duplicate],
      );
    }
    if (visible && issue && mixedIssueMatches) {
      return json(request.response, [
        { ...issue, user: { type: 'User', login: 'operator' } },
        { ...issue, body: 'Copied from a different issue:\n' + issue.body },
        issue,
      ]);
    }
    json(request.response, visible && issue ? [issue] : []);
  });
  const reportOnly = await runtime.deliver('report-only-defect');
  const reportBound = await runtime.bind(reportOnly.card);
  await report(reportBound);
  await assert.rejects(reportBound.call('observability_file_issue', {}), /denied/);
  assert.equal((await runtime.move(reportOnly.card.id, 'building')).status, 'rejected');
  assert.equal((await runtime.move(reportOnly.card.id, 'closed')).status, 'accepted');
  assert.equal(issuePosts, 0);
  const issueMode = await runtime.deliver('issue-defect', 'issue-driven');
  const issueBound = await runtime.bind(issueMode.card);
  assert.equal((await report(issueBound, 'performance_regression')).next, 'observability_file_issue');
  const store = runtime.integration.store;
  const originalReport = (await store.investigation(issueMode.incidentId))!;
  const reviseReport = async (value: typeof originalReport) =>
    store.updateInvestigation(issueMode.connection, issueMode.incidentId, originalReport.version, () => ({
      value,
      result: undefined,
    }));
  for (const revised of [
    { ...originalReport, classification: 'expected_behavior' as const },
    { ...originalReport, bindingId: randomUUID() },
  ]) {
    beforeRepositoryAccess = () => reviseReport(revised);
    await assert.rejects(issueBound.call('observability_file_issue', {}), /Investigation changed/);
    assert.equal(issuePosts, 0);
    assert.equal((await store.investigation(issueMode.incidentId))?.issue, undefined);
    await reviseReport(originalReport);
  }
  const latestFindings = 'The latest performance report confirms the bounded checkout regression.';
  beforeRepositoryAccess = () => reviseReport({ ...originalReport, findings: latestFindings });
  await assert.rejects(issueBound.call('observability_file_issue', {}), /ambiguous/);
  beforeRepositoryAccess = undefined;
  assert.ok(issue.body.includes(latestFindings));
  assert.equal((await runtime.move(issueMode.card.id, 'closed')).status, 'rejected');
  await assert.rejects(issueBound.call('observability_file_issue', {}), /ambiguous/);
  assert.equal(issuePosts, 1);
  visible = true;
  ambiguous = false;
  const recovered = await runtime.bind(issueMode.card);
  await report(recovered);
  duplicateOnSecondPage = true;
  await assert.rejects(recovered.call('observability_file_issue', {}), /Ambiguous duplicate issue references/);
  assert.equal(issuePosts, 1);
  duplicateOnSecondPage = false;
  issue.user.login = 'unrelated[bot]';
  await assert.rejects(recovered.call('observability_file_issue', {}), /creation is ambiguous/);
  issue.user.login = 'fixture[bot]';
  issue.user.type = 'User';
  await assert.rejects(recovered.call('observability_file_issue', {}), /creation is ambiguous/);
  issue.user.type = 'Bot';
  const body = issue.body;
  issue.body = 'Quoted: ' + body;
  await assert.rejects(recovered.call('observability_file_issue', {}), /creation is ambiguous/);
  assert.equal((await runtime.integration.store.investigation(issueMode.incidentId))?.issue?.status, 'ambiguous');
  issue.body = body;
  runtime.integration.governance.env.OBSERVABILITY_GITHUB_BOT_ID = '42';
  issue.user.id = 41;
  await assert.rejects(recovered.call('observability_file_issue', {}), /creation is ambiguous/);
  issue.user.id = 42;
  mixedIssueMatches = true;
  assert.equal((await recovered.call('observability_file_issue', {})).number, 17);
  mixedIssueMatches = false;
  assert.equal((await recovered.call('observability_file_issue', {})).number, 17);
  assert.equal(issuePosts, 1);
  assert.equal((await runtime.move(issueMode.card.id, 'closed')).status, 'accepted');
  for (const [status, number] of [
    [422, 18],
    [410, 19],
    [403, 20],
    [400, 21],
    [404, 22],
  ] as const) {
    const refused = await runtime.deliver(`issue-rejected-${status}`, 'issue-driven');
    const bound = await runtime.bind(refused.card);
    await report(bound);
    issueRejection = status;
    await assert.rejects(bound.call('observability_file_issue', {}), /GitHub rejected the issue request/);
    assert.equal((await runtime.integration.store.investigation(refused.incidentId))?.issue?.status, 'rejected');
    issueRejection = undefined;
    const correctedFindings = 'The checkout rejects quantity one. Verify that the quantity-one regression passes.';
    await report(bound, 'confirmed_defect', correctedFindings);
    const beforeRetry: number = issuePosts;
    assert.equal((await bound.call('observability_file_issue', {})).number, number);
    assert.equal(issuePosts, beforeRetry + 1);
    assert.match(issue.body, /Verify that the quantity-one regression passes/);
  }
  const postsBeforeDirect = issuePosts;
  const direct = await runtime.deliver('direct-defect', 'direct', { release: 'a'.repeat(40) });
  const investigator = await runtime.bind(direct.card);
  const listing = await investigator.call('observability_repository', { path: '' });
  assert.deepEqual(
    listing.entries.map((entry: { path: string }) => entry.path),
    ['checkout.cjs'],
  );
  assert.equal(listing.truncated, false);
  extraFiles = 100;
  const preview = await investigator.call('observability_repository', { path: '' });
  assert.equal(preview.entries.length, 100);
  assert.equal(preview.truncated, true);
  extraFiles = 0;
  await assert.rejects(
    investigator.call('observability_repository', { path: 'linked.cjs' }),
    /regular file or directory/,
  );
  await report(investigator);
  await assert.rejects(
    investigator.call('observability_checkout', { operation: 'write', path: 'checkout.cjs', content: 'bad' }),
    /denied/,
  );
  assert.equal((await runtime.move(direct.card.id, 'closed')).status, 'rejected');
  assert.equal((await runtime.move(direct.card.id, 'awaiting-approval')).status, 'accepted');
  assert.equal(
    (await runtime.move(direct.card.id, 'building', { type: 'agent', bindingId: investigator.binding.id })).status,
    'rejected',
  );
  await runtime.ctx.runtime!.workItems.revokeRunBinding({
    orgId: 'local',
    factoryProjectId: runtime.project.id,
    bindingId: investigator.binding.id,
    revokedAt: new Date(),
  });
  await runtime.completeInvokedPhase();
  const humanBuild = await runtime.move(direct.card.id, 'building');
  assert.equal(humanBuild.status, 'accepted', JSON.stringify(humanBuild));
  const buildingCard = (await runtime.ctx.runtime!.workItems.get({ orgId: 'local', id: direct.card.id }))!;
  const builder = await runtime.bind(buildingCard, 'work');
  const checkout = join(runtime.root, 'checkout');
  const git = await createCheckout(checkout);
  git('commit', '--allow-empty', '-m', 'Record older deployed release');
  const olderRelease = git('rev-parse', 'HEAD');
  const padding = '/*' + '🛒'.repeat(1600) + '*/\n' + '// order\n'.repeat(520);
  const oldSource = padding + 'module.exports = quantity => quantity > 1;\n';
  await writeFile(join(checkout, 'checkout.cjs'), oldSource);
  await writeFile(
    join(checkout, 'regression.test.cjs'),
    "const assert=require('node:assert/strict'); assert.equal(require('./checkout.cjs')(1), true);\n",
  );
  git('add', '.');
  git('commit', '-m', 'Add checkout regression fixture');
  comparisonBase = git('rev-parse', 'HEAD');
  git('switch', '-c', 'target-update');
  await writeFile(join(checkout, 'target-only.cjs'), 'module.exports = true;\n');
  git('add', 'target-only.cjs');
  git('commit', '-m', 'Advance target independently of the repair');
  git('update-ref', 'refs/remotes/origin/main', 'HEAD');
  git('switch', 'main');
  await mkdir(join(checkout, 'lib'));
  for (const file of ['secrets', 'credentials', 'node_modules', 'lib/SECRETS', 'lib/Credentials', 'lib/node_modules'])
    await writeFile(join(checkout, file), 'protected-value');
  git('add', '.');
  git('add', '-f', '--', 'node_modules', 'lib/node_modules');
  git('commit', '-m', 'Record existing private configuration');
  assert.deepEqual(git('ls-tree', '--name-only', 'HEAD', '--', 'node_modules', 'lib/node_modules').split('\n'), [
    'lib/node_modules',
    'node_modules',
  ]);
  const bare = join(runtime.root, 'remote.git');
  execFileSync('git', ['init', '--bare', bare], { stdio: 'ignore' });
  // A real Git push goes to the disposable bare fixture. The fetch origin
  // retains the authorized repository identity checked by the host.
  git('remote', 'set-url', '--push', 'origin', bare);
  const execution = executionAt(runtime.root);
  const { sandbox } = execution.workspace;
  for (const operation of ['read', 'changes', 'diff']) {
    const invalid = await builder.call(
      'observability_checkout',
      { operation, path: 'checkout.cjs', offset: 1 },
      execution,
    );
    assert.match(JSON.stringify(invalid), /contentId/);
  }
  const readPages = async (path: string) => {
    let offset = 0;
    let text = '';
    let contentId: string | undefined;
    for (;;) {
      const page = await builder.call(
        'observability_checkout',
        { operation: 'read', path, offset, contentId },
        execution,
      );
      assert.equal(typeof page.result, 'string');
      assert.match(page.contentId, /^[a-f0-9]{64}$/);
      if (contentId) assert.equal(page.contentId, contentId);
      contentId = page.contentId;
      text += page.result;
      if (page.nextOffset === null) return { text, redacted: page.redacted };
      assert.ok(Number.isInteger(page.nextOffset) && page.nextOffset > offset, 'Expected a continuation offset');
      offset = page.nextOffset;
    }
  };
  const original = await readPages('checkout.cjs');
  assert.equal(original.text, oldSource);
  assert.equal(original.redacted, false);
  await writeFile(join(checkout, 'sensitive.cjs'), padding + 'const token = "private-value";\n');
  const listed = await builder.call('observability_checkout', { operation: 'changes' }, execution);
  assert.match(listed.diff, /A\tsensitive.cjs/);
  const added = await builder.call('observability_checkout', { operation: 'diff', path: 'sensitive.cjs' }, execution);
  assert.match(added.diff, /new file mode/);
  assert.equal(added.incomplete, true, 'A truncated patch must be marked even before its final page');
  assert.doesNotMatch(added.diff, /private-value/);
  const diffContinuation = {
    operation: 'diff',
    path: 'sensitive.cjs',
    offset: added.nextOffset,
    contentId: added.contentId,
  };
  assert.ok(added.nextOffset > 0);
  assert.equal(typeof (await builder.call('observability_checkout', diffContinuation, execution)).diff, 'string');
  await writeFile(join(checkout, 'sensitive.cjs'), 'A new first line\n' + padding + 'const token = "private-value";\n');
  await assert.rejects(builder.call('observability_checkout', diffContinuation, execution), /restart at offset zero/i);
  await writeFile(join(checkout, 'sensitive.cjs'), padding + 'const token = "private-value";\n');
  assert.match(
    JSON.stringify(await builder.call('observability_checkout', { operation: 'read', path: '.' }, execution)),
    /require a file path/,
  );
  const oversized = await builder.call(
    'observability_checkout',
    {
      operation: 'write',
      path: 'large.txt',
      content: '界'.repeat(22000),
    },
    execution,
  );
  assert.match(JSON.stringify(oversized), /64000 UTF-8 bytes/);
  const fixturePath = 'argument-round-trip.txt';
  for (const content of ['Checkout\u0000ação\r\n', '']) {
    await builder.call('observability_checkout', { operation: 'write', path: fixturePath, content }, execution);
    assert.equal(await readFile(join(checkout, fixturePath), 'utf8'), content);
  }
  await unlink(join(checkout, fixturePath));
  const sensitive = await readPages('sensitive.cjs');
  assert.equal(sensitive.redacted, true);
  assert.equal(sensitive.text, padding + 'const [redacted]');
  const read = { operation: 'read', path: 'sensitive.cjs' };
  const firstRead = await builder.call('observability_checkout', read, execution);
  assert.ok(firstRead.nextOffset > 0);
  await writeFile(join(checkout, 'sensitive.cjs'), padding + 'const token = "different-private-value";\n');
  await assert.rejects(
    builder.call(
      'observability_checkout',
      { ...read, offset: firstRead.nextOffset, contentId: firstRead.contentId },
      execution,
    ),
    /restart at offset zero/i,
  );
  const restartedRead = await builder.call('observability_checkout', read, execution);
  assert.notEqual(restartedRead.contentId, firstRead.contentId);
  assert.equal(restartedRead.result, firstRead.result, 'Redaction still hides the changed value');
  await unlink(join(checkout, 'sensitive.cjs'));
  await assert.rejects(builder.call('observability_verify', {}, execution), /did not pass/);
  assert.equal((await runtime.move(direct.card.id, 'review')).status, 'rejected');
  await builder.call(
    'observability_checkout',
    { operation: 'write', path: 'checkout.cjs', content: original.text.replace('quantity > 1', 'quantity >= 1') },
    execution,
  );
  await assert.rejects(builder.call('observability_verify', {}, execution), /Commit/);
  await builder.call(
    'observability_checkout',
    { operation: 'commit', files: ['checkout.cjs'], message: 'Fix checkout quantity boundary' },
    execution,
  );
  const committed = { operation: 'changes', range: 'committed' };
  assert.equal((await builder.call('observability_checkout', committed, execution)).diff, 'M\tcheckout.cjs\n');
  git('config', 'status.showUntrackedFiles', 'no');
  const untracked = join(checkout, 'untracked-notes.txt');
  await writeFile(untracked, 'untracked data');
  await assert.rejects(builder.call('observability_verify', {}, execution), /Commit the final change/);
  await unlink(untracked);
  const verified = await builder.call('observability_verify', {}, execution);
  assert.equal(verified.commit, git('rev-parse', 'HEAD'));
  await writeFile(untracked, 'untracked data after verification');
  await assert.rejects(builder.call('source_control_push_branch', {}, execution), /Verify the final clean commit/);
  await unlink(untracked);
  const pushed = await builder.call('source_control_push_branch', {}, execution);
  publishedHead = execFileSync('git', ['--git-dir', bare, 'rev-parse', `refs/heads/${pushed.branch}`], {
    encoding: 'utf8',
  }).trim();
  assert.equal(publishedHead, verified.commit);
  const reviewMove = await runtime.move(
    direct.card.id,
    'review',
    { type: 'agent', bindingId: builder.binding.id },
    builder.binding.id,
  );
  assert.equal(reviewMove.status, 'accepted', JSON.stringify(reviewMove));
  let reviewer = await runtime.bind(
    (await runtime.ctx.runtime!.workItems.get({ orgId: 'local', id: direct.card.id }))!,
    'review',
  );
  // Simulate a receipt saved before comparison bases were verified against the target.
  await runtime.integration.store.updateInvestigation(
    direct.connection,
    direct.incidentId,
    (await runtime.integration.store.incident(direct.incidentId))!.version,
    current => {
      const { comparisonBase: _base, comparisonTarget: _target, ...legacy } = current!;
      const verification = { ...legacy.verification!, base: olderRelease };
      return { value: { ...legacy, verification }, result: undefined };
    },
  );
  const reviewChanges = await reviewer.call('observability_checkout', { operation: 'changes' }, execution);
  assert.equal(reviewChanges.diff, 'M\tcheckout.cjs\n');
  let patch = '';
  let offset = 0;
  let contentId: string | undefined;
  do {
    const page = await reviewer.call('observability_checkout', { operation: 'diff', offset, contentId }, execution);
    assert.ok(
      page.nextOffset === null || (Number.isInteger(page.nextOffset) && page.nextOffset > offset),
      'Expected an advancing diff offset or the end of the patch',
    );
    patch += page.diff;
    offset = page.nextOffset;
    contentId = page.contentId;
  } while (offset !== null);
  assert.match(patch, /\+module.exports = quantity => quantity >= 1/);
  assert.doesNotMatch(reviewChanges.diff + patch, /credentials|secrets|node_modules|protected-value/i);
  assert.ok(sandbox.executeCommand);
  const executeCommand = sandbox.executeCommand.bind(sandbox);
  sandbox.executeCommand = async (...args) => {
    if (args[0] === 'git' && args[1]?.[1] === 'merge-base')
      return { exitCode: 1, stdout: '', stderr: '', timedOut: true, success: false, executionTimeMs: 0 };
    return executeCommand(...args);
  };
  try {
    assert.equal((await reviewer.call('observability_verify', {}, execution)).commit, verified.commit);
    assert.equal(comparisons, 1, 'A timed-out local merge-base must defer to the published comparison');
  } finally {
    sandbox.executeCommand = executeCommand;
  }
  sandbox.executeCommand = async (...args) => {
    if (args[0] === 'git' && args[1]?.[1] === 'merge-base')
      return { exitCode: 0, stdout: olderRelease, stderr: '', success: true, executionTimeMs: 0 };
    if (args[0] === 'git' && args[1]?.[2] === '--is-shallow-repository')
      return { exitCode: 1, stdout: '', stderr: '', timedOut: true, success: false, executionTimeMs: 0 };
    return executeCommand(...args);
  };
  try {
    assert.equal((await reviewer.call('observability_verify', {}, execution)).commit, verified.commit);
    assert.equal(comparisons, 2, 'A timed-out shallow probe must defer to the published comparison');
    comparisonUnavailable = true;
    await assert.rejects(reviewer.call('observability_verify', {}, execution), /git rev-parse --is-shallow-repository/);
  } finally {
    comparisonUnavailable = false;
    sandbox.executeCommand = executeCommand;
  }
  // An advanced remote ref and a shallow boundary must not change which two commits the reviewer compares.
  git('update-ref', 'refs/remotes/origin/main', verified.commit);
  await writeFile(join(checkout, '.git/shallow'), verified.commit + '\n');
  const shallowList = await reviewer.call('observability_checkout', { operation: 'changes' }, execution);
  const shallowPatch = await reviewer.call('observability_checkout', { operation: 'diff' }, execution);
  assert.match(shallowList.diff, /checkout\.cjs/);
  assert.match(shallowPatch.diff, /\+new/);
  assert.doesNotMatch(shallowList.diff + shallowPatch.diff, /credentials|secrets|node_modules|protected-value/i);
  assert.equal(comparisons, 5);
  await unlink(join(checkout, '.git/shallow'));
  assert.equal((await reviewer.call('observability_verify', {}, execution)).commit, verified.commit);
  assert.equal(
    (await runtime.integration.store.investigation(direct.incidentId))?.verification?.bindingId,
    builder.binding.id,
  );
  await writeFile(join(checkout, 'uncommitted'), 'pending work');
  await assert.rejects(reviewer.call('observability_verify', {}, execution), /clean commit/);
  await unlink(join(checkout, 'uncommitted'));
  await assert.rejects(
    reviewer.call('observability_checkout', { operation: 'write', path: 'checkout.cjs', content: 'bad' }, execution),
    /Review cannot/,
  );
  assert.equal(
    (await runtime.move(direct.card.id, 'human-review')).status,
    'rejected',
    'Native approved verified change request is required',
  );
  await assert.rejects(
    reviewer.call(
      'factory_record_review_verdict',
      { verdict: 'approve', reviewedHeadSha: 'a'.repeat(40), findings: 'Wrong revision' },
      execution,
    ),
    /verified commit/,
  );
  await reviewer.call(
    'factory_record_review_verdict',
    {
      verdict: 'request changes',
      reviewedHeadSha: verified.commit,
      findings: 'Check the boundary regression in the independent suite.',
    },
    execution,
  );
  const wrongActor = await runtime.move(direct.card.id, 'building', {
    type: 'agent',
    role: 'work',
    bindingId: builder.binding.id,
  });
  assert.equal(wrongActor.status, 'rejected');
  // The native verdict applies on run end, after the review lease is released.
  await runtime.completeInvokedPhase();
  const needsRevision = await runtime.move(direct.card.id, 'building', {
    type: 'agent',
    role: 'review',
    bindingId: reviewer.binding.id,
  });
  assert.equal(needsRevision.status, 'accepted', JSON.stringify(needsRevision));
  const reread = async () => (await runtime.ctx.runtime!.workItems.get({ orgId: 'local', id: direct.card.id }))!;
  const revision = await runtime.bind(await reread(), 'work');
  await revision.call('observability_verify', {}, execution);
  assert.equal(
    (
      await runtime.move(
        direct.card.id,
        'review',
        { type: 'agent', bindingId: revision.binding.id },
        revision.binding.id,
      )
    ).status,
    'accepted',
  );
  reviewer = await runtime.bind(await reread(), 'review');
  await reviewer.call('observability_verify', {}, execution);
  await reviewer.call(
    'factory_record_review_verdict',
    {
      verdict: 'approve',
      reviewedHeadSha: verified.commit,
      findings: 'The committed regression fails before the repair and passes afterward.',
    },
    execution,
  );
  const change = await reviewer.call(
    'source_control_create_change_request',
    { title: 'Fix checkout quantity boundary', body: 'Verified regression on the published commit.' },
    execution,
  );
  assert.equal(change.url, 'https://github.com/example/checkout/pull/23');
  assert.equal(pullRequests, 1);
  publishedOpen = false;
  const closedReview = await runtime.move(
    direct.card.id,
    'human-review',
    { type: 'agent', bindingId: reviewer.binding.id },
    reviewer.binding.id,
  );
  assert.equal(closedReview.status, 'rejected');
  assert.match(closedReview.reason, /verified change request is closed/);
  publishedOpen = true;
  const humanReview = await runtime.move(
    direct.card.id,
    'human-review',
    { type: 'agent', bindingId: reviewer.binding.id },
    reviewer.binding.id,
  );
  assert.equal(humanReview.status, 'accepted', JSON.stringify(humanReview));
  assert.equal(
    (await runtime.move(direct.card.id, 'closed', { type: 'agent', bindingId: reviewer.binding.id })).status,
    'rejected',
  );
  const approved = await buildIntents(runtime.integration.store, direct.incidentId);
  assert.equal(
    (await runtime.move(direct.card.id, 'building', { type: 'agent', bindingId: reviewer.binding.id })).status,
    'rejected',
  );
  await runtime.completeInvokedPhase();
  const returned = await runtime.move(direct.card.id, 'building');
  assert.equal(returned.status, 'accepted', JSON.stringify(returned));
  assert.deepEqual(await buildIntents(runtime.integration.store, direct.incidentId), approved);
  const card = async () => (await runtime.ctx.runtime!.workItems.get({ orgId: 'local', id: direct.card.id }))!;
  const rework = await runtime.bind(await card(), 'work');
  const originalHead = git('rev-parse', 'HEAD');
  const unrelated = git('commit-tree', originalHead + '^{tree}', '-m', 'Replace the repair history');
  git('reset', '--hard', unrelated);
  await assert.rejects(
    rework.call('observability_verify', {}, execution),
    /does not descend from the pinned comparison base/,
  );
  git('reset', '--hard', originalHead);
  await rework.call(
    'observability_checkout',
    {
      operation: 'write',
      path: 'quantity.test.cjs',
      content: "require('node:assert/strict').equal(require('./checkout.cjs')(0), false);\n",
    },
    execution,
  );
  await rework.call(
    'observability_checkout',
    { operation: 'commit', files: ['quantity.test.cjs'], message: 'Cover lower boundary' },
    execution,
  );
  const revised = await rework.call('observability_verify', {}, execution);
  assert.notEqual(revised.commit, verified.commit);
  assert.equal(
    (await rework.call('observability_checkout', committed, execution)).diff,
    'M\tcheckout.cjs\nA\tquantity.test.cjs\n',
  );
  const repushed = await rework.call('source_control_push_branch', {}, execution);
  assert.equal(repushed.branch, publishedBranch);
  assert.equal(
    (await runtime.move(direct.card.id, 'review', { type: 'agent', bindingId: rework.binding.id }, rework.binding.id))
      .status,
    'accepted',
  );
  const nextReview = await runtime.bind(await card(), 'review');
  await nextReview.call('observability_verify', {}, execution);
  await nextReview.call(
    'factory_record_review_verdict',
    { verdict: 'approve', reviewedHeadSha: revised.commit, findings: 'Inspected the updated checkout.' },
    execution,
  );
  await assert.rejects(
    nextReview.call('source_control_create_change_request', { title: 'Verified existing change' }, execution),
    /must match the verified branch/,
  );
  publishedHead = execFileSync('git', ['--git-dir', bare, 'rev-parse', `refs/heads/${repushed.branch}`], {
    encoding: 'utf8',
  }).trim();
  const updated = await nextReview.call(
    'source_control_create_change_request',
    { title: 'Verified existing change' },
    execution,
  );
  assert.equal(updated.url, change.url);
  assert.equal(updated.existing, true);
  assert.equal(pullRequests, 1);
  const back = await runtime.move(
    direct.card.id,
    'human-review',
    { type: 'agent', bindingId: nextReview.binding.id },
    nextReview.binding.id,
  );
  assert.equal(back.status, 'accepted', JSON.stringify(back));
  await runtime.completeInvokedPhase();
  assert.equal((await runtime.move(direct.card.id, 'building')).status, 'accepted');
  const sameBuilder = await runtime.bind(await card(), 'work');
  assert.equal((await sameBuilder.call('observability_verify', {}, execution)).commit, revised.commit);
  assert.equal(
    (
      await runtime.move(
        direct.card.id,
        'review',
        { type: 'agent', bindingId: sameBuilder.binding.id },
        sameBuilder.binding.id,
      )
    ).status,
    'accepted',
  );
  const sameReviewer = await runtime.bind(await card(), 'review');
  const handoff = () =>
    runtime.move(
      direct.card.id,
      'human-review',
      { type: 'agent', bindingId: sameReviewer.binding.id },
      sameReviewer.binding.id,
    );
  assert.equal(
    (await handoff()).status,
    'rejected',
    'A previous revision on an identical SHA cannot approve this visit',
  );
  await assert.rejects(
    sameReviewer.call('source_control_create_change_request', { title: 'Existing change' }, execution),
    /Current review/,
  );
  await sameReviewer.call(
    'factory_record_review_verdict',
    { verdict: 'request changes', reviewedHeadSha: revised.commit, findings: 'Coverage under review.' },
    execution,
  );
  assert.equal((await handoff()).status, 'rejected');
  await sameReviewer.call('observability_verify', {}, execution);
  await sameReviewer.call(
    'factory_record_review_verdict',
    { verdict: 'approve', reviewedHeadSha: revised.commit, findings: 'Confirmed the relevant coverage.' },
    execution,
  );
  assert.equal((await handoff()).status, 'rejected', 'The open PR must be reconciled during this visit');
  assert.equal(
    (await sameReviewer.call('source_control_create_change_request', { title: 'Existing change' }, execution)).url,
    change.url,
  );
  assert.equal((await handoff()).status, 'accepted');
  assert.equal(pullRequests, 1);
  assert.equal((await runtime.move(direct.card.id, 'closed')).status, 'accepted');
  assert.equal(
    (await runtime.integration.store.investigation(direct.incidentId))!.verification!.commit,
    revised.commit,
  );
  assert.equal(
    await readFile(join(checkout, 'checkout.cjs'), 'utf8'),
    oldSource.replace('quantity > 1', 'quantity >= 1'),
  );
  assert.equal(issuePosts, postsBeforeDirect, 'Direct remediation must not file an issue');
  assert.ok(
    (await runtime.integration.store.investigation(direct.incidentId))!.changeRequest,
    'Direct remediation must complete native verified review/publication through local provider fixtures',
  );
  const legacy = await investigationRuntime({ repository: 'https://github.com/example/checkout' });
  try {
    const legacyIncident = await legacy.deliver('legacy-repository-url');
    const legacyBound = await legacy.bind(legacyIncident.card);
    assert.equal(
      (await report(legacyBound)).recorded,
      true,
      'Previously accepted repository URL mappings must retain scoped repository evidence',
    );
  } finally {
    await legacy.close();
  }
});
