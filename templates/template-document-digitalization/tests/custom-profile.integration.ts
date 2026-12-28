import assert from 'node:assert/strict';
import { copyFile, mkdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { z } from 'zod';
import { testDatabaseDrivers } from './fixtures/database.ts';
import { identity, localSource, openIntake, until } from './fixtures/intake-runtime.ts';
import { extraction, startReducto } from './fixtures/reducto-server.ts';

process.env.MASTRA_TELEMETRY_DISABLED = '1';

test('runs_custom_profile_without_demo', async t => {
  await testDatabaseDrivers(t, async (directory, env, driver) => {
    const root = join(directory, 'maintenance');
    const name = 'maintenance-work-order.pdf';
    await mkdir(root);
    await copyFile(new URL(`../samples/${name}`, import.meta.url), join(root, name));
    const source = localSource(root, 'maintenance-inbox');
    const [file] = (await source.listPage()).revisions;
    const profileId = 'maintenance-inspections';
    const schemaVersion = '2026-12';
    const schema = z.strictObject({ ticket: z.string(), equipmentSerial: z.string() });

    const server = await startReducto(call =>
      call.path === '/extract'
        ? {
            ...extraction('maintenance-4186', {
              ticket: {
                value: 'MW-4186',
                citations: [
                  {
                    bbox: { page: 1, left: 0.08, top: 0.1, width: 0.15, height: 0.02 },
                    content: 'Ticket: MW-4186',
                  },
                ],
              },
              equipmentSerial: 'BLOWER-81',
            }),
            usage: { num_pages: 1, credits: 0 },
          }
        : undefined,
    );
    try {
      const app = await openIntake({
        root,
        env,
        source,
        baseURL: server.baseURL,
        schema,
        profileId,
        schemaVersion,
        maxBytes: 10_000_000,
      });
      try {
        assert.equal(app.database.provider, driver);
        assert.deepEqual([...app.pipelines.keys()], [profileId]);
        assert.deepEqual(await app.scan(), { scanned: 1, queued: 1, skipped: 0, failed: 0 });
        const revision = await until(async () => {
          const row = await app.registry.findRevision(
            identity(file, {
              pipelineId: profileId,
              sourceId: source.id,
              schemaVersion,
            }),
          );
          if (row?.status !== 'completed') return;
          const run = await app.worker.getWorkflowRunById(row.runId);
          if (run?.status === 'success') return row;
        }, 'the standalone work order to finish');

        assert.equal(revision.status, 'completed');
        const delivery = JSON.parse(await readFile(join(directory, 'exports', revision.id, 'document.json'), 'utf8'));
        assert.deepEqual(delivery.values, { ticket: 'MW-4186', equipmentSerial: 'BLOWER-81' });
        assert.deepEqual(await app.registry.getAttempt(revision.id), {
          providerId: 'reducto',
          providerJobId: 'maintenance-4186',
          status: 'completed',
          values: { ticket: 'MW-4186', equipmentSerial: 'BLOWER-81' },
          evidence: {
            '/ticket': [
              {
                page: 1,
                bounds: { x: 0.08, y: 0.1, width: 0.15, height: 0.02 },
                text: 'Ticket: MW-4186',
                confidence: { score: null },
              },
            ],
          },
          usage: { pages: 1, credits: 0 },
        });
        assert.deepEqual(
          server.calls.map(call => call.path),
          ['/upload', '/extract'],
        );
        assert.ok(server.calls[0]!.body.includes(await readFile(join(root, name))));
        assert.deepEqual(server.calls[1]!.extract?.instructions.schema, z.toJSONSchema(schema, { io: 'input' }));
      } finally {
        await app.close();
      }
    } finally {
      await server.close();
    }
  });
});
