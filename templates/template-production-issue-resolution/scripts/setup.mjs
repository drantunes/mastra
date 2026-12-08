import { readFile, writeFile } from 'node:fs/promises';

const root = new URL('../', import.meta.url);
const example = await readFile(new URL('.env.example', root));

try {
  await writeFile(new URL('.env', root), example, { flag: 'wx', mode: 0o600 });
  console.log('Created .env. Fill in the credentials for your environment.');
} catch (error) {
  if (error.code !== 'EEXIST') throw error;
  console.log('Using the existing .env file.');
}
