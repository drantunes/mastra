import { LocalFilesystem } from '@mastra/core/workspace';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import { mkdir, mkdtemp, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { validateCheckoutPaths } from '../../src/extensions/observability/checkout-boundary.ts';
import { withSandboxScripts } from '../../src/extensions/observability/sandbox-scripts.ts';
import { sampleOomKills } from '../../src/extensions/observability/scripts/memory-cgroups.ts';
import { createCheckout, executionAt } from '../helpers/checkout-fixture.ts';

test('a staged diagnostic redacts data and leaves the checkout clean when a later path check fails', async t => {
  const root = await mkdtemp(join(tmpdir(), 'diagnostic-checkout-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const git = await createCheckout(join(root, 'repo'));
  const checkout = fs.realpathSync(join(root, 'repo'));
  const file = 'file with spaces.txt';
  await writeFile(join(checkout, file), 'error\npassword=private-fixture');
  git('add', '--', file);
  git('commit', '-m', 'Add fixture');
  const { sandbox } = executionAt(checkout).workspace;
  t.after(() => sandbox.stop());

  // Exercise the same file transfer as a remote session using a real Mastra filesystem on this machine.
  const filesystem = new LocalFilesystem({ basePath: '/tmp' });
  let scriptPath = '';
  await assert.rejects(
    withSandboxScripts({ provider: 'separate-filesystem', filesystem }, async script => {
      const read = script('checkout-file', checkout, '.', file, 'read', '', '0', '', 'fixture-key');
      scriptPath = read[0];
      const page = await sandbox.executeCommand!('node', read);
      assert.equal(page.exitCode, 0, page.stderr);
      assert.equal(JSON.parse(page.stdout).result, 'error\n[redacted]');
      assert.equal(git('status', '--porcelain'), '');
      const denied = await sandbox.executeCommand!('node', script('check-boundary', checkout, '..', '[]'));
      if (denied.exitCode !== 0) throw new Error(denied.stderr);
    }),
    /Checkout path denied/,
  );
  assert.equal(fs.existsSync(scriptPath), false);
});

test('checkout rejects dangling links and external Git metadata before accessing files', async t => {
  const root = await mkdtemp(join(tmpdir(), 'checkout-boundary-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const checkout = fs.realpathSync(root);
  const app = join(checkout, 'app');
  const git = join(checkout, '.git');
  await mkdir(app);
  await mkdir(git);
  await writeFile(join(app, 'source.ts'), '');
  const validate = (dir: string, ...files: string[]) => validateCheckoutPaths(checkout, dir, files);
  assert.deepEqual(validate('app', 'source.ts', 'new/nested.ts').files, [
    join(app, 'source.ts'),
    join(app, 'new/nested.ts'),
  ]);
  assert.throws(() => validate('../other'), /path denied/);
  assert.throws(() => validate('app', '../other/file'), /path denied/);
  for (const link of [join(app, 'absent-target'), join(checkout, 'linked-app')]) {
    await symlink('absent', link);
  }
  assert.throws(() => validate('app', 'absent-target/new.ts'), /symlink denied/);
  assert.throws(() => validate('linked-app'), /symlink denied/);
  await rm(git, { recursive: true });
  await symlink('absent', git);
  assert.throws(() => validate('app'), /symlink denied/);
  await unlink(git);
  await writeFile(git, 'gitdir: ../elsewhere');
  assert.throws(() => validate('app'), /Git metadata denied/);
});

test('OOM verification reads the nearest cgroup counter exposed by either memory controller', async () => {
  const { memoryDiagnostics } = await import('../../src/extensions/observability/verification-failure.ts');
  const mount = '/sys/fs/cgroup';
  for (const version of [1, 2]) {
    const counter = version === 2 ? 'memory.events' : 'memory.oom_control';
    const marker = version === 2 ? 'memory.max' : 'memory.limit_in_bytes';
    const matchingController = version === 2 ? 'cgroup2 cgroup rw' : 'cgroup cgroup rw,memory';
    const files = new Map([
      ['/proc/self/cgroup', (version === 2 ? '0::' : '5:memory:') + '/parent/child'],
      ['/proc/self/mountinfo', `1 2 0:1 / ${mount} rw - ${matchingController}`],
      [`${mount}/parent/${marker}`, '1024'],
      [`${mount}/parent/${counter}`, 'oom_kill 7'],
    ]);
    const run = () =>
      sampleOomKills(
        path => files.get(path) ?? '',
        path => files.has(path),
      );
    const before = run();
    assert.equal(before, '7 - -');
    files.set(`${mount}/parent/${counter}`, 'oom_kill 9');
    assert.deepEqual(memoryDiagnostics(before, run()), ['cgroup OOM kills during check=2']);
    files.set(`${mount}/parent/child/${counter}`, 'oom_kill 0');
    assert.equal(run(), '0 - -');
  }
});

test('failed verification reports diagnostics without including assertion values', async () => {
  const { memoryDiagnostics, verificationFailure } =
    await import('../../src/extensions/observability/verification-failure.ts');
  const diagnostic = verificationFailure({
    exitCode: 1,
    stdout: 'not ok 2 - customer private test\n',
    stderr: 'AssertionError: password=private-example',
  });
  assert.match(diagnostic, /exit=1.*failure markers=1.*assertion failed/);
  assert.doesNotMatch(diagnostic, /customer|password|private/);
  assert.deepEqual(memoryDiagnostics('- 12 1048576', '- 14 1048576'), [
    'kernel OOM kills during check=2',
    'kernel memory MiB=1024',
  ]);
  assert.deepEqual(memoryDiagnostics('', 'not available'), []);
  const located = verificationFailure({
    exitCode: 1,
    stderr:
      "TypeError: Cannot read properties of undefined (reading 'private-value') at /workspace/repo/tests/unit/cart.test.mjs:13:18",
  });
  assert.match(located, /property access on a missing value/);
  assert.doesNotMatch(located, /private-value|workspace|cart.test/);
  const compiler = verificationFailure({
    exitCode: 1,
    stderr: 'Error: bindings not loaded yet. private-request-body at tests/unit/component.test.mjs:10:36',
  });
  assert.match(compiler, /asynchronous initialization/);
  assert.doesNotMatch(compiler, /private-request-body|component.test/);
  assert.match(
    verificationFailure({ exitCode: 1, stderr: 'TypeError: dependency.method is not a function' }),
    /inspect runtime exports/,
  );
});
