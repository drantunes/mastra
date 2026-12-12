# Local document intake

1. Create an input directory with an absolute path on the host running Mastra. Give write access only to trusted document producers and protect the parent directories.
2. Set `REDUCTO_API_KEY` in `.env` or the server's secret store. Reducto receives document bytes when the pipeline extracts a document. Use a test document cleared for transfer for your first run. [Reducto API setup](https://docs.reducto.ai/quickstart)
3. In `src/config/pipelines.ts`, register a source, schema version, provider, and pipeline. Replace the folder path and adapt the schema and limits.

```ts
import { z } from 'zod';
import { ReductoProvider } from '../mastra/providers/reducto.ts';
import { LocalFolderSource } from '../mastra/sources/local-folder.ts';
import type { DocumentConfiguration } from '../core/contracts.ts';

const source = new LocalFolderSource('maintenance-input', '/absolute/path/to/input');
const provider = ReductoProvider.fromEnvironment();

export const documentConfiguration: DocumentConfiguration = {
  sources: [source],
  providers: [provider],
  documentTypes: [{ id: 'work-order', version: 'v1', schema: z.object({ ticketNumber: z.string() }) }],
  validators: [],
  destinations: [
    {
      id: 'maintenance-archive',
      async find() {
        return undefined;
      },
      async deliver() {
        throw new Error('Configure a destination before enabling delivery.');
      },
    },
  ],
  pipelines: [
    {
      id: 'maintenance',
      enabled: true,
      source: source.id,
      documentType: { id: 'work-order', version: 'v1' },
      provider: provider.id,
      validators: [],
      destination: 'maintenance-archive',
      limits: { maxBytes: 10_000_000, maxConcurrentRuns: 2 },
    },
  ],
};
```

The destination entry satisfies the pipeline contract. The extraction workflow ends after recording its evidence. Increment the document type version when changing the extraction schema for an existing pipeline.

The local source identifies PDF, PNG, JPEG, GIF, and TIFF by file signature. Put documents directly in the input directory, keep outputs elsewhere, and use an atomic rename to publish fully written files. Changes detected between listing and reading cause the current revision to fail. A later scan can discover the new revision.

## Start and inspect a scan

Run `npm run dev` and start `discover-documents` with `{}` in local Mastra Studio. The same workflow runs from the native scheduler every five minutes by default. Set `DOCUMENT_SCAN_CRON` to change it. The scheduler must stay awake to fire. When it starts again, discovery scans every page of the configured folders.

`scanned` counts listed revisions. `queued` includes document runs admitted for dispatch and recovered dispatches. `skipped` counts previously claimed revisions and files deferred because the pipeline is at capacity. `failed` counts discovery and reconciliation failures. The separate `extract-document` run shows each document's outcome and any safe error code.

After successful extraction, the application registry holds extracted values, citation excerpts and positions, and the provider job and usage metadata. Database access is restricted to trusted operators. The workflow records contain opaque IDs and status information. Protect direct HTTP access to workflow start and inspection endpoints with your deployment's operator authentication before exposing the server, and keep SDK HTTP debugging disabled.

## Recover and clean up intake records

When a paid request has an uncertain outcome, the application holds the attempt. Discovery checks for a completed result by job reference when one was received. If the provider never returned a reference, reconcile the attempt in your Reducto account or with Reducto support before considering a new submission. Restarting discovery will leave this attempt on hold.

For cleanup, stop intake and remove the source files first so a later scan cannot rediscover them. Inspect the affected revision and its linked copies, then follow your database retention procedure for its extraction attempt, workflow state, and dependent records. Keep any copies required by your retention policy in a protected location. Reducto job results and uploaded files have separate deletion procedures. Confirm the retention policy for your account before processing private documents. [Reducto job and upload deletion](https://docs.reducto.ai/workflows/deletion)
