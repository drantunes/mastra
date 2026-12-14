import { randomBytes } from 'node:crypto';
import { appendFile, chmod, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { setTimeout } from 'node:timers/promises';
import { parseEnv } from 'node:util';

const root = new URL('../', import.meta.url);
const envFile = new URL('.env', root);
const lock = new URL('.mastra/setup.lock/', root);
await mkdir(new URL('.mastra/', root), { recursive: true });
let locked = false;
for (let attempt = 0; attempt < 100; attempt++) {
  try {
    await mkdir(lock);
    locked = true;
    break;
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    await setTimeout(50);
  }
}
if (!locked) throw new Error('Setup is already running. If it was interrupted, remove .mastra/setup.lock and retry.');
try {
  let contents;
  let exists = true;
  try {
    contents = await readFile(envFile, 'utf8');
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    exists = false;
    contents = await readFile(new URL('.env.example', root), 'utf8');
  }
  const generated = parseEnv(contents).FACTORY_CREDENTIAL_ENCRYPTION_KEY?.trim()
    ? ''
    : `\nFACTORY_CREDENTIAL_ENCRYPTION_KEY=${randomBytes(32).toString('base64')}\n`;
  if (exists) {
    await chmod(envFile, 0o600);
    if (generated) await appendFile(envFile, generated, { mode: 0o600 });
  } else {
    await writeFile(envFile, contents + generated, { mode: 0o600, flag: 'wx' });
  }
  console.log('Setup complete. Configure OPENAI_API_KEY in .env, then run npm run dev.');
} finally {
  await rm(lock, { recursive: true });
}
