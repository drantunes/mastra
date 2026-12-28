import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { loadEnvFile } from 'node:process';
import { fileURLToPath } from 'node:url';

const root = new URL('../', import.meta.url);
const envFile = new URL('.env', root);

try {
  writeFileSync(envFile, readFileSync(new URL('.env.example', root)), { flag: 'wx', mode: 0o600 });
} catch (error) {
  if (error.code !== 'EEXIST') throw error;
}

const npm = process.env.npm_execpath;
if (!npm) throw new Error('Run setup with npm run setup.');

const install = spawnSync(process.execPath, [npm, 'ci', '--no-audit'], { cwd: root, stdio: 'inherit' });
if (install.error || install.status !== 0) throw new Error('npm ci failed.');

process.chdir(fileURLToPath(root));
loadEnvFile(envFile);
const { initializeRuntime } = await import('../src/mastra/runtime.ts');
const { documentConfiguration } = await import('../src/config/pipelines.ts');
const { database } = await initializeRuntime(documentConfiguration);
await database.close();

console.log(`Setup complete. Initialized document storage with provider "${database.provider}". Run npm run dev.`);
