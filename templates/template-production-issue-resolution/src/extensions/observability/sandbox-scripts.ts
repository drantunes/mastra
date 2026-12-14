import type { WorkspaceSandbox } from '@mastra/core/workspace';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readdir, readFile } from 'node:fs/promises';
import { join, posix, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { SandboxArguments } from '../../core/contracts/checkout-contracts.ts';

// Mastra copies the contents of src/mastra/public next to the built server.
function scriptRoot() {
  const built = fileURLToPath(new URL('./observability-scripts/', import.meta.url));
  if (existsSync(built)) return built;
  return resolve(process.env.MASTRA_PROJECT_ROOT || process.cwd(), 'src/mastra/public/observability-scripts');
}

function scriptsAt(root: string): SandboxArguments {
  return (name, ...args) => [posix.join(root, 'extensions/observability/scripts', name + '.js'), ...args];
}

/** Run trusted diagnostic scripts outside the monitored repository, even when Factory hosts the session remotely. */
export async function withSandboxScripts<T>(
  sandbox: Pick<WorkspaceSandbox, 'provider' | 'filesystem'>,
  run: (script: SandboxArguments) => Promise<T>,
): Promise<T> {
  const source = scriptRoot();
  if (sandbox.provider === 'local') return run(scriptsAt(source));

  const filesystem = sandbox.filesystem;
  if (!filesystem) throw new Error('Remote checkout requires a sandbox filesystem');
  const directory = '/tmp/observability-' + randomUUID();
  await filesystem.mkdir(directory, { recursive: false });
  try {
    // Make module resolution independent of the Node version and parent package in the VM.
    await filesystem.writeFile(posix.join(directory, 'package.json'), JSON.stringify({ type: 'module' }));
    const files = await readdir(source, { recursive: true, withFileTypes: true });
    const uploads = files
      .filter(file => file.isFile() && file.name.endsWith('.js'))
      .map(async file => {
        const relative = posix.relative(source, join(file.parentPath, file.name));
        const content = await readFile(join(source, relative));
        await filesystem.writeFile(posix.join(directory, relative), content, { recursive: true });
      });
    // Wait for every write before cleanup, even if one upload fails.
    for (const upload of await Promise.allSettled(uploads)) {
      if (upload.status === 'rejected') throw upload.reason;
    }
    return await run(scriptsAt(directory));
  } finally {
    // A failed cleanup must not trigger a second commit or hide the original failure.
    await filesystem.rmdir(directory, { recursive: true, force: true }).catch(() => {
      console.warn('[observability] Could not remove temporary sandbox scripts');
    });
  }
}
