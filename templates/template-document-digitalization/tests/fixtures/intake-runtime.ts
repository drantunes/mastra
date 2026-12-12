import { Mastra } from '@mastra/core';
import { setTimeout } from 'node:timers/promises';
import { z } from 'zod';
import type { DocumentSource, DocumentType, FileRevision } from '../../src/core/contracts.ts';
import { registerPipelines } from '../../src/config/registry.ts';
import { ReductoProvider } from '../../src/mastra/providers/reducto.ts';
import { LocalFolderSource } from '../../src/mastra/sources/local-folder.ts';
import { openDatabase } from '../../src/mastra/storage/database.ts';
import { migrateRegistry } from '../../src/mastra/storage/migrations.ts';
import { SqlDocumentRegistry, type RevisionIdentity } from '../../src/mastra/storage/registry.ts';
import { createDocumentWorkflows, DOCUMENT_WORKFLOW_ID, SCAN_WORKFLOW_ID } from '../../src/mastra/workflows/index.ts';

export const pipelineId = 'work-orders';
export const sourceId = 'local-input';
export const version = 'v1';

export function pdf(marker: string) {
  return Buffer.from(`%PDF-1.7\n${marker}\n%%EOF\n`);
}

export function identity(revision: FileRevision, profile: Partial<Omit<RevisionIdentity, keyof FileRevision>> = {}) {
  return { ...revision, pipelineId, sourceId, schemaVersion: version, ...profile };
}

export function localSource(root: string, id = sourceId) {
  return new LocalFolderSource(id, root, { pageSize: 2 });
}

export async function openIntake({
  env,
  root,
  baseURL,
  now,
  cron,
  source = localSource(root),
  schema = z.object({ ticket: z.string() }),
  schemaVersion = version,
  profileId = pipelineId,
  limit = 2,
  otherSource,
  providerTimeout = 15_000,
}: {
  env: NodeJS.ProcessEnv;
  root: string;
  baseURL: string;
  now?: () => number;
  cron?: string;
  source?: DocumentSource;
  schema?: DocumentType['schema'];
  schemaVersion?: string;
  profileId?: string;
  limit?: number;
  otherSource?: DocumentSource;
  providerTimeout?: number;
}) {
  const provider = new ReductoProvider('reducto', { apiKey: 'reducto-test-key', baseURL, timeout: providerTimeout });
  const profile = {
    id: profileId,
    enabled: true,
    source: source.id,
    documentType: { id: 'work-order', version: schemaVersion },
    provider: provider.id,
    validators: [],
    destination: 'future-archive',
    limits: { maxBytes: 1_000, maxConcurrentRuns: limit },
  };
  const pipelines = registerPipelines({
    sources: [source, ...(otherSource ? [otherSource] : [])],
    providers: [provider],
    validators: [],
    destinations: [
      {
        id: 'future-archive',
        async find() {
          return undefined;
        },
        async deliver() {
          assertNoDelivery();
        },
      },
    ],
    documentTypes: [{ id: 'work-order', version: schemaVersion, schema }],
    pipelines: [...(otherSource ? [{ ...profile, id: 'unavailable-pipeline', source: otherSource.id }] : []), profile],
  });
  const database = openDatabase(env);
  await migrateRegistry(database.registry);
  await database.storage.init();
  const registry = new SqlDocumentRegistry(database.registry);
  const workflows = createDocumentWorkflows({ pipelines, registry, storage: database.storage, cron, now });
  const mastra = new Mastra({
    workflows,
    storage: database.storage,
    logger: false,
    recovery: { workflowGraceMs: 0 },
    scheduler: { tickIntervalMs: 50 },
  });
  const worker = workflows[DOCUMENT_WORKFLOW_ID];

  return {
    pipelines,
    registry,
    worker,
    mastra,
    database,
    async scan() {
      const scan = await workflows[SCAN_WORKFLOW_ID].createRun();
      const result = await scan.start({ inputData: {} });
      if (result.status !== 'success') throw new Error(`The test scan ended with status ${result.status}.`);
      return result.result;
    },
    async close() {
      await mastra.shutdown();
    },
  };
}

export async function until<T>(read: () => Promise<T | undefined> | T | undefined, description: string) {
  for (let count = 0; count < 320; count++) {
    const entry = await read();
    if (entry !== undefined) return entry;
    await setTimeout(25);
  }
  throw new Error(`Timed out waiting for ${description}.`);
}

function assertNoDelivery(): never {
  throw new Error('Intake tests do not export documents.');
}
