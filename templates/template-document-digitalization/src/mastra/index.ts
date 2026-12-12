import { Mastra } from '@mastra/core';
import { createDocumentServer } from './server.ts';
import { documentRuntime } from './runtime.ts';

export const mastra = new Mastra({
  storage: documentRuntime.storage,
  workflows: documentRuntime.workflows,
  server: createDocumentServer(documentRuntime),
});
