import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { loadEnvFile } from 'node:process';
import type { MastraFactory } from '@mastra/factory';

function skipDotenv(): boolean {
  return process.env.MASTRA_SKIP_DOTENV === '1' || process.env.MASTRA_SKIP_DOTENV === 'true';
}

/** Resolve configuration from the project, including when the CLI changes directories. */
export function loadProjectEnvironment(): string {
  const root = resolve(process.env.PRODUCTION_ISSUES_DEV_ROOT || process.env.MASTRA_PROJECT_ROOT || process.cwd());
  const file = resolve(root, '.env');
  if (!skipDotenv() && existsSync(file)) loadEnvFile(file);
  process.env.MASTRA_PROJECT_ROOT = root;
  return root;
}

// A new store needs a journal even before its first project exists. Factory also
// tracks every migration per project, so a new project needs its own first pass.
async function initializeLocalProjects(factory: MastraFactory) {
  const plan = await factory.migrate({ mode: 'dry-run' });
  if (plan.outcome !== 'inspected' || plan.complete || plan.leasedBy) return;

  // Leave upgrades, failed runs and existing unjournaled projects to the operator.
  // Project migrations run in order. Only a new project has every entry pending.
  const pending = plan.entries[0]?.scopes.pending;
  if (plan.journal === 'missing' && pending) return;
  const initialPass = plan.entries.every(
    entry =>
      entry.scope === 'project' &&
      entry.kind === 'data' &&
      entry.status === 'pending' &&
      entry.scopes.pending === pending &&
      !entry.errors.length,
  );
  if (!initialPass) return;

  const result = await factory.migrate();
  if (!result.complete) throw new Error('Local Factory initialization incomplete. Run npm run migrate -- --status.');
}

export async function prepareFactory(factory: MastraFactory, local: boolean) {
  if (local && process.env.PRODUCTION_ISSUES_DEV_ROOT) await initializeLocalProjects(factory);
  if (!skipDotenv()) return factory.prepare();

  // Factory 0.35 doesn't expose the Code SDK's disableEnvFile option. During server
  // config extraction the SDK would load the working directory's .env into the CLI.
  const file = resolve('.env');
  const original = process.loadEnvFile;
  process.loadEnvFile = path => {
    if (path !== file) original(path);
  };
  try {
    return await factory.prepare();
  } finally {
    process.loadEnvFile = original;
  }
}
