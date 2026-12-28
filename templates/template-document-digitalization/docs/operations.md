# Operate a document pipeline

After [deployment](deployment.md), the default schedule is every 15 minutes while the server is running. On a serverless deployment, start a manual scan for predictable timing.

## How discovery works

The first scan lists the entire Google Drive folder. Subsequent manual and scheduled scans request files modified since two minutes before the start of the last successful listing. The overlap covers edits near the scan boundary. The first scan at least 24 hours after the last full scan lists the entire folder again, so older files moved into the folder can take up to a day plus the scheduling delay to appear. Local folders always use full listings.

The database stores the scan position separately for each pipeline, source, Drive folder and connection, schema version, and file size limit. If a page fails or processing capacity runs out, the next scan retries the same window. Discovery checks listed revisions in batches of up to 250 per page. Pending work is reconciled on every scan, even when Drive returns no files.

## Authenticate requests

For the commands below, set `SERVER_URL` to your server's HTTPS origin without a trailing slash. Set `OPERATOR_TOKEN` to your own token without the `Bearer` prefix.

- **Local development**. For manual scans and reviews on the loopback interface, generate a token with `openssl rand -hex 32`. Set `DOCUMENT_OPERATOR_TOKENS='{"local":"YOUR_TOKEN"}'` in `.env` with that value and restart `npm run dev`. Use `http://127.0.0.1:4111` as `SERVER_URL` on the default port and the generated value as `OPERATOR_TOKEN`. For Studio, [add the same token to the request headers](#resume-in-studio). Scheduled scans work without a token.
- **Mastra Platform**. Create a [Mastra access token](https://mastra.ai/docs/mastra-platform/access-tokens) under **Organization settings → API Keys**. In a browser, you can use your signed-in Studio session for requests from the same origin. Send POST requests with `Content-Type: application/json`.
- **Self-hosted servers**. Obtain a JWT access token for the document API from your configured identity provider.

Review history records the authenticated operator. Keep tokens private and out of logs. Never share a token or use the deployment's Google connection credentials for reviews.

If you receive `401`, check the token and [operator configuration](deployment.md#authorize-operators). On Mastra Platform, verify organization membership and project access. On your own server, check the issuer, audience, subject mapping, and access to the signing keys. For `403`, check your role, key permissions, and the request origin for browser sessions.

## Start a scan

Run a scan on demand when you need to process new files before the next scheduled scan.

```sh
curl -fsS -X POST "$SERVER_URL/document-scans" \
  -H "Authorization: Bearer $OPERATOR_TOKEN"
```

A `202` response includes the scan's `runId`. Set `SCAN_RUN_ID` to that value, then check the scan and list individual document runs.

```sh
curl -fsS "$SERVER_URL/api/workflows/discover-documents/runs/$SCAN_RUN_ID" \
  -H "Authorization: Bearer $OPERATOR_TOKEN"

curl -fsS "$SERVER_URL/api/workflows/extract-document/runs" \
  -H "Authorization: Bearer $OPERATOR_TOKEN"
```

| Scan result | Meaning                                                                        |
| ----------- | ------------------------------------------------------------------------------ |
| `scanned`   | File revisions listed by the sources                                           |
| `queued`    | New or recovered document runs dispatched for processing                       |
| `skipped`   | Revisions already claimed or deferred because the pipeline is at capacity      |
| `failed`    | Discovery or recovery failures. Check `issues` for source errors when present. |

Check `failed` and `issues` even when discovery says `success`. A completed scan can still have documents awaiting extraction, review, or delivery. In the extraction runs response, find `snapshot.context.input.revisionId` and check `snapshot.status` and `snapshot.result`. Check the individual `extract-document` runs for their outcomes. A `duplicate` links to identical content in the same pipeline and schema version. It produces no additional export.

## Review a document

### Resume in Studio

1. Connect to Studio for your environment.
   - **Local development**. Configure a [local operator token](#authenticate-requests). In [Mastra Studio](http://127.0.0.1:4111), add an `Authorization` header with the value `Bearer YOUR_TOKEN`, replacing `YOUR_TOKEN` with the generated token.
   - **Mastra Platform**. Sign in as an organization admin or owner.
2. Open **Workflows → extract-document → Recent runs**, select the suspended extraction, and expand **The step is asking**. Check that the reason is `review_required`. For other pauses, see [recovery](#recover-interrupted-processing).
   - Use `source.fileId` to locate the original. For a local folder, open that filename in the input directory. For Google Drive, open `https://drive.google.com/open?id=FILE_ID` with the file ID and an account that can read it.
   - Check that you're reviewing the same version. `source.sourceRevision` identifies the local file revision or the Drive revision ID at intake. Compare the flagged values with the original page, citations, and previous decisions.
3. Under **Your response**, keep **Form** selected. Choose a **Decision** and fill in the relevant fields below. Studio uses the selected run and your authenticated operator identity. The form requires no JSON or version number.

   | Decision                 | What to enter                                                                                                          |
   | ------------------------ | ---------------------------------------------------------------------------------------------------------------------- |
   | **Confirm or correct**   | Enter the text in **Confirmed Value**, for example `2025-06-16`. Leave **Field** blank when only one field is flagged. |
   | **Acknowledge warnings** | Leave both text boxes blank. Errors still block export.                                                                |
   | **Reject document**      | Leave both text boxes blank. The document ends as `rejected` without an export.                                        |

4. Select **Resume**. Check the document status and verify the destination after `completed`. A rejected document also ends the workflow successfully.
5. If validation pauses again or the review has changed, select the latest suspended entry in **Recent runs** before responding. Studio may show a suffix such as `~1` on the link. It identifies the review you opened and prevents an old tab from submitting a new decision. The workflow keeps its original run ID.

When several fields are flagged, enter one field name in **Field** (for example `effectiveDate`) or use the exact nested path from the issue. Correct one text value per submission. For multiple corrections in a single decision or non-string values, use the API below with the original run ID.

### Submit a decision by API

For a run suspended with `review_required`, set `REVISION_ID` to the document's `revisionId`. Retrieve its values, citations, and decision history.

```sh
curl -fsS "$SERVER_URL/document-reviews/$REVISION_ID" \
  -H "Authorization: Bearer $OPERATOR_TOKEN"
```

Compare `review.issues` and `review.values` with `original.values` and `original.evidence`. Save your decision in a private `decision.json` file. Use the response's `runId` and `review.version` for `runId` and `reviewVersion`. The scan ID belongs to a different workflow.

```json
{
  "runId": "35c8ba94-5879-4dd7-8771-a35e83227246",
  "reviewVersion": 0,
  "action": "correct",
  "corrections": [{ "path": "/ticketNumber", "value": "MW-4186" }]
}
```

- Use `correct` for fields flagged in the current review or allowed by the document type's `reviewablePaths`. Each path is a JSON Pointer.
- Use `acknowledge` to accept warnings. Validation errors still block delivery.
- Use `reject` to close the review without exporting the record.

Omit `corrections` for `acknowledge` and `reject`. Submit the decision with the same operator credentials.

```sh
curl -sS -i "$SERVER_URL/document-reviews/$REVISION_ID/decision" \
  -H "Authorization: Bearer $OPERATOR_TOKEN" \
  -H 'Content-Type: application/json' \
  --data-binary @decision.json
```

A `202` means the server saved the decision. Read the revision again to confirm `completed`, `rejected`, or any remaining issues. If you receive `409 review_version_conflict`, reload the revision before deciding again. Each decision records the operator, time, action, and corrected paths. The original extraction stays available.

## Recover interrupted processing

After a restart, let the next scan resume pending work or [start a scan](#start-a-scan). Keep the database and pipeline configuration intact so the server can reuse saved job IDs, decisions, and delivery receipts.

| Issue                              | Action                                                                                                                                                   |
| ---------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `source_unavailable`               | Check the configured folder path and read permissions. A new scan lists the folder again.                                                                |
| `source_access_unavailable`        | Check the Drive connection ID, OAuth file permissions and folder access. Reconnect Drive if consent only covered sign-in.                                |
| `source_retry_pending`             | Allow another scan to retry the incomplete search or read.                                                                                               |
| `provider_invalid_response`        | Check the extraction job type, response format, and [result download limits](deployment.md#configure-the-server) before retrying.                        |
| `provider_rejected`                | Check the Reducto key, account limits, and schema. The provider refuses requests when `DEBUG=true`.                                                      |
| `provider_outcome_unknown`         | With a saved job ID, discovery can retrieve the existing job. If no ID was saved, confirm the outcome with Reducto before submitting the document again. |
| `pipeline_unavailable`             | Restore the enabled pipeline, source ID, and schema version used by the pending run.                                                                     |
| `workflow_reconciliation_required` | Compare the revision and original workflow run with your backups before allowing further review or delivery.                                             |
| `destination_unavailable`          | Check write access, worksheet ID, and row capacity or filesystem space. A later scan checks the reserved row or JSON file before retrying delivery.      |

### Resolve a destination conflict

If you see `destination_conflict`, pause writers and preserve a private copy of the conflicting data. Compare it with the validated record before changing the destination.

- **Sheets**. Find the revision and destination in `document_sheet_rows`. Check the reserved worksheet and row, the header order, and duplicate revision IDs in column A. Restore the expected literal values or clear the reserved cells after preserving their contents. Keep the reservation. Use a separate worksheet for sorting and formulas.
- **JSON**. Move the conflicting file or directory to a protected location so the exporter can recreate `<export-directory>/<revision-id>/document.json`.

Resume the server, run discovery, and confirm the document reaches `completed`. To expand a worksheet, append rows before raising `lastRow`. Keep existing row positions fixed.

## Manage retained data

Back up workflow state, revisions, evidence, decisions, delivery receipts, and worksheet reservations together. Keep reservations while their worksheet is active.

On a local export volume, a retry cleans up temporary directories for the same revision when the writer process has exited. Writers must share a process ID namespace for this check. Older temporary directories without a process ID become eligible after 24 hours. Stop old server versions before upgrading.

Before retiring records, pause processing, move source files out of the scanned folder, and resolve pending deliveries. Check linked duplicates before removing database records and workflow runs. Apply your retention policy to exports, reconciliation copies, decision files, and backups. Manage [Reducto uploads and job results](https://docs.reducto.ai/workflows/deletion) separately.
