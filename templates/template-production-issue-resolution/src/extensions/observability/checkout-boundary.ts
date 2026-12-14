import type * as filesystem from 'node:fs';
import type { posix } from 'node:path';
import { redactSensitiveText } from './contracts.ts';

/** Runs unchanged inside the bound sandbox; lstat also sees dangling links. */
export function validateCheckoutPaths(
  fs: Pick<typeof filesystem, 'realpathSync' | 'lstatSync'>,
  path: typeof posix,
  checkout: string,
  application: string,
  files: string[],
) {
  const root = fs.realpathSync(checkout);
  const within = (base: string, target: string) => target === base || target.startsWith(base + path.sep);
  const resolve = (base: string, relative: string, required = false) => {
    if (
      path.isAbsolute(relative) ||
      relative.includes('\\') ||
      relative.includes('\0') ||
      relative.split('/').includes('..')
    )
      throw new Error('Checkout path denied');
    const target = path.resolve(base, relative);
    if (!within(base, target)) throw new Error('Checkout path denied');
    let current = base;
    let missing = false;
    for (const component of path.relative(base, target).split('/').filter(Boolean)) {
      current = path.join(current, component);
      if (missing) continue;
      let stat: ReturnType<typeof fs.lstatSync>;
      try {
        stat = fs.lstatSync(current);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || required) throw error;
        missing = true;
        continue;
      }
      // Reject all links, including links to absent targets. existsSync would
      // mistake a dangling link for a safe new path before mkdir/write/Git.
      if (stat.isSymbolicLink() || !within(base, fs.realpathSync(current))) throw new Error('Checkout symlink denied');
    }
    return target;
  };
  const git = resolve(root, '.git', true);
  // Git files may point to metadata outside this checkout. Native remediation
  // requires a self-contained checkout, not a linked worktree or submodule.
  if (!fs.lstatSync(git).isDirectory()) throw new Error('Checkout Git metadata denied');
  const app = resolve(root, application, true);
  if (!fs.lstatSync(app).isDirectory()) throw new Error('Application directory required');
  return { root, application: app, files: files.map(file => resolve(app, file)) };
}

const validation = `const fs = require('node:fs');
const path = require('node:path').posix;
const validate = (${validateCheckoutPaths.toString()});`;

export const checkoutBoundaryScript = `${validation}
const [root, app, files] = process.argv.slice(1);
const checked = validate(fs, path, root, app, JSON.parse(files));
process.stdout.write(JSON.stringify({ root: checked.root, application: checked.application }));`;

export const checkoutFileLimit = 64000;

export function textPage(source: string, safe: string, offset: number, contentId?: string) {
  if (!Number.isSafeInteger(offset) || offset < 0 || offset > safe.length) throw new Error('Invalid read offset');
  // Keep the serialized response below the sandbox's 4096-byte stdout cap,
  // including escaped control characters and multibyte UTF-8.
  let end = offset;
  let bytes = 0;
  for (const character of safe.slice(offset)) {
    bytes += Buffer.byteLength(JSON.stringify(character)) - 2;
    if (bytes > 3500 || end + character.length - offset > 2000) break;
    end += character.length;
  }
  return {
    result: safe.slice(offset, end),
    nextOffset: end < safe.length ? end : null,
    redacted: safe !== source,
    ...(end < safe.length && contentId ? { contentId } : {}),
  };
}

export function patchContentId(createHash: typeof import('node:crypto').createHash, safe: string, incomplete: boolean) {
  return createHash('sha256')
    .update(incomplete ? '1' : '0')
    .update(safe)
    .digest('hex');
}

const pageSource = `function page(source, offsetArg, expectedContentId, fileContentId) {
  let incomplete = false;
  const safe = (${redactSensitiveText.toString()})(source, () => { incomplete = true; });
  const offset = Number(offsetArg ?? 0);
  const contentId = fileContentId ??
    (${patchContentId.toString()})(require('node:crypto').createHash, safe, incomplete);
  if (offset > 0 && contentId !== expectedContentId) return { unavailable: 'changed' };
  return {
    ...(${textPage.toString()})(source, safe, offset, contentId),
    ...(fileContentId ? { contentId: fileContentId } : {}),
    ...(incomplete ? { incomplete: true } : {}),
  };
}`;

export const checkoutFileScript = `${validation}
${pageSource}
const [root, app, file, operation, encodedContent, offsetArg, expectedContentId, contentKey] = process.argv.slice(1);
const checked = validate(fs, path, root, app, [file]);
const target = checked.files[0];
if (operation === 'write') {
  fs.mkdirSync(path.dirname(target), { recursive: true });
  validate(fs, path, root, app, [file]);
  fs.writeFileSync(target, Buffer.from(encodedContent, 'base64'), { flag: 'w' });
} else {
  const stat = fs.statSync(target);
  if (!stat.isFile() || stat.size > ${checkoutFileLimit}) throw new Error('File unavailable');
  const source = fs.readFileSync(target);
  // Bind pages to the original bytes while keeping the identifier opaque for redacted files.
  const contentId = require('node:crypto').createHmac('sha256', contentKey).update(source).digest('hex');
  process.stdout.write(JSON.stringify(page(source.toString('utf8'), offsetArg, expectedContentId, contentId)));
}`;

/** Page after redaction, inside the sandbox, so retained stdout cannot lose part of a hunk or secret. */
export const checkoutDiffScript = `${validation}
${pageSource}
const [app, base, head, file, offset, operation, expectedContentId = ''] = process.argv.slice(1);
const { execFileSync, spawnSync } = require('node:child_process');
const checked = validate(fs, path, process.cwd(), app, []);
const relative = path.relative(checked.root, checked.application);
const prefix = relative ? relative + '/' : '';
const target = prefix + file;
const args = ['--no-pager', 'diff', '--no-ext-diff', '--no-textconv', '--no-renames', '--no-color',
  ...(operation === 'changes' ? ['--name-status'] : []), ...(base ? [base, head] : ['HEAD']), '--', ':(top,literal)' + target];
// Use the same exclusions as scoped file reads, including paths newly added by a repair.
for (const pattern of ['**/.*','**/.*/**','**/node_modules','**/node_modules/**','**/credentials','**/credentials/**','**/secrets','**/secrets/**']) {
  args.push(':(top,exclude,glob,icase)' + pattern);
}
if (base && spawnSync('git', ['merge-base', '--is-ancestor', base, head]).status !== 0) {
  process.stdout.write(JSON.stringify({unavailable:'history'}));
  process.exit(0);
}
let diff;
try { diff = execFileSync('git', args, { encoding: 'utf8', maxBuffer: 1024*1024, stdio: ['ignore','pipe','pipe'] }); }
catch (e) { process.stdout.write(JSON.stringify({unavailable:e.code === 'ENOBUFS' ? 'size' : 'patch'})); process.exit(0); }
if (!base) {
  const options = { encoding: 'utf8', maxBuffer: 1024*1024, stdio: ['ignore','pipe','pipe'] };
  const listing = spawnSync('git', ['ls-files', '--others', '--exclude-standard', '-z', '--', ...args.slice(args.indexOf('--') + 1)], options);
  if (listing.status !== 0) {
    process.stdout.write(JSON.stringify({unavailable:listing.error?.code === 'ENOBUFS' ? 'size' : 'patch'}));
    process.exit(0);
  }
  for (const item of listing.stdout.split('\\0').filter(Boolean)) {
    if (!item.startsWith(prefix)) continue;
    try {
      const checked = validate(fs, path, process.cwd(), app, [item.slice(prefix.length)]);
      if (!fs.lstatSync(checked.files[0]).isFile()) continue;
    } catch {
      continue;
    }
    if (operation === 'changes') diff += 'A\\t' + JSON.stringify(item).slice(1,-1) + '\\n';
    else {
      const added = spawnSync('git', ['--no-pager', 'diff', '--no-index', '--no-ext-diff', '--no-textconv', '--no-color', '--', '/dev/null', item], options);
      if (added.status !== 1) {
        process.stdout.write(JSON.stringify({unavailable:added.error?.code === 'ENOBUFS' ? 'size' : 'patch'}));
        process.exit(0);
      }
      diff += added.stdout;
    }
    if (Buffer.byteLength(diff) > 1024*1024) {
      process.stdout.write(JSON.stringify({unavailable:'size'}));
      process.exit(0);
    }
  }
}
const {result, ...rest} = page(diff, offset, expectedContentId);
process.stdout.write(JSON.stringify({diff: result, ...rest}));
`;
