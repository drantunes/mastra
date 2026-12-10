import type * as filesystem from 'node:fs';
import type { posix } from 'node:path';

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
process.stdout.write(JSON.stringify(validate(fs, path, root, app, JSON.parse(files))));`;

export const checkoutFileScript = `${validation}
const [root, app, file, operation, content] = process.argv.slice(1);
const checked = validate(fs, path, root, app, [file]);
const target = checked.files[0];
if (operation === 'write') {
  fs.mkdirSync(path.dirname(target), { recursive: true });
  validate(fs, path, root, app, [file]);
  fs.writeFileSync(target, content, { flag: 'w' });
} else {
  const stat = fs.statSync(target);
  if (!stat.isFile() || stat.size > 64000) throw new Error('File unavailable');
  process.stdout.write(fs.readFileSync(target, 'utf8'));
}`;
