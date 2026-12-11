import assert from 'node:assert/strict';
import { createClient } from '@libsql/client';
import { createStep, createWorkflow } from '@mastra/core/workflows';
import { PostgresStore } from '@mastra/pg';
import { access, writeFile } from 'node:fs/promises';
import { registerHooks } from 'node:module';
import { setTimeout } from 'node:timers/promises';
import { z } from 'zod';
import { providerCalls } from './pipeline-profiles.ts';

const root = new URL('../../', import.meta.url);
const hooks = registerHooks({
  resolve(specifier, context, nextResolve) {
    if (
      specifier === '../../config/pipelines.ts' &&
      context.parentURL === new URL('src/mastra/runtime.ts', root).href
    ) {
      return nextResolve(new URL('./pipeline-profiles.ts', import.meta.url).href, context);
    }
    return nextResolve(specifier, context);
  },
});

const action = process.argv[2];
async function main() {
  try {
    const { mastra } = await import('../../src/mastra/index.ts');
    const { documentRuntime: runtime } = await import('../../src/mastra/runtime.ts');
    hooks.deregister();

    try {
      if (action === 'reject') return { error: null, providerCalls };

      if (action === 'open') {
        const pipelines = [...runtime.pipelines.values()].map(pipeline => ({
          id: pipeline.id,
          enabled: pipeline.enabled,
          sourceId: pipeline.source.id,
          version: pipeline.documentType.version,
          providerId: pipeline.provider.id,
          destinationId: pipeline.destination.id,
          acceptsMaintenance: pipeline.documentType.schema.safeParse({
            ticket: 'TX-203',
            equipment: { serialNumber: 'DL-57' },
          }).success,
          acceptsMeter: pipeline.documentType.schema.safeParse({
            readings: [{ meter: 'Water South', measurement: 52.5 }],
          }).success,
          extractionFields: Object.keys(pipeline.extractionSchema.properties ?? {}),
        }));
        return { pipelines, provider: runtime.provider, providerCalls };
      }

      const reference = z.object({ revisionId: z.string() });
      const review = createStep({
        id: 'review',
        inputSchema: reference,
        outputSchema: reference,
        suspendSchema: reference,
        resumeSchema: z.object({ confirmed: z.literal(true) }),
        execute: async ({ inputData, resumeData, suspend }) => {
          if (!resumeData) return suspend(inputData);
          return inputData;
        },
      });
      const workflow = createWorkflow({
        id: 'document-review-test',
        inputSchema: reference,
        outputSchema: reference,
      })
        .then(review)
        .commit();
      mastra.addWorkflow(workflow);

      const { registry } = runtime;
      const identity = {
        pipelineId: 'maintenance',
        sourceId: 'service-desk',
        fileId: '2026/maintenance/repair-203.pdf',
        sourceRevision: 'file-v1',
        schemaVersion: '2026-10',
      };
      const destination = 'maintenance-archive';

      if (action === 'claim') {
        const worker = process.argv[3];
        assert.ok(worker === 'left' || worker === 'right');
        await waitForClaimWorkers(worker);
        const result = await registry.claimRevision({
          ...identity,
          runId: `maintenance-run-${worker}`,
          ownerToken: `maintenance-owner-${worker}`,
          leaseExpiresAt: '2026-12-12T12:00:00.000Z',
        });
        const receipt = await registry.reserveReceipt(result.claim.id, destination);
        let status: string | undefined;
        if (result.acquired) {
          const run = await workflow.createRun({ runId: result.claim.runId });
          status = (await run.start({ inputData: { revisionId: result.claim.id } })).status;
          await registry.confirmReceipt(result.claim.id, destination, 'maintenance/repair-203.json');
        }
        return { ...result, receiptAcquired: receipt.acquired, status };
      }

      const claim = await registry.findRevision(identity);
      assert.ok(claim);
      const receipt = await registry.findReceipt(claim.id, destination);
      const staleConfirmation = await registry.confirmReceipt(claim.id, destination, 'elsewhere/repair-203.json');
      const savedRun = await workflow.getWorkflowRunById(claim.runId);
      const run = await workflow.createRun({ runId: claim.runId });
      const resumed = await run.resume({ resumeData: { confirmed: true } });
      const query = 'SELECT version FROM document_registry_migrations ORDER BY version';
      const storage = mastra.getStorage();
      const versions =
        storage instanceof PostgresStore ? await storage.db.any(query) : await libsqlMigrationVersions(query);

      return { claim, receipt, staleConfirmation, savedRun, resumed, versions, provider: runtime.provider };
    } finally {
      await mastra.shutdown();
    }
  } catch (error) {
    if (action !== 'reject') throw error;
    return { error: (error as Error).message, providerCalls };
  }
}

async function waitForClaimWorkers(worker: 'left' | 'right'): Promise<void> {
  const other = worker === 'left' ? 'right' : 'left';
  await writeFile(`claim-${worker}.ready`, '');
  for (let attempt = 0; attempt < 200; attempt++) {
    try {
      await access(`claim-${other}.ready`);
      return;
    } catch (error) {
      if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error;
      await setTimeout(20);
    }
  }
  throw new Error('The other revision claimant did not finish startup.');
}

async function libsqlMigrationVersions(query: string) {
  const url = process.env.MASTRA_STORAGE_URL;
  assert.ok(url);
  const client = createClient({ url });
  try {
    return (await client.execute(query)).rows;
  } finally {
    client.close();
  }
}

console.log(JSON.stringify(await main()));
