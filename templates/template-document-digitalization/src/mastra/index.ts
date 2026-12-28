import { Mastra } from '@mastra/core';
import { documentConfiguration, usesLocalWorkOrders } from '../config/pipelines.ts';
import { createDocumentServer } from './server.ts';
import { initializeRuntime } from './runtime.ts';

async function startMastra() {
  const cron = usesLocalWorkOrders() && !process.env.DOCUMENT_SCAN_CRON?.trim() ? '* * * * *' : undefined;
  const { database, pipelines, registry, workflows } = await initializeRuntime(documentConfiguration, { cron });
  try {
    const { storage } = database;
    return new Mastra({
      storage,
      workflows,
      server: createDocumentServer({ storage, pipelines, registry, workflows }),
    });
  } catch (error) {
    await database.close().catch(() => {});
    throw error;
  }
}

export const mastra = await startMastra();
