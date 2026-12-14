import type { ToolExecutionContext } from '@mastra/core/tools';
import type { WorkspaceSandbox } from '@mastra/core/workspace';
import { resolveSessionWorkdir } from '@mastra/factory/sandbox/session-sandbox';
import type { SandboxArguments } from '../../core/contracts/checkout-contracts.ts';
import type { Bound } from '../../core/contracts/governance-contracts.ts';
import { githubRepository } from '../../helpers/github-repository.ts';
import { BoundCommandError } from './review-diff.ts';
import { withSandboxScripts } from './sandbox-scripts.ts';
import { memoryDiagnostics, verificationFailure } from './verification-failure.ts';

/** Run checks and Git operations only inside the repository bound to this Factory session. */
export async function withCheckout<T>(
  bound: Bound,
  execution: ToolExecutionContext,
  use: (checkout: Awaited<ReturnType<typeof openCheckout>>) => Promise<T>,
) {
  const sandbox = execution.workspace?.sandbox;
  if (!sandbox?.executeCommand) throw new Error('Bound executable workspace unavailable');
  return withSandboxScripts(sandbox, async script => use(await openCheckout(bound, sandbox, script)));
}

async function openCheckout(bound: Bound, sandbox: WorkspaceSandbox, script: SandboxArguments) {
  const root = await resolveSessionWorkdir(
    bound.binding.sessionId,
    sandbox,
    githubRepository(bound.incident.application!.repository),
  );
  const oomKills = async (cwd: string) => {
    try {
      const sample = await sandbox.executeCommand!('node', script('read-oom-kills'), {
        cwd,
        timeout: 5000,
        maxRetainedBytes: 64,
      });
      return sample.exitCode === 0 ? sample.stdout.trim() : '';
    } catch {
      return '';
    }
  };
  let cpu: string | undefined;
  const execute = async (command: string, args: string[], cwd: string, configuredCheck = false) => {
    const before = configuredCheck ? await oomKills(cwd) : '';
    if (configuredCheck && cpu === undefined) {
      const probe = await sandbox.executeCommand!('node', script('verification-cpu'), {
        cwd,
        timeout: 5000,
        maxRetainedBytes: 16,
      });
      cpu = probe.exitCode === 0 && /^\d{1,6}$/.test(probe.stdout.trim()) ? probe.stdout.trim() : '';
    }
    const pin = configuredCheck && cpu;
    const result = await sandbox.executeCommand!(
      pin ? '/usr/bin/taskset' : command,
      pin ? ['-c', pin, command, ...args] : args,
      {
        cwd,
        timeout: configuredCheck ? 360000 : 120000,
        maxRetainedBytes: configuredCheck ? 65536 : 4096,
      },
    );
    if (result.exitCode !== 0 || result.timedOut || result.killed) {
      if (!configuredCheck) throw new BoundCommandError(result.timedOut || result.killed ? undefined : result.exitCode);
      const label =
        command === 'npm' && args[0] === 'run' && /^[a-z][a-z0-9:-]{0,49}$/.test(args[1] ?? '')
          ? 'npm run ' + args[1]
          : 'Verification';
      throw new Error(label + ' — ' + verificationFailure(result, memoryDiagnostics(before, await oomKills(cwd))));
    }
    return result.stdout.trim();
  };
  const boundary = async (files: string[] = []) =>
    JSON.parse(
      await execute(
        'node',
        script('check-boundary', root, bound.incident.application!.path, JSON.stringify(files)),
        root,
      ),
    ) as { root: string; application: string };
  const run = async (
    command: string,
    args: string[],
    application = false,
    files: string[] = [],
    configuredCheck = false,
  ) => {
    const checked = await boundary(files);
    return execute(
      command,
      command === 'git' ? ['--literal-pathspecs', ...args] : args,
      application ? checked.application : checked.root,
      configuredCheck,
    );
  };
  const checked = await boundary();
  if ((await run('git', ['rev-parse', '--show-toplevel'])) !== checked.root)
    throw new Error('Session Git root does not match the authorized checkout');
  const origin = await run('git', ['remote', 'get-url', 'origin']);
  let remote: URL;
  try {
    remote = new URL(origin);
  } catch {
    throw new Error('Session repository origin unavailable');
  }
  const expected = githubRepository(bound.incident.application!.repository);
  if (
    remote.protocol !== 'https:' ||
    remote.hostname !== 'github.com' ||
    ![`/${expected}`, `/${expected}.git`].includes(remote.pathname)
  )
    throw new Error('Session checkout does not match the authorized repository');
  return { root: checked.root, run, script };
}
