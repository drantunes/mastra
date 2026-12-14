import { existsSync } from 'node:fs';
import { loadEnvFile } from 'node:process';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
process.chdir(root);
process.env.MASTRA_PROJECT_ROOT = root;
const [command, ...args] = process.argv.slice(2);
const envFlag = args.some(arg => arg === '--env' || arg === '-e' || arg.startsWith('--env='));
if (!envFlag && existsSync(new URL('../.env', import.meta.url))) loadEnvFile(new URL('../.env', import.meta.url));
if (!['dev', 'build', 'start'].includes(command)) throw new Error('Expected dev, build, or start.');
const cli = import.meta.resolve('mastra');
process.argv = [process.execPath, fileURLToPath(cli), ...(command === 'dev' ? ['factory', 'dev'] : [command]), ...args];
await import(cli);
