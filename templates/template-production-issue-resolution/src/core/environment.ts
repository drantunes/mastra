import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { loadEnvFile } from 'node:process';

/** Resolve configuration from the project, including when the CLI changes directories. */
export function loadProjectEnvironment(): string {
  const root = resolve(process.env.MASTRA_PROJECT_ROOT || process.cwd());
  const file = resolve(root, '.env');
  if (existsSync(file)) loadEnvFile(file);
  process.env.MASTRA_PROJECT_ROOT = root;
  return root;
}
