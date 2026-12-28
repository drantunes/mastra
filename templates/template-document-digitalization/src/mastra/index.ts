import { Mastra } from '@mastra/core';
import { documentConfiguration } from '../config/pipelines.ts';
import { createDocumentServer } from './server.ts';
import { initializeRuntime } from './runtime.ts';

async function startMastra() {
  const { database, pipelines, registry, workflows } = await initializeRuntime(documentConfiguration);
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
