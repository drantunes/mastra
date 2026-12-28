import { Mastra } from '@mastra/core';
import { documentConfiguration, usesLocalWorkOrders } from '../config/pipelines.ts';
import { createDocumentServer } from './server.ts';
import { initializeRuntime } from './runtime.ts';

const cron = usesLocalWorkOrders() && !process.env.DOCUMENT_SCAN_CRON?.trim() ? '* * * * *' : undefined;
const { database, pipelines, registry, workflows } = await initializeRuntime(documentConfiguration, { cron });

try {
  const { storage } = database;
  const config = {
    storage,
    workflows,
    server: createDocumentServer({ storage, pipelines, registry, workflows }),
  };
  // Use var so the CLI can recognize the exported instance while construction stays inside the try block.
  var mastra = new Mastra(config);
} catch (error) {
  await database.close().catch(() => {});
  throw error;
}

export { mastra };
