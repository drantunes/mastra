import * as fs from 'node:fs';
import { posix as path } from 'node:path';

/** Check each path component inside the session checkout, including dangling links. */
export function validateCheckoutPaths(checkout: string, application: string, files: string[]) {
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
