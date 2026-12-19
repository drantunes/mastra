import { Mastra } from '@mastra/core';
import { createDocumentServer } from './server.ts';
import { documentRuntime } from './runtime.ts';

async function startMastra() {
  try {
    return new Mastra({
      storage: documentRuntime.storage,
      workflows: documentRuntime.workflows,
      server: createDocumentServer(documentRuntime),
    });
  } catch (error) {
    await documentRuntime.close().catch(() => {});
    throw error;
  }
}

export const mastra = await startMastra();
