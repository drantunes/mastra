# Private Google Drive intake and Sheets delivery

## Grant private access

- Keep the Drive folder and spreadsheet restricted. Grant the Google identity read and download access to the input folder and editor access to the delivery spreadsheet. Enable the Drive and Sheets APIs for the service account project if you run locally.
- For local execution, set `DOCUMENT_GOOGLE_SERVICE_ACCOUNT_JSON` to the service account key JSON through the server's secret store or a private `.env`. Use a dedicated service account and grant access directly to its email address. The source requests `drive.readonly` and the destination requests `spreadsheets`. [Drive scopes](https://developers.google.com/workspace/drive/api/guides/api-specific-auth) · [Sheets scopes](https://developers.google.com/workspace/sheets/api/scopes)
- On Mastra Platform, configure Google OAuth2 connections and pass their connection IDs to the corresponding adapters. The Drive grant must support private binary reads. The Sheets grant must permit editing. Check the connection's Google identity against the resource grants. [Mastra Connect credential setup](https://mastra.ai/reference/connect/credential)

## Configure the adapters

In `src/config/pipelines.ts`, export a `documentConfiguration(database)` function that returns your pipeline configuration. Call `googleAdapters(database)` from that function. Register each adapter in the appropriate array and use its ID for `source` or `destination` in your pipeline. Keep the pipeline's schema, provider, validators, and limits in the same configuration. The adapters can also be used independently with the local folder or JSON destination.

```ts
import { GoogleDriveSource } from '../mastra/sources/google-drive.ts';
import { GoogleSheetsDestination } from '../mastra/destinations/google-sheets.ts';
import type { RegistryDatabase } from '../mastra/storage/sql.ts';

function googleAdapters(database: RegistryDatabase) {
  return {
    source: new GoogleDriveSource('private-drive', {
      folderId: 'YOUR_FOLDER_ID',
      connectionId: 'YOUR_DRIVE_CONNECTION_ID',
    }),
    destination: new GoogleSheetsDestination('reviewed-orders', database, {
      spreadsheetId: 'YOUR_SPREADSHEET_ID',
      sheetId: 0,
      connectionId: 'YOUR_SHEETS_CONNECTION_ID',
      lastRow: 1000,
      fields: [
        { header: 'order_id', field: 'orderId' },
        { header: 'items', field: 'items' },
      ],
    }),
  };
}
```

Use the folder ID from its Drive URL, the spreadsheet ID from its Sheets URL, and the worksheet's numeric `gid` for `sheetId`. Locally you can omit `connectionId`. Drive discovers direct children with supported PDF, PNG, JPEG, GIF, or TIFF MIME types within the pipeline's `maxBytes`. Google-native documents and shortcuts are skipped. Reducto receives bytes only after Drive confirms the source revision and the adapter validates the content.

On a dedicated worksheet, enter `revision_id`, `schema_version`, and `source_reference` in A1 through C1. Add the configured headers in order from D1. Keep rows 2 through `lastRow` available for the exporter. Provision at least `lastRow` rows and enough columns for the headers. `lastRow` is inclusive and can be raised after you add rows at the end. Nested values go in one JSON cell. A string beginning with `=` is written as literal text.

Use the same application database for every instance writing to this physical worksheet. Keep the row reservations with the delivery receipts in backups. Give the application ownership of the managed cells and reserve manual edits for paused reconciliation. Keep reserved row positions stable when you archive or retain data. Use a separate worksheet for sorting, transforms, or other writers.

## Recover interrupted intake or delivery

- `source_access_unavailable` means Drive access could not be established or a private grant could not be verified. Restore the connection or sharing grant and run discovery again. When fresh files are waiting for capacity, discovery alternates admissions with retries of earlier claimed revisions. Each retry resumes the original run before extraction. `source_retry_pending` indicates an incomplete search or a transient read that can be retried on a later scan. [Scan commands](local-intake.md#start-and-inspect-a-scan)
- `destination_unavailable` leaves the receipt pending. Check the Sheets grant, configured sheet ID and grid capacity. A concurrent writer or interrupted request can also leave the receipt pending. A later discovery reads the reserved row before deciding whether to write it again. When Google throttles a read, the exporter retries that range within a bounded wait. [Sheets quotas](https://developers.google.com/workspace/sheets/api/limits)
- `destination_conflict` requires reconciliation. Pause exporters and allow outstanding requests to settle. Find the revision ID and destination ID in `document_sheet_rows` to identify the reserved spreadsheet, sheet ID and one-based row number. Preserve conflicting cells in a private reconciliation copy and compare the row, column A keys and headers with the validated record. Restore the expected layout, remove duplicate keys from the managed area, and free the reserved cells or restore the exact literal values. Keep the reservation in place. Run discovery to reconcile and confirm the receipt.

Treat the worksheet and reconciliation copies as private exports under your retention policy. Preserve the reservations while the worksheet is active so earlier rows stay reserved. For a permanently retired worksheet, prevent new deliveries and settle pending receipts and outstanding requests. Delete the worksheet’s `document_sheet_rows` reservations before deleting their associated delivery receipts. For source, database, and extraction-provider retention, follow the [local cleanup guide](local-intake.md#clean-up-retained-records).
