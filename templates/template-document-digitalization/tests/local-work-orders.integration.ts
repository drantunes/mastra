import assert from 'node:assert/strict';
import { copyFile, mkdir, mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { parseEnv } from 'node:util';
import { until } from './fixtures/intake-runtime.ts';
import { extraction, startReducto } from './fixtures/reducto-server.ts';

test('the sample work order exports a ticket with just a Reducto key in the example environment', async t => {
  const root = await mkdtemp(join(tmpdir(), 'work-orders-'));
  const previous = process.env;
  t.after(async () => {
    process.env = previous;
    await rm(root, { recursive: true, force: true });
  });
  const build = join(root, '.mastra');
  await mkdir(build);
  process.env = {
    ...parseEnv(await readFile(new URL('../.env.example', import.meta.url), 'utf8')),
    REDUCTO_API_KEY: 'reducto-test-key',
    MASTRA_PROJECT_ROOT: build,
    MASTRA_DEV: 'true',
    MASTRA_TELEMETRY_DISABLED: '1',
  };
  const { mastra } = await import('../src/mastra/index.ts');
  t.after(() => mastra.shutdown());
  const incoming = join(root, 'work-orders', 'incoming');
  const exports = join(root, 'work-orders', 'exports');
  assert.deepEqual(await readdir(incoming), []);
  assert.deepEqual(await readdir(exports), []);

  const reducto = await startReducto(call =>
    call.path === '/extract' ? extraction('job-4186', { ticketNumber: 'MW-4186' }) : undefined,
  );
  t.after(() => reducto.close());
  const send = globalThis.fetch;
  t.mock.method(globalThis, 'fetch', ((input, init) => {
    const url = new URL(input instanceof Request ? input.url : input);
    assert.equal(url.origin, 'https://platform.reducto.ai');
    return send(new URL(url.pathname, reducto.baseURL), init);
  }) satisfies typeof fetch);

  const name = 'maintenance-work-order.pdf';
  await copyFile(new URL(`../samples/${name}`, import.meta.url), join(incoming, name));
  const scan = await mastra.getWorkflow('discover-documents').createRun();
  const result = await scan.start({ inputData: {} });
  assert.equal(result.status, 'success');
  assert.deepEqual(result.result, { scanned: 1, queued: 1, skipped: 0, failed: 0 });
  const revision = await until(
    async () => (await readdir(exports)).find(id => !id.startsWith('.')),
    'work order export',
  );
  const record = JSON.parse(await readFile(join(exports, revision, 'document.json'), 'utf8'));
  assert.deepEqual(record.values, { ticketNumber: 'MW-4186' });
});
