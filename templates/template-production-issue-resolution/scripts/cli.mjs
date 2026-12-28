import { fileURLToPath } from 'node:url';
import { loadProjectEnvironment } from '../src/core/environment.ts';

const root = fileURLToPath(new URL('../', import.meta.url));
process.chdir(root);
process.env.MASTRA_PROJECT_ROOT = root;
const [command, ...args] = process.argv.slice(2);
if (!['dev', 'build', 'start'].includes(command)) throw new Error('Expected dev, build, or start.');
// The dev server resets MASTRA_PROJECT_ROOT to its disposable build directory.
// Keep config extraction and the running server on the same persistent store.
if (command === 'dev') process.env.PRODUCTION_ISSUES_DEV_ROOT = root;
// Let Mastra load dev files so their keys aren't treated as inherited across reloads.
const envFlag = args.some(arg => arg === '--env' || arg.startsWith('--env=') || arg.startsWith('-e'));
if (command === 'build' && !envFlag) loadProjectEnvironment();
const cli = import.meta.resolve('mastra');
process.argv = [process.execPath, fileURLToPath(cli), ...(command === 'dev' ? ['factory', 'dev'] : [command]), ...args];
await import(cli);
