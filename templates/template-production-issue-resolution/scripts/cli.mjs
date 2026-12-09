import { existsSync } from 'node:fs';
import { loadEnvFile } from 'node:process';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
process.chdir(root);
process.env.MASTRA_PROJECT_ROOT = root;
if (existsSync(new URL('../.env', import.meta.url))) loadEnvFile(new URL('../.env', import.meta.url));
const command = process.argv[2];
if (!['dev', 'build', 'start'].includes(command)) throw new Error('Expected dev, build, or start.');
const cli = import.meta.resolve('mastra');
process.argv = [
  process.execPath,
  fileURLToPath(cli),
  ...(command === 'dev' ? ['factory', 'dev'] : [command]),
  ...process.argv.slice(3),
];
await import(cli);
