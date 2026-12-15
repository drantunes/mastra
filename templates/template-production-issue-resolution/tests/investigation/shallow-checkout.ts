import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { report } from '../helpers/approval-scenario.ts';
import { createCheckout, executionAt, gitAt } from '../helpers/checkout-fixture.ts';
import { investigationFixture } from '../helpers/investigation-runtime.ts';
import { isRepositoryObject, repositoryResponse } from '../helpers/investigation-wire.ts';
import { json } from '../helpers/sentry-server.ts';

test(
  'a shallow checkout verifies before push and requires published history to approve',
  { timeout: 120000 },
  async t => {
    const { wire, runtime } = await investigationFixture(t);
    const source = join(runtime.root, 'source');
    const checkout = join(runtime.root, 'checkout');
    const git = gitAt;
    await createCheckout(source);
    const hooks = git(source, 'config', 'core.hooksPath');
    git(source, 'commit', '--allow-empty', '-m', 'Record older deployed release');
    const release = git(source, 'rev-parse', 'HEAD');
    await writeFile(join(source, 'checkout.cjs'), 'module.exports = quantity => quantity > 1;\n');
    await writeFile(
      join(source, 'regression.test.cjs'),
      "require('node:assert/strict').equal(require('./checkout.cjs')(1), true);\n",
    );
    git(source, 'add', '.');
    git(source, 'commit', '-m', 'Add checkout regression fixture');
    const fork = git(source, 'rev-parse', 'HEAD');
    git(source, 'branch', 'starting-point');
    await writeFile(join(source, 'target-only.cjs'), 'module.exports = true;\n');
    git(source, 'add', 'target-only.cjs');
    git(source, 'commit', '-m', 'Advance target independently of the repair');
    const target = git(source, 'rev-parse', 'HEAD');
    git(
      runtime.root,
      'clone',
      '--depth=1',
      '--config',
      `core.hooksPath=${hooks}`,
      '--single-branch',
      '--branch',
      'starting-point',
      'file://' + source,
      checkout,
    );
    git(checkout, 'remote', 'set-url', 'origin', 'https://github.com/example/checkout.git');
    git(checkout, 'remote', 'set-url', '--push', 'origin', 'file://' + source);
    assert.equal(git(checkout, 'rev-parse', '--is-shallow-repository'), 'true');
    assert.equal(git(checkout, 'for-each-ref', 'refs/remotes/origin/main'), '');
    git(checkout, 'config', 'user.name', 'Fixture reviewer');
    git(checkout, 'config', 'user.email', 'fixture@example.invalid');
    git(checkout, 'config', 'commit.gpgSign', 'false');
    await writeFile(join(checkout, 'checkout.cjs'), 'module.exports = quantity => quantity >= 1;\n');
    git(checkout, 'commit', '-am', 'Fix checkout quantity boundary');
    const head = git(checkout, 'rev-parse', 'HEAD');

    // GitHub cannot resolve the work SHA until the native push sends it from the shallow checkout.
    let compareAvailable = true;
    let pullRequests = 0;
    let workBranch: string;
    wire.handle(request => {
      const { pathname } = request.url;
      if (isRepositoryObject(pathname)) return repositoryResponse(request, git(source, 'rev-parse', 'refs/heads/main'));
      assert.equal(request.authorization, 'Bearer fixture-installation-token');
      if (pathname === '/repos/example/checkout/pulls/23')
        return json(request.response, {
          html_url: 'https://github.com/example/checkout/pull/23',
          state: 'open',
          head: { sha: head, ref: workBranch, repo: { full_name: 'example/checkout' } },
          base: { ref: 'main', repo: { full_name: 'example/checkout' } },
        });
      if (pathname === '/repos/example/checkout/pulls') {
        assert.equal(request.method, 'POST');
        assert.equal(git(source, 'rev-parse', 'refs/heads/' + request.body.headBranch), head);
        workBranch = request.body.headBranch;
        pullRequests++;
        return json(request.response, {
          id: '23',
          url: 'https://github.com/example/checkout/pull/23',
          headSha: head,
          headBranch: request.body.headBranch,
          baseBranch: 'main',
          state: 'open',
          merged: false,
        });
      }
      const comparison = pathname.match(/^\/repos\/example\/checkout\/compare\/([a-f0-9]{40})\.\.\.([a-f0-9]{40})$/);
      assert.ok(comparison);
      const [, base, work] = comparison;
      assert.ok(base === target || base === fork);
      assert.equal(work, head);
      const published = git(source, 'for-each-ref', '--format=%(objectname)', 'refs/heads/fix').split('\n');
      if (!compareAvailable || !published.includes(work)) return json(request.response, {}, {}, 404);
      const mergeBase = git(source, 'merge-base', base, work);
      // GitHub includes changed files only on the first page. The initial
      // comparison is too large to download, but its ancestry is still available.
      if (request.url.searchParams.get('page') !== '1')
        return json(request.response, {
          base_commit: { sha: base },
          merge_base_commit: { sha: mergeBase },
          commits: [],
        });
      if (base === target) return json(request.response, { files: [{ patch: 'x'.repeat(270000) }] });
      const patch = git(source, '--no-pager', 'diff', mergeBase, work, '--', 'checkout.cjs');
      json(request.response, {
        base_commit: { sha: base },
        merge_base_commit: { sha: mergeBase },
        files: [{ filename: 'checkout.cjs', status: 'modified', patch: patch.slice(patch.indexOf('@@')) }],
      });
    });
    const incident = await runtime.deliver('shallow-repair', 'direct', { release });
    const investigator = await runtime.bind(incident.card);
    await report(investigator);
    assert.equal((await runtime.move(incident.card.id, 'awaiting-approval')).status, 'accepted');
    await runtime.completeInvokedPhase();
    assert.equal((await runtime.move(incident.card.id, 'building')).status, 'accepted');
    const card = async () => (await runtime.ctx.runtime!.workItems.get({ orgId: 'local', id: incident.card.id }))!;
    const builder = await runtime.bind(await card(), 'work');
    const sandbox = executionAt(runtime.root).workspace.sandbox;
    const buildExecution = { workspace: { sandbox } };
    const committed = { operation: 'changes', range: 'committed' };
    await assert.rejects(
      builder.call('source_control_push_branch', {}, buildExecution),
      /Verify the final clean commit/,
    );
    assert.equal((await builder.call('observability_verify', {}, buildExecution)).commit, head);
    assert.throws(() => git(source, 'cat-file', '-e', head));
    await assert.rejects(builder.call('observability_checkout', committed, buildExecution), /Comparison base history/);
    const pushed = await builder.call('source_control_push_branch', {}, buildExecution);
    assert.equal(pushed.commit, head);
    assert.equal(git(source, 'rev-parse', 'refs/heads/' + pushed.branch), head);
    // The target ref moves before the first successful comparison. The baseline still uses the earlier target SHA.
    git(source, 'merge', '--no-ff', '--no-edit', pushed.branch);
    const reviewRoot = join(runtime.root, 'review');
    const reviewCheckout = join(reviewRoot, 'checkout');
    await mkdir(reviewRoot);
    git(
      reviewRoot,
      'clone',
      '--config',
      `core.hooksPath=${hooks}`,
      '--depth=1',
      '--branch',
      pushed.branch,
      'file://' + source,
      reviewCheckout,
    );
    git(reviewCheckout, 'remote', 'set-url', 'origin', 'https://github.com/example/checkout.git');
    const reviewSandbox = executionAt(reviewRoot).workspace.sandbox;
    const execution = { workspace: { sandbox: reviewSandbox } };
    const accepted = await runtime.move(
      incident.card.id,
      'review',
      { type: 'agent', bindingId: builder.binding.id },
      builder.binding.id,
    );
    assert.equal(accepted.status, 'accepted', JSON.stringify(accepted));
    const reviewer = await runtime.bind(await card(), 'review');
    const approve = { verdict: 'approve', reviewedHeadSha: head, findings: 'Checked the quantity boundary.' };
    const publish = { title: 'Fix the checkout quantity boundary', body: 'The verified repair restores quantity one.' };
    compareAvailable = false;
    await assert.rejects(reviewer.call('factory_record_review_verdict', approve, execution), /Comparison base history/);
    await reviewer.call('factory_record_review_verdict', { ...approve, verdict: 'request changes' }, execution);
    assert.equal(pullRequests, 0);
    compareAvailable = true;
    await reviewer.call('observability_verify', {}, execution);
    await reviewer.call('factory_record_review_verdict', approve, execution);
    const result = await reviewer.call('observability_checkout', { operation: 'diff' }, execution);
    assert.match(result.diff, /\+module.exports = quantity => quantity >= 1/);
    assert.doesNotMatch(result.diff, /regression\.test\.cjs|target-only\.cjs/);
    compareAvailable = false;
    await assert.rejects(
      reviewer.call('source_control_create_change_request', publish, execution),
      /Comparison base history/,
    );
    assert.equal(pullRequests, 0);
    compareAvailable = true;
    const change = await reviewer.call('source_control_create_change_request', publish, execution);
    assert.equal(change.url, 'https://github.com/example/checkout/pull/23');
    assert.equal(pullRequests, 1);
  },
);

test('published changes apply the selector independently to both rename paths', async t => {
  const { wire, runtime } = await investigationFixture(t);
  const { connection } = await runtime.deliver('rename', 'direct');
  const app = { ...connection.applications[0], path: 'app' };
  const base = 'a'.repeat(40),
    head = 'b'.repeat(40);
  wire.handle(request =>
    json(request.response, {
      base_commit: { sha: base },
      merge_base_commit: { sha: base },
      files: [{ status: 'renamed', filename: 'app/new.ts', previous_filename: 'app/old.ts' }],
    }),
  );
  const { publishedPatch } = await import('../../src/extensions/observability/review-diff.ts');
  const changes = async (path: string) =>
    (await publishedPatch(app, base, head, async () => 'fixture', 'changes', path, 0)).diff;
  assert.equal(await changes('old.ts'), 'removed\tapp/old.ts');
  assert.equal(await changes('new.ts'), 'added\tapp/new.ts');
  assert.equal(await changes(''), 'added\tapp/new.ts\nremoved\tapp/old.ts');
});

test('an unavailable Git executable is distinct from missing history', async t => {
  const { execFileSync } = await import('node:child_process');
  const { fileURLToPath } = await import('node:url');
  const { mkdtemp, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const cwd = await mkdtemp(join(tmpdir(), 'git-launch-'));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  await mkdir(join(cwd, '.git'));
  const script = fileURLToPath(
    new URL(
      '../../src/mastra/public/observability-scripts/extensions/observability/scripts/checkout-diff.js',
      import.meta.url,
    ),
  );
  for (const base of ['a'.repeat(40), '']) {
    const output = execFileSync(process.execPath, [script, '.', base, 'b'.repeat(40), 'file.ts', '0', 'changes'], {
      cwd,
      env: { PATH: cwd },
      encoding: 'utf8',
    });
    assert.deepEqual(JSON.parse(output), { unavailable: 'launch' });
  }
});
