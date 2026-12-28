import type { Handler } from '@mastra/core/server';
import type { DocumentRuntime } from '../../services/review-service.ts';
import { SCAN_WORKFLOW_ID } from '../../workflows/index.ts';
import { storageUnavailable } from '../http.ts';

export function createScanHandler(workflows: DocumentRuntime['workflows']): Handler {
  return async c => {
    try {
      const run = await workflows[SCAN_WORKFLOW_ID].createRun();
      await run.startAsync({ inputData: {} });
      return c.json({ runId: run.runId }, 202);
    } catch {
      return storageUnavailable();
    }
  };
}
