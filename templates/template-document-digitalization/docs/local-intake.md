# Local document intake

1. Create an input directory with an absolute path on the host running Mastra. Give write access only to trusted document producers and protect the parent directories.
2. Set `REDUCTO_API_KEY` in `.env` or the server's secret store. Reducto receives document bytes when the pipeline extracts a document. Use a test document cleared for transfer for your first run. [Reducto API setup](https://docs.reducto.ai/quickstart)
3. In `src/config/pipelines.ts`, register a source, schema version, provider, destination, and pipeline. Replace the folder path and adapt the schema and limits.

```ts
import { z } from 'zod';
import { ReductoProvider } from '../mastra/providers/reducto.ts';
import { LocalJsonDestination } from '../mastra/destinations/local-json.ts';
import { LocalFolderSource } from '../mastra/sources/local-folder.ts';
import type { DocumentConfiguration } from '../core/contracts.ts';

const source = new LocalFolderSource('maintenance-input', '/absolute/path/to/input');
const provider = ReductoProvider.fromEnvironment();

export const documentConfiguration: DocumentConfiguration = {
  sources: [source],
  providers: [provider],
  documentTypes: [{ id: 'work-order', version: 'v1', schema: z.object({ ticketNumber: z.string() }) }],
  validators: [],
  destinations: [new LocalJsonDestination('maintenance-archive', '/absolute/path/to/private-export')],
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

Choose an output directory on a local filesystem and restrict write access to the server account and the operators who reconcile exports. Protect its parent directories. Increment the document type version when changing the extraction schema for an existing pipeline.

The local source identifies PDF, PNG, JPEG, GIF, and TIFF by file signature. Put documents directly in the input directory, keep outputs elsewhere, and use an atomic rename to publish fully written files. Changes detected between listing and reading cause the current revision to fail. A later scan can discover the new revision.

## Configure operator access

Generate a separate secret for each project operator, for example with `openssl rand -hex 32`. Set `DOCUMENT_OPERATOR_TOKENS` in the server's `.env` or local secret store to a JSON object mapping operator IDs to those tokens. Set only one identity per token. Leave the mapping empty to deny document API access. The local server binds to loopback by default. Set `DOCUMENT_AUTH_MODE=local` for a loopback launch of the built server.

For hosted use, configure `trustedOperator` in `src/config/operators.ts`. Verify the provider-issued bearer credential and project membership on the server before returning a stable operator ID. Managed deployments require this resolver for document API access. Keep bearer tokens out of URLs, source control, and request logs. Keep provider HTTP debugging and request body capture disabled.

## Start and inspect a scan

Run `npm run dev`. Set `OPERATOR_TOKEN` in your shell from your secret store and send it in the Authorization header.

```sh
curl -fsS -X POST http://127.0.0.1:4111/document-scans \
  -H "Authorization: Bearer $OPERATOR_TOKEN"
```

Read the returned run and list document runs with the same Authorization header.

```sh
curl -fsS "http://127.0.0.1:4111/api/workflows/discover-documents/runs/$SCAN_RUN_ID" \
  -H "Authorization: Bearer $OPERATOR_TOKEN"

curl -fsS http://127.0.0.1:4111/api/workflows/extract-document/runs \
  -H "Authorization: Bearer $OPERATOR_TOKEN"
```

The scheduler runs discovery every five minutes by default. Set `DOCUMENT_SCAN_CRON` to change it. After a restart, discovery scans every page of the configured folders. `scanned` counts listed revisions. `queued` includes new and recovered dispatches. `skipped` counts previously claimed revisions and files deferred at capacity. `failed` counts discovery and reconciliation failures. Each document run exposes its revision reference, outcome, and any safe error code.

## Review a revision

Get the revision ID from a document run. Read the original extracted values and citations, the current review version, and any earlier decisions through the authenticated document API.

```sh
curl -fsS "http://127.0.0.1:4111/document-reviews/$REVISION_ID" \
  -H "Authorization: Bearer $OPERATOR_TOKEN"
```

Submit a decision with the original run ID and current review version. Use an escaped JSON Pointer for each field. You can correct fields flagged in the current review or listed in the document type's `reviewablePaths`. Use a JSON file with mode `0600` if the corrections contain private values.

```json
{
  "runId": "35c8ba94-5879-4dd7-8771-a35e83227246",
  "reviewVersion": 0,
  "action": "correct",
  "corrections": [{ "path": "/ticketNumber", "value": "MW-4186" }]
}
```

```sh
curl -fsS "http://127.0.0.1:4111/document-reviews/$REVISION_ID/decision" \
  -H "Authorization: Bearer $OPERATOR_TOKEN" \
  -H 'Content-Type: application/json' \
  --data-binary @decision.json
```

Use `acknowledge` to accept warnings or `reject` to close the review without delivery. For either action send the same run ID and review version and omit `corrections`. A hard validation error keeps the document in review. The server records the authenticated operator, time, action, and corrected paths. A `202` means the decision was saved for processing. Read the revision again for the outcome. If you receive a `409`, read the latest version before deciding again. If the server restarts after saving a decision, discovery can continue that decision. If validation cannot evaluate a submitted correction, the previous working values remain available. Read the new review version before submitting a replacement decision.

## Reconcile delivery

The local JSON adapter publishes validated values to `<export-directory>/<revision-id>/document.json`. The output also includes the revision ID, schema version, and source revision. The application saves the validated record and a pending receipt before publication. It writes the file privately, then renames its populated revision directory into place. Discovery can confirm a matching file after restart without another extraction. If dispatch recovers a known paid job, it uses the saved provider job reference and continues under the original document run.

If the revision reports `destination_conflict`, preserve the conflicting artifact in a protected reconciliation folder and verify its provenance. When the stable path is free, run discovery again to publish from the stored validated record. If the revision reports `workflow_reconciliation_required`, compare the application record and original Mastra run with your backups before permitting further review or delivery. A held provider request with no known job reference requires reconciliation in your Reducto account or with Reducto support before any new submission.

## Clean up retained records

Pause the server and remove or relocate source files first so a later scan cannot rediscover them. Find the revision's linked duplicates and review your retention requirements before deleting anything. In your application database, clean up the staged decision, review record and decisions, extraction attempt, delivery receipt, any duplicate dependents, and the revision and content claim in dependency order. Remove the corresponding native workflow run from Mastra storage under your database retention procedure. Review protected database backups and any saved decision request files as well.

Handle destination files and their copies separately. After reconciling pending receipts, remove abandoned private staging directories and any published copies whose retention period has ended. Confirm the retention policy for your Reducto account before using private documents. Reducto job results and uploads have separate deletion lifecycles. [Reducto job and upload deletion](https://docs.reducto.ai/workflows/deletion)
