/**
 * Collect a Git diff in the isolated sandbox created by Mastra Factory.
 * Redact sensitive text before returning diagnostic evidence to the host.
 */
import { spawnSync, type SpawnSyncOptionsWithStringEncoding } from 'node:child_process';
import * as fs from 'node:fs';
import { posix as path } from 'node:path';
import { checkoutPage } from '../../../helpers/checkout-page.ts';
import { validateCheckoutPaths } from '../checkout-boundary.ts';

const maxBuffer = 1024 * 1024;
const options: SpawnSyncOptionsWithStringEncoding = { encoding: 'utf8', maxBuffer, stdio: ['ignore', 'pipe', 'pipe'] };
function unavailable(reason: string): never {
  process.stdout.write(JSON.stringify({ unavailable: reason }));
  process.exit(0);
}
function git(args: string[], expectedStatus = 0) {
  const result = spawnSync('git', args, options);
  if (result.error) unavailable((result.error as NodeJS.ErrnoException).code === 'ENOBUFS' ? 'size' : 'launch');
  if (result.status !== expectedStatus) unavailable('patch');
  return result.stdout;
}
const [app, base, head, file, offset, operation, expectedContentId = ''] = process.argv.slice(2);
const checked = validateCheckoutPaths(process.cwd(), app, []);
const relative = path.relative(checked.root, checked.application);
const prefix = relative ? relative + '/' : '';
const target = prefix + file;
const args = [
  '--no-pager',
  'diff',
  '--no-ext-diff',
  '--no-textconv',
  '--no-renames',
  '--no-color',
  ...(operation === 'changes' ? ['--name-status'] : []),
  ...(base ? [base, head] : ['HEAD']),
  '--',
  ':(top,literal)' + target,
];
// Use the same exclusions as scoped file reads, including paths newly added by a repair.
for (const pattern of [
  '**/.*',
  '**/.*/**',
  '**/node_modules',
  '**/node_modules/**',
  '**/credentials',
  '**/credentials/**',
  '**/secrets',
  '**/secrets/**',
]) {
  args.push(':(top,exclude,glob,icase)' + pattern);
}
if (base) {
  const probe = spawnSync('git', ['merge-base', '--is-ancestor', base, head], options);
  if (probe.error) unavailable('launch');
  if (probe.status === 1) unavailable('history');
  // A shallow review clone may lack the pinned comparison commit altogether.
  if (probe.status !== 0)
    unavailable(git(['rev-parse', '--is-shallow-repository']).trim() === 'true' ? 'history' : 'patch');
}

let diff = git(args);
if (!base) {
  const pathspecs = args.slice(args.indexOf('--') + 1);
  const listing = git(['ls-files', '--others', '--exclude-standard', '-z', '--', ...pathspecs]);
  for (const item of listing.split('\0').filter(Boolean)) {
    if (!item.startsWith(prefix)) continue;
    try {
      const checked = validateCheckoutPaths(process.cwd(), app, [item.slice(prefix.length)]);
      if (!fs.lstatSync(checked.files[0]).isFile()) continue;
    } catch {
      continue;
    }
    if (operation === 'changes') diff += 'A\t' + JSON.stringify(item).slice(1, -1) + '\n';
    else
      diff += git(
        ['--no-pager', 'diff', '--no-index', '--no-ext-diff', '--no-textconv', '--no-color', '--', '/dev/null', item],
        1,
      );
    if (Buffer.byteLength(diff) > maxBuffer) {
      process.stdout.write(JSON.stringify({ unavailable: 'size' }));
      process.exit(0);
    }
  }
}
const page = checkoutPage(diff, Number(offset ?? 0), expectedContentId);
if ('unavailable' in page) {
  process.stdout.write(JSON.stringify(page));
  process.exit(0);
}
const { result, ...rest } = page;
process.stdout.write(JSON.stringify({ diff: result, ...rest }));
