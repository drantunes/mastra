import type { ResolvedPipeline } from '../../core/contracts.ts';
import type { DatabaseResources } from '../storage/database.ts';
import type { DocumentRegistry } from '../storage/registry.ts';
import { createDiscoverDocumentsWorkflow, SCAN_WORKFLOW_ID } from './discover-documents.ts';
import { createExtractDocumentWorkflow, DOCUMENT_WORKFLOW_ID } from './extract-document.ts';

export { DOCUMENT_WORKFLOW_ID, SCAN_WORKFLOW_ID };

const dispatchLeaseMs = 60_000;

export function createDocumentWorkflows({
  pipelines,
  registry,
  storage,
  cron = process.env.DOCUMENT_SCAN_CRON?.trim() || '*/5 * * * *',
  now = Date.now,
}: {
  pipelines: ReadonlyMap<string, ResolvedPipeline>;
  registry: DocumentRegistry;
  storage: DatabaseResources['storage'];
  cron?: string;
  now?: () => number;
}) {
  const times = () => {
    const instant = now();
    return [new Date(instant).toISOString(), new Date(instant + dispatchLeaseMs).toISOString()] as const;
  };

  const extractDocument = createExtractDocumentWorkflow({ pipelines, registry, storage, times });
  const discoverDocuments = createDiscoverDocumentsWorkflow({
    pipelines,
    registry,
    storage,
    extractDocument,
    cron,
    times,
  });
  return { [SCAN_WORKFLOW_ID]: discoverDocuments, [DOCUMENT_WORKFLOW_ID]: extractDocument };
}
