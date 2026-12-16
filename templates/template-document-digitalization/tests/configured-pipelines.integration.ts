import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileStorage } from './fixtures/database.ts';
import { driveFile, folderId, sheetId, spreadsheetId, startGoogle } from './fixtures/google-server.ts';
import { pdf, until } from './fixtures/intake-runtime.ts';
import { extraction, startReducto } from './fixtures/reducto-server.ts';

test('configured folders and Google pipelines scan and deliver without editing the template', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'document-config-'));
  const source = join(directory, 'incoming');
  const destination = join(directory, 'exports');
  const google = await startGoogle();
  const reducto = await startReducto((request, calls) => {
    if (request.path === '/extract') {
      const schema = request.extract!.instructions.schema as { properties: Record<string, unknown> };
      const isOrder = Object.hasOwn(schema.properties, 'orderId');
      return extraction(`job-${calls.length}`, isOrder ? { orderId: 'PO-71', items: 4 } : { title: 'City register' });
    }
  });
  const previous = process.env;
  t.after(async () => {
    process.env = previous;
    await Promise.all([reducto.close(), google.close()]);
    await rm(directory, { recursive: true, force: true });
  });
  await mkdir(source);
  await writeFile(join(source, 'register.pdf'), pdf('City register'));
  google.replies.pages = [[driveFile('order', pdf('PO-71'))]];
  process.env = {
    ...fileStorage(directory),
    ...google.localEnv,
    MASTRA_TELEMETRY_DISABLED: '1',
    DOCUMENT_SCAN_CRON: '0 0 1 1 *',
    REDUCTO_API_KEY: 'reducto-test-key',
    DOCUMENT_PIPELINES: JSON.stringify([
      { id: 'archive', source, destination, fields: ['title'] },
      {
        id: 'orders',
        version: 'v2',
        source: { folderId },
        destination: { spreadsheetId, sheetId, lastRow: 12 },
        fields: [
          { name: 'orderId', header: 'order_id', pattern: '^PO-[0-9]+$' },
          { name: 'items', type: 'number' },
        ],
      },
    ]),
  };
  // Route only the external provider requests to the HTTP fixtures.
  const send = globalThis.fetch;
  t.mock.method(globalThis, 'fetch', ((input, init) => {
    const url = new URL(input instanceof Request ? input.url : input);
    if (url.origin === 'https://platform.reducto.ai') return send(new URL(url.pathname, reducto.baseURL), init);
    if (url.hostname === '127.0.0.1') return send(input, init);
    return google.transport(input, init);
  }) satisfies typeof fetch);

  const { mastra } = await import('../src/mastra/index.ts');
  try {
    const { documentRuntime: runtime } = await import('../src/mastra/runtime.ts');
    const scan = await runtime.workflows['discover-documents'].createRun();
    const result = await scan.start({ inputData: {} });
    assert.equal(result.status, 'success');
    assert.deepEqual(result.result, { scanned: 2, queued: 2, skipped: 0, failed: 0 });
    for (const profile of runtime.pipelines.values()) {
      const [file] = (await profile.source.listPage()).revisions;
      const row = await until(async () => {
        const revision = await runtime.registry.findRevision({
          ...file,
          pipelineId: profile.id,
          sourceId: profile.source.id,
          schemaVersion: profile.documentType.version,
        });
        return revision?.status === 'completed' ? revision : undefined;
      }, `${profile.id} delivery`);
      if (profile.id === 'archive') {
        const record = JSON.parse(await readFile(join(destination, row.id, 'document.json'), 'utf8'));
        assert.deepEqual(record.values, { title: 'City register' });
      } else {
        assert.deepEqual(google.row(2)?.[1]?.effectiveValue, { stringValue: 'v2' });
        assert.deepEqual(google.row(2)?.[3]?.effectiveValue, { stringValue: 'PO-71' });
        assert.deepEqual(google.row(2)?.[4]?.effectiveValue, { numberValue: 4 });
        for (const orderId of [null, '', 'wrong']) {
          assert.equal(profile.documentType.schema.safeParse({ orderId, items: 4 }).success, false);
        }
      }
    }
  } finally {
    await mastra.shutdown();
  }
});
