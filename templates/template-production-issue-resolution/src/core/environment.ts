import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { loadEnvFile } from 'node:process';
import type { MastraFactory } from '@mastra/factory';

function skipDotenv(): boolean {
  return process.env.MASTRA_SKIP_DOTENV === '1' || process.env.MASTRA_SKIP_DOTENV === 'true';
}

/** Resolve configuration from the project, including when the CLI changes directories. */
export function loadProjectEnvironment(): string {
  const root = resolve(process.env.MASTRA_PROJECT_ROOT || process.cwd());
  const file = resolve(root, '.env');
  if (!skipDotenv() && existsSync(file)) loadEnvFile(file);
  process.env.MASTRA_PROJECT_ROOT = root;
  return root;
}

export async function prepareFactory(factory: MastraFactory) {
  if (!skipDotenv()) return factory.prepare();

  // Factory 0.33 doesn't expose the Code SDK's disableEnvFile option. During server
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
