# Run the managed agreement demo

Run this demonstration in isolated test resources with account-owner approval for the deployment, reviewer, private grants, specimens, and Reducto spending limit. Run the purchase-order proof locally with the deterministic fixture provider. [Offline demo](offline-demo.md)

## Configure the hosted agreement profile

1. Set up an awake Mastra Platform Server Deployment with the Persistent Server add-on and managed storage. Use a Turso environment and a separate PostgreSQL-family environment, such as Neon. Keep registry and workflow state in the selected database across restarts. The hosted filesystem is ephemeral. [Server Deployment](https://mastra.ai/docs/mastra-platform/deploy/server) · [Managed databases](https://mastra.ai/docs/mastra-platform/database)
2. Configure Studio authentication and the deployment's trusted operator resolver in `src/config/operators.ts`. It must verify the hosted bearer token and return the stable ID of a project-authorized reviewer. Studio sign-in protects the UI. The trusted operator resolver protects direct API access. [Studio Deployment](https://mastra.ai/docs/mastra-platform/deploy/studio) · [Review a revision](local-intake.md#review-a-revision)
3. Provision a dedicated private Drive folder and a dedicated Sheets worksheet per environment. Configure the runtime's Drive and Sheets OAuth connections and the approved Reducto key. Set the worksheet headers to `revision_id`, `schema_version`, `source_reference`, `agreement_id`, and `effective_date` in that order. Reserve rows 2–20 for the example configuration. [Private Google setup](google-intake.md)
4. Use the configuration below in `src/config/pipelines.ts` in each deployed copy. Supply the resource and OAuth IDs through deployment configuration. Set `DOCUMENT_SCAN_CRON` for the approved run window. Deploy the built server so its scheduler starts with the runtime. [Scheduled workflows](https://mastra.ai/docs/workflows/scheduled-workflows)

```ts
import { createAgreementExtractionProvider, createDemoConfiguration, selectAgreementCitationContext } from './demo.ts';
import { GoogleSheetsDestination } from '../mastra/destinations/google-sheets.ts';
import { ReductoProvider } from '../mastra/providers/reducto.ts';
import { GoogleDriveSource } from '../mastra/sources/google-drive.ts';
import type { RegistryDatabase } from '../mastra/storage/sql.ts';

export function documentConfiguration(database: RegistryDatabase) {
  return createDemoConfiguration({
    agreements: {
      source: new GoogleDriveSource('private-agreements', {
        folderId: process.env.DOCUMENT_DEMO_FOLDER_ID!,
        connectionId: process.env.DOCUMENT_DEMO_DRIVE_CONNECTION_ID!,
      }),
      provider: createAgreementExtractionProvider(
        ReductoProvider.fromEnvironment('reducto-base', selectAgreementCitationContext),
        'reducto',
      ),
      destination: new GoogleSheetsDestination('reviewed-agreements', database, {
        spreadsheetId: process.env.DOCUMENT_DEMO_SPREADSHEET_ID!,
        sheetId: Number(process.env.DOCUMENT_DEMO_SHEET_ID),
        connectionId: process.env.DOCUMENT_DEMO_SHEETS_CONNECTION_ID!,
        lastRow: 20,
        fields: [
          { header: 'agreement_id', field: 'agreementId' },
          { header: 'effective_date', field: 'effectiveDate' },
        ],
      }),
    },
  });
}
```

The adapter defaults to the base provider ID followed by `-agreements`. This demo pins `reducto` to preserve existing job references and evidence checks. Keep the adapter ID stable while jobs are pending and give any purchase-order provider a separate ID.

## Observe scheduling and recovery

Repeat this sequence on both hosted database families. Hold the Orchard PDF and the Harbor copy in a separate private staging folder until their respective discovery runs. Keep all specimen IDs and original bytes stable through verification.

1. Put the Harbor PDF, Summit PNG, and one distinct, approved correctable agreement in the input folder. The latter needs one authoritative effective-date citation. Its extraction must leave the effective date missing or mismatched while preserving that citation. Summit must retain both conflicting original passages and stay suspended.
2. Verify Drive and Sheets general access is restricted. Record when inbound requests and manual triggers stop, allow at least one minute of idle time, and wait for a native scheduled discovery run. Record the schedule and run IDs. Harbor should finish while the correctable agreement and Summit wait for review. Capture `before-restart` at this point. Record anonymous Studio denial and authorized Studio access outside the idle window.
3. Restart the server and record the restart interval from the platform. Move the Orchard PDF into the input folder while the review is still suspended. Once Orchard delivers, capture `after-restart` before correcting the held run.
4. Send the authorized correction to the review route. Change only `/effectiveDate` to the value in its authoritative citation. Inspect the completed run, decision, and Sheets row. Keep Summit suspended. After both clean agreements and the corrected record finish, move the byte-identical Harbor copy into the input folder and allow discovery to link it. [Review and scan commands](local-intake.md#review-a-revision) · [Sheets literal values](https://developers.google.com/workspace/sheets/api/reference/rest/v4/ValueInputOption)
5. Run `npm run demo` locally and retain its workspace and purchase-order revision ID. The local proof reads the original fixture extraction, published JSON, and confirmed order receipt.

Record the runtime and SDK versions from build or deployment metadata. For a pre-commit build, record the base Git commit and a SHA-256 of the exact source snapshot supplied to both deployments, including uncommitted template changes. Record each platform deployment identifier separately. Keep content, tokens, private links, and account IDs out of shared evidence. If the provider output diverges from the required clean, hard, or correctable paths, leave the affected proof pending and record the observed behavior.

## Capture the read-only evidence

Authorize the exact deployment origins and database hosts independently of the proof input. Set these variables through the checker process's private environment.

| Variables                                                                   | Value                                                                                                                                       |
| --------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| `DOCUMENT_LIVE_AUTHORIZED`                                                  | `1` once test resources and evidence reads are approved.                                                                                    |
| `DOCUMENT_LIVE_PLAN`                                                        | Path to the private JSON plan described below.                                                                                              |
| `DOCUMENT_LIVE_EVIDENCE_KEY`                                                | A 32-byte random key in hexadecimal, shared across captures and verification.                                                               |
| `DOCUMENT_LIVE_GOOGLE_VIEWER_JSON`                                          | Dedicated service account key with Viewer access to the demonstration folders and worksheets.                                               |
| `DOCUMENT_LIVE_TURSO_ORIGIN`, `DOCUMENT_LIVE_POSTGRES_ORIGIN`               | Approved HTTPS API origins, without paths or trailing slashes.                                                                              |
| `DOCUMENT_LIVE_TURSO_API_TOKEN`, `DOCUMENT_LIVE_POSTGRES_API_TOKEN`         | Operator bearer tokens accepted by the corresponding deployments.                                                                           |
| `DOCUMENT_LIVE_TURSO_DATABASE_HOST`, `DOCUMENT_LIVE_POSTGRES_DATABASE_HOST` | Approved database hostnames.                                                                                                                |
| `DOCUMENT_LIVE_TURSO_DATABASE_URL`, `DOCUMENT_LIVE_TURSO_DATABASE_TOKEN`    | Turso `libsql:` URL and read-only access token.                                                                                             |
| `DOCUMENT_LIVE_POSTGRES_DATABASE_URL`                                       | Connection string for a read-only role, ending with `?sslmode=verify-full`. Run within the authorized network when the database is private. |

The JSON plan has three top-level keys. Set `localOrder` to an object with the absolute `workspace` path and a `revisionId`. Set `turso` and `postgres` to different targets with the fields below.

| Target field                                       | Value                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| -------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `alias`                                            | Sanitized deployment alias.                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `folderId`, `sourceId`, `destinationId`            | Private folder ID and deployed adapter IDs.                                                                                                                                                                                                                                                                                                                                                                                                 |
| `spreadsheetId`, `sheetId`, `worksheet`, `lastRow` | Spreadsheet ID, numeric tab ID, tab title, and configured inclusive last row. Use a dedicated tab with at most 100 managed rows.                                                                                                                                                                                                                                                                                                            |
| `fields`                                           | Additional headers in order, for example `["agreement_id", "effective_date"]`.                                                                                                                                                                                                                                                                                                                                                              |
| `specimens`                                        | Object with distinct Drive file IDs keyed by `harbor`, `orchard`, `summit`, `correctable`, and `duplicate`. Include the staged-later file IDs from the beginning.                                                                                                                                                                                                                                                                           |
| `scheduleId`, `scheduleRunId`                      | Native schedule ID and actual scheduled discovery run ID.                                                                                                                                                                                                                                                                                                                                                                                   |
| `before`, `after`                                  | Absolute paths to the two captured evidence files.                                                                                                                                                                                                                                                                                                                                                                                          |
| `observations`                                     | Add before verification. Include a sanitized observation `record` ID. Record `idleSince`, `studioAnonymousDeniedAt`, `studioSignInAt`, `driveRestrictedAt`, `sheetsRestrictedAt`, `restartStartedAt`, and `restartFinishedAt` in UTC ISO format. Include the approved private `reviewerId`, Git base `sourceCommit`, exact `sourceTreeSha256`, platform `deploymentId`, and observed `node`, `mastraCore`, `reducto`, and `dbSdk` versions. |

Use the silent npm option to capture only the signed JSON. Repeat the captures with `postgres` for the PostgreSQL target.

```sh
npm run --silent test:live -- capture turso before-restart > /private/path/turso-before.json
npm run --silent test:live -- capture turso after-restart > /private/path/turso-after.json
npm run test:live
```

The final command rereads both deployments and checks the captures against original evidence, native workflow state, private Drive revisions, confirmed receipts, and literal Sheets rows. It reports observed Reducto quality for the three labeled live specimens per environment. It uses authenticated GETs and read-only database queries. Missing captures, observations, access, or required effects return a nonzero status. Before marking the live proofs complete, independently check the manual Studio, sharing, idle, restart, and version observations against the platform.

Pause the test deployment before cleanup. Follow the source, database, Google destination, and account-specific Reducto retention steps. [Google cleanup](google-intake.md#recover-interrupted-intake-or-delivery) · [Local and provider cleanup](local-intake.md#clean-up-retained-records)
