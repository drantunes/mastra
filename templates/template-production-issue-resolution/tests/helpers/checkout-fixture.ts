import { LocalSandbox } from '@mastra/core/workspace';
import { execFileSync } from 'node:child_process';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';

export function gitAt(cwd: string, ...args: string[]) {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
}

export async function createCheckout(directory: string) {
  await mkdir(directory);
  const git = (...args: string[]) => gitAt(directory, ...args);
  git('init', '-b', 'main');
  const hooks = join(directory, '.git', 'empty-hooks');
  await mkdir(hooks);
  git('config', 'core.hooksPath', hooks);
  git('config', 'user.name', 'Fixture reviewer');
  git('config', 'user.email', 'fixture@example.invalid');
  git('config', 'commit.gpgSign', 'false');
  git('remote', 'add', 'origin', 'https://github.com/example/checkout.git');
  return git;
}

export function executionAt(workingDirectory: string, env: Record<string, string> = {}) {
  return { workspace: { sandbox: new LocalSandbox({ workingDirectory, env: { PATH: process.env.PATH, ...env } }) } };
}
