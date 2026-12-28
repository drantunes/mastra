# Deploy a document pipeline

Set `DOCUMENT_PIPELINES` to choose which fields to extract, where to read documents, and where to deliver validated records. If you host Mastra on a server with persistent storage, you can [use server folders](#use-server-folders) for input and JSON output.

## Configure the server

1. On [Mastra Platform](https://mastra.ai/docs/mastra-platform/deploy/server), use manual scans on a serverless deployment. Enable **Persistent Server** if you need scheduled scans to continue while the API is idle. Use remote storage because the deployment filesystem is ephemeral. On your own host, keep the server process running.
2. Attach a [database](https://mastra.ai/docs/mastra-platform/database) to the target environment. Turso is the default when both connections are available. Set `DATABASE_PROVIDER` only to override automatic selection. The platform supplies the connection variables below. On your own server, supply them through your secret store.
3. Set `REDUCTO_API_KEY` from [Reducto Studio](https://studio.reducto.ai/api-keys). Each extraction sends the document to Reducto. Only place documents approved for that transfer in the input folder.
4. Optionally set `DOCUMENT_SCAN_CRON` to change the default schedule of every 15 minutes (`*/15 * * * *`).

| `DATABASE_PROVIDER`  | Connection variables                        |
| -------------------- | ------------------------------------------- |
| `turso`              | `TURSO_DATABASE_URL` and `TURSO_AUTH_TOKEN` |
| `neon` or `postgres` | `DATABASE_URL`                              |

For [large extraction results](https://docs.reducto.ai/extract/response-format), the template accepts signed HTTPS URLs on `storage.reducto.ai` only. Allow outbound access to this host. Downloads share the request deadline, reject redirects, and stop at 32 MiB. The server sends the Reducto API key only to the API.

The server initializes the document tables and Mastra workflow storage on startup. Give it permission to create tables and indexes. Use the same database across restarts and across all instances writing to a worksheet.

## Authorize operators

Scheduled scans run without an operator. Choose the instructions for your deployment to enable manual scans, access to document evidence, and review decisions.

### Mastra Platform

Use the Mastra account of each operator. No external identity provider is required.

1. Set `MASTRA_ORGANIZATION_ID` to the ID of the organization that owns the project. For a CLI-linked project, copy `organizationId` from `.mastra-project.json`. The server requires this value at startup. The platform supplies `MASTRA_PROJECT_ID`.
2. Set `MASTRA_PLATFORM_STUDIO_AUTH=disabled` and redeploy. This turns off the [automatic Studio provider](https://mastra.ai/docs/mastra-platform/deploy/studio#authentication) so the template's `MastraAuthStudio` provider handles sign-in for both Studio and the API. The template ignores `DOCUMENT_OPERATOR_AUTH` on Mastra Platform.
3. Open Studio and choose **Sign in with Mastra**. For command-line access, use a [personal access token](operations.md#authenticate-requests).

Check organization membership before processing sensitive documents. All four roles can read extracted values, citations, and review history across all pipelines in the deployment.

| Organization role | Read documents | Start scans | Submit decisions |
| ----------------- | -------------- | ----------- | ---------------- |
| Viewer            | Yes            | No          | No               |
| Member            | Yes            | Yes         | No               |
| Admin or owner    | Yes            | Yes         | Yes              |

A scoped key must include the project and grant `workflows:read` for reads or `workflows:execute` for scans and decisions. A key cannot grant more access than its owner's role. The server needs access to Mastra Platform to verify credentials.

### Self-hosted servers

Set `DOCUMENT_OPERATOR_AUTH` in the deployment environment. Each listed operator can read documents, start scans, and submit decisions. Leaving the variable blank denies all operator requests with `401`.

1. Register the document API with your identity provider. Give it a dedicated [audience](https://www.rfc-editor.org/rfc/rfc8725.html#section-3.9) distinct from your sign-in client's ID. The provider must issue JWT access tokens signed with RS256 or ES256.
2. Copy the exact `issuer` and public signing key URL (`jwks_uri`) from the provider's [OpenID configuration](https://openid.net/specs/openid-connect-discovery-1_0.html#ProviderConfigurationResponse). Both URLs must use HTTPS.
3. Replace the example values below. In `operators`, map each stable ID for the review history to that user's unique access token subject (`sub`). Only listed subjects have access.

```json
{
  "issuer": "https://identity.example.org/",
  "audience": "documents-api",
  "jwksUrl": "https://identity.example.org/keys",
  "operators": {
    "maya": "user-42",
    "theo": "user-73"
  }
}
```

Save the JSON as the value of `DOCUMENT_OPERATOR_AUTH` and restart all server instances. For a private `.env` file, use the single-line format in [.env.example](../.env.example). Keep operator IDs stable and use up to 128 characters, starting with a letter or digit and continuing with letters, digits, or `._:@-`. To revoke access, remove the mapping and restart all instances. Clear the variable to revoke all access.

Each operator obtains an access token for this API from the provider and [sends it with requests](operations.md#start-a-scan). The server checks the signature, issuer, audience, expiration, and subject. The server must be able to reach the provider's public key URL to fetch and refresh signing keys.

## Connect Drive and Sheets

If you use [server folders](#use-server-folders) for both input and output, skip this section.

Keep the resources private. Grant read and download access to the Drive folder and edit access to the spreadsheet. Copy `folderId` and `spreadsheetId` from the resource URLs. Use the worksheet's numeric `gid` for `sheetId`.

### Find the connection IDs on Mastra Platform

This template uses `connectionId` only with [Mastra Connect](https://mastra.ai/docs/mastra-platform/connect) on Mastra Platform. Drive and Sheets each require a separate OAuth connection, even for the same Google account.

1. If the connections aren't linked to your project yet, sign in with `npx mastra auth login`. From the linked project directory, run `npx mastra connect add google-drive` and `npx mastra connect add google-sheet`. Grant Drive file access during consent.
2. In your terminal, export `MASTRA_PROJECT_ID` and `MASTRA_ORGANIZATION_ID` for that project and `MASTRA_PLATFORM_ACCESS_TOKEN` with a [Mastra access token](https://mastra.ai/docs/mastra-platform/access-tokens). Run this command with `curl` and `jq` to list the project's active Google connections.

   ```sh
   curl -fsS "https://integrations.mastra.ai/v2/projects/$MASTRA_PROJECT_ID/connections" \
     -H "Authorization: Bearer $MASTRA_PLATFORM_ACCESS_TOKEN" \
     -H "x-organization-id: $MASTRA_ORGANIZATION_ID" |
     jq '.connections[] | select(.status == "active" and (.integrationId == "google-drive" or .integrationId == "google-sheet")) | {integrationId, displayName, accountLabel, id}'
   ```

3. Choose the account with access to each resource. In [`DOCUMENT_PIPELINES`](#register-the-pipeline), copy the `id` from the `google-drive` entry into `source.connectionId` and the `id` from the `google-sheet` entry into `destination.connectionId`.

If the deployment lacks `MASTRA_PLATFORM_ACCESS_TOKEN`, supply a platform access token as `MASTRA_PLATFORM_SECRET_KEY`. See [system environment variables](https://mastra.ai/docs/mastra-platform/system-environment-variables).

### Use a service account on your own server

On your own server, enable the Drive and Sheets APIs and share the resources with a dedicated service account. Store its key JSON in `DOCUMENT_GOOGLE_SERVICE_ACCOUNT_JSON` and omit both `connectionId` properties.

## Register the pipeline

Set `DOCUMENT_PIPELINES` in the deployment environment to a JSON array. Each entry defines one pipeline. For example, to extract ticket numbers from work orders, replace the Google IDs in this value.

```json
[
  {
    "id": "work-orders",
    "source": { "folderId": "YOUR_FOLDER_ID", "connectionId": "YOUR_DRIVE_CONNECTION_ID" },
    "destination": {
      "spreadsheetId": "YOUR_SPREADSHEET_ID",
      "sheetId": 0,
      "connectionId": "YOUR_SHEETS_CONNECTION_ID"
    },
    "fields": ["ticketNumber"]
  }
]
```

1. Choose a unique, stable `id` such as `work-orders`. Use a different ID for each input folder. List the fields you need in `fields`, in the order you want them exported. The template generates the extraction schema, validation rules, and column mapping.
2. In a dedicated worksheet, enter `revision_id`, `schema_version`, and `source_reference` in A1 through C1. From D1 onward, enter one header per field, starting with `ticketNumber` for this example. Reserve rows 2 through 1,000 for delivery.
3. Save and restart the server. Each scan processes all configured pipelines. Set `DOCUMENT_PIPELINES=[]` to register none. Only `npm run dev` outside Mastra Platform uses the built-in work order pipeline when this variable is unset or blank.

### Choose fields and validation rules

A field name alone requires a nonempty string. Use an object for additional rules. For example, to check the ticket format and extract a numeric count, replace the `fields` array with this value.

```json
[
  { "name": "ticketNumber", "pattern": "^MW-[0-9]+$", "header": "ticket_number" },
  { "name": "quantity", "type": "number", "description": "Number of parts installed" }
]
```

Use `ticket_number` and `quantity` as the worksheet headers for these fields. The JSON keys remain `ticketNumber` and `quantity`.

- Start field names with a letter and use letters, digits, and underscores. Each name must be unique.
- Set `type` to `string` (default), `number`, or `boolean`. Use strings for identifiers with leading zeros. An optional `pattern` checks text using a regular expression.
- Use `description` to tell Reducto what to extract. Missing or invalid values pause delivery for [review](operations.md#review-a-document).
- By default, each pipeline uses `version` `v1`, accepts files up to 10,000,000 bytes (`maxBytes`), and runs up to two extractions at once (`maxConcurrentRuns`). To expand a worksheet, append rows and set `destination.lastRow` to the last usable row.

Finish pending reviews and deliveries before changing a pipeline. When changing fields, update the worksheet headers and increment `version`. A new version can process files still in the folder again and incur extraction charges.

## Use server folders

On a self-hosted server, use absolute directory paths as `source` and `destination`. In a private `.env` file, put the JSON on one line inside single quotes.

```dotenv
DOCUMENT_PIPELINES='[{"id":"work-orders","source":"/srv/documents/incoming","destination":"/srv/documents/exports","fields":["ticketNumber"]}]'
```

Keep the directories separate and persistent. Restrict input writes to trusted producers and export writes to the server account. Move complete files into the input directory with an atomic rename. The exporter writes each validated record to `<export-directory>/<revision-id>/document.json`.

## Start processing

For an existing Mastra Platform project, set `PROJECT_ID` to the project ID and run these commands from the template directory. Use a private `.env.server` copied from `.env.example`. Fill in `REDUCTO_API_KEY`, `DOCUMENT_PIPELINES`, `MASTRA_ORGANIZATION_ID` and `MASTRA_PLATFORM_STUDIO_AUTH=disabled`. Leave attached database credentials to the platform. A file pulled from the platform contains comments for write-only secrets. Those comments do not supply the Reducto key.

```sh
npm ci
npx mastra auth login
npx mastra env list --project "$PROJECT_ID"
npx mastra deploy --project "$PROJECT_ID" --env staging --env-file .env.server
```

Confirm that `staging` exists or substitute the intended environment. Omitting `--env` targets production. Check the project name and variable names before confirming the deployment. Open Studio, sign in and check for `discover-documents` and `extract-document`. Run an empty scan and check that `failed` is zero before adding documents. A successful deployment alone does not verify Google permissions.

On a self-hosted server, provide the environment variables to the server process, run `npm run build`, then run `npm start` under a process manager.

Place PDFs, PNGs, JPEGs, GIFs, or TIFFs directly in the input folder. The Drive adapter skips shortcuts and Google-native documents. Wait for the next scheduled scan or [start a scan](operations.md#start-a-scan). For each completed document, match its revision ID to the row in column A or the JSON export directory.

### Verify the first delivery

An empty scan can return `failed: 0` even when no pipelines are registered. If the server warns that `DOCUMENT_PIPELINES` is missing, set it and restart. Use `[]` to intentionally disable scanning.

1. For the work order example, upload `samples/maintenance-work-order.pdf` to the configured Drive folder or copy it into the server input folder. This sends the sample to Reducto on the next scan.
2. Check that `extract-document` completes. Find the revision ID in column A of the worksheet or in `<revision-id>/document.json`. Confirm that `ticketNumber` is `MW-4186`.
3. Scan again without changing the file. Confirm that the same revision still has a single row or JSON export.
