import { Mastra } from '@mastra/core';
import { documentRuntime } from './runtime.ts';

export const mastra = new Mastra({
  storage: documentRuntime.storage,
  workflows: documentRuntime.workflows,
});
