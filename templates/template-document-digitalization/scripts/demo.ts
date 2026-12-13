import { constants } from 'node:fs';
import { copyFile, mkdir, mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { Mastra } from '@mastra/core';
import type { ResolvedPipeline } from '../src/core/contracts.ts';
import { createDemoConfiguration, evaluateDemoRecord } from '../src/config/demo.ts';
import { registerPipelines } from '../src/config/registry.ts';
import { LocalJsonDestination } from '../src/mastra/destinations/local-json.ts';
import { LocalFolderSource } from '../src/mastra/sources/local-folder.ts';
import { openDatabase } from '../src/mastra/storage/database.ts';
import { migrateRegistry } from '../src/mastra/storage/migrations.ts';
import { SqlDocumentRegistry, type RevisionIdentity } from '../src/mastra/storage/registry.ts';
import { createDocumentWorkflows, DOCUMENT_WORKFLOW_ID, SCAN_WORKFLOW_ID } from '../src/mastra/workflows/index.ts';
import { createDemoProvider } from '../tests/fixtures/demo/provider.ts';
import { reportDemoQuality } from './demo-quality.ts';

const agreementFiles = ['harbor-maintenance-agreement.pdf', 'orchard-service-agreement.pdf', 'summit-scan.png'];
const orderFiles = ['northstar-purchase-order.pdf'];
const duplicateFile = 'harbor-maintenance-agreement-copy.pdf';

async function copyExample(name: string, folder: string) {
  await copyFile(
    new URL(`../tests/fixtures/demo/${name}`, import.meta.url),
    join(folder, name),
    constants.COPYFILE_EXCL,
  );
}

export async function runDemo(workspace: string, env: NodeJS.ProcessEnv, fixture = createDemoProvider()) {
  const agreementFolder = join(workspace, 'agreements');
  const orderFolder = join(workspace, 'orders');
  await Promise.all([mkdir(agreementFolder), mkdir(orderFolder)]);
  await Promise.all([
    ...agreementFiles.map(name => copyExample(name, agreementFolder)),
    ...orderFiles.map(name => copyExample(name, orderFolder)),
  ]);

  const { provider, submitted } = fixture;
  const archive = join(workspace, 'exports');
  const configuration = createDemoConfiguration({
    agreements: {
      source: new LocalFolderSource('agreement-folder', agreementFolder),
      provider,
      destination: new LocalJsonDestination('demo-archive', archive),
    },
    orders: {
      source: new LocalFolderSource('order-folder', orderFolder),
      provider,
      destination: new LocalJsonDestination('order-archive', archive),
    },
  });
  const pipelines = registerPipelines(configuration);
  const database = openDatabase(env);
  let close = database.close;
  try {
    await migrateRegistry(database.registry);
    await database.storage.init();
    const registry = new SqlDocumentRegistry(database.registry);
    const workflows = createDocumentWorkflows({ pipelines, registry, storage: database.storage, cron: '*/5 * * * *' });
    const mastra = new Mastra({ workflows, storage: database.storage, logger: false });
    close = () =>
      mastra.shutdown().catch(async error => {
        await database.close();
        throw error;
      });
    const discover = mastra.getWorkflow(SCAN_WORKFLOW_ID);
    const extract = mastra.getWorkflow(DOCUMENT_WORKFLOW_ID);

    async function scan() {
      const run = await discover.createRun();
      const result = await run.start({ inputData: {} });
      if (result.status !== 'success' || result.result.failed) throw new Error('The demo discovery run failed.');
      return result.result;
    }

    async function readRevision(identity: RevisionIdentity) {
      const deadline = performance.now() + 15_000;
      do {
        const revision = await registry.findRevision(identity);
        if (revision) {
          const run = await extract.getWorkflowRunById(revision.runId);
          if (
            (run?.status === 'success' && ['completed', 'duplicate', 'failed', 'held'].includes(revision.status)) ||
            (run?.status === 'suspended' && revision.status === 'review')
          ) {
            return revision;
          }
          if (run && ['failed', 'canceled', 'tripwire'].includes(run.status)) {
            throw new Error(`Extraction failed for ${identity.fileId}.`);
          }
        }
        await setTimeout(25);
      } while (performance.now() < deadline);
      throw new Error(`Timed out waiting for ${identity.fileId}.`);
    }

    const sources = await Promise.all(
      [...pipelines.values()].map(async pipeline => ({
        pipeline,
        files: (await pipeline.source.listPage()).revisions,
      })),
    );
    const firstScan = await scan();
    const originals = await Promise.all(
      sources.flatMap(({ pipeline, files }) =>
        files.map(async file => {
          const revision = await readRevision(revisionIdentity(pipeline, file));
          const attempt = await registry.getAttempt(revision.id);
          if (
            (revision.status !== 'completed' && revision.status !== 'review') ||
            attempt?.status !== 'completed' ||
            !attempt.values ||
            !attempt.evidence
          ) {
            throw new Error(`No completed extraction was stored for ${file.fileId}.`);
          }
          return {
            revision,
            attempt,
            receipt: await registry.findReceipt(revision.id, pipeline.destination.id),
            ...evaluateDemoRecord(pipeline, { values: attempt.values, evidence: attempt.evidence }),
          };
        }),
      ),
    );

    // Stage the copy after the original has settled to make the canonical link repeatable.
    await copyExample(duplicateFile, agreementFolder);
    const agreementPipeline = pipelines.get('agreements')!;
    const copy = (await agreementPipeline.source.listPage()).revisions.find(file => file.fileId === duplicateFile);
    if (!copy) throw new Error('The staged copy is missing from the agreement folder.');
    const secondScan = await scan();
    const duplicate = await readRevision(revisionIdentity(agreementPipeline, copy));
    const duplicateAttempt = await registry.getAttempt(duplicate.id);
    const canonical = originals.find(record => record.revision.fileId === agreementFiles[0])?.revision;
    if (duplicate.status !== 'duplicate' || duplicate.canonicalRevisionId !== canonical?.id || duplicateAttempt) {
      throw new Error('The duplicate did not link to the original without an extraction attempt.');
    }

    return {
      storage: database.provider,
      pipelines,
      scans: [firstScan, secondScan],
      originals,
      duplicate,
      duplicateAttempt,
      submitted,
      quality: reportDemoQuality(originals),
    };
  } finally {
    await close();
  }
}

function revisionIdentity(pipeline: ResolvedPipeline, file: Pick<RevisionIdentity, 'fileId' | 'sourceRevision'>) {
  return {
    ...file,
    pipelineId: pipeline.id,
    sourceId: pipeline.source.id,
    schemaVersion: pipeline.documentType.version,
  };
}

if (import.meta.main) {
  process.env.MASTRA_TELEMETRY_DISABLED = '1';
  const workspace = await mkdtemp(join(tmpdir(), 'document-digitalization-demo-'));
  console.log(`Demo workspace: ${workspace}`);
  const result = await runDemo(workspace, {
    DATABASE_PROVIDER: 'local',
    MASTRA_STORAGE_URL: pathToFileURL(join(workspace, 'documents.db')).href,
  });
  console.log(
    JSON.stringify(
      {
        storage: result.storage,
        extractions: result.submitted.length,
        documents: result.originals.map(({ revision, disposition, issues }) => ({
          file: revision.fileId,
          revisionId: revision.id,
          disposition,
          ...(issues.length ? { issues } : {}),
        })),
        duplicate: {
          file: result.duplicate.fileId,
          canonicalRevisionId: result.duplicate.canonicalRevisionId,
        },
        quality: result.quality,
      },
      null,
      2,
    ),
  );
}
