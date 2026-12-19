import { randomUUID } from 'node:crypto';
import { DocumentIssue } from '../../core/issues.ts';
import type { RegistryDatabase, SqlSession } from './sql.ts';

export interface SheetRowIdentity {
  readonly revisionId: string;
  readonly destinationId: string;
}

export interface SheetRowPayload {
  readonly spreadsheetId: string;
  readonly sheetId: number;
  readonly valuesSha256: string;
}

export interface SheetRowReservation extends SheetRowPayload {
  readonly rowNumber: number;
}

export async function findSheetRow(sql: SqlSession, { revisionId, destinationId }: SheetRowIdentity) {
  const [row] = await sql.query<SheetRowReservation>(
    `SELECT spreadsheet_id AS "spreadsheetId", sheet_id AS "sheetId", row_number AS "rowNumber",
      values_sha256 AS "valuesSha256"
     FROM document_sheet_rows WHERE revision_id = $1 AND destination_id = $2`,
    [revisionId, destinationId],
  );
  return row;
}

export function reserveSheetRow(
  sql: RegistryDatabase,
  identity: SheetRowIdentity,
  { spreadsheetId, sheetId, valuesSha256 }: SheetRowPayload,
  lastRow: number,
): Promise<SheetRowReservation> {
  return sql.write(async tx => {
    const existing = await findSheetRow(tx, identity);
    if (existing) {
      if (
        existing.spreadsheetId !== spreadsheetId ||
        existing.sheetId !== sheetId ||
        existing.valuesSha256 !== valuesSha256
      ) {
        throw new DocumentIssue('destination_conflict');
      }
      return existing;
    }

    // Writers allocate under the shared database lock. No remote call holds this transaction open.
    const [top] = await tx.query<{ rowNumber: number }>(
      `SELECT row_number AS "rowNumber" FROM document_sheet_rows WHERE spreadsheet_id = $1 AND sheet_id = $2
       ORDER BY row_number DESC LIMIT 1`,
      [spreadsheetId, sheetId],
    );
    const rowNumber = (top?.rowNumber ?? 1) + 1;
    if (rowNumber > lastRow) throw new DocumentIssue('destination_unavailable');

    const [inserted] = await tx.query<{ rowNumber: number }>(
      `INSERT INTO document_sheet_rows
       (revision_id, destination_id, spreadsheet_id, sheet_id, row_number, values_sha256)
       SELECT revision_id, destination_id, $3, $4, $5, $6 FROM document_delivery_receipts
       WHERE revision_id = $1 AND destination_id = $2 AND status = 'pending'
       ON CONFLICT DO NOTHING RETURNING row_number AS "rowNumber"`,
      [identity.revisionId, identity.destinationId, spreadsheetId, sheetId, rowNumber, valuesSha256],
    );
    if (!inserted) throw new DocumentIssue('destination_conflict');
    return { spreadsheetId, sheetId, rowNumber, valuesSha256 };
  });
}

export async function withSheetWriter<T>(
  sql: RegistryDatabase,
  { spreadsheetId, sheetId }: Pick<SheetRowPayload, 'spreadsheetId' | 'sheetId'>,
  leaseMs: number,
  operation: (renew: (waitMs?: number) => Promise<void>) => Promise<T>,
): Promise<T> {
  const key = [spreadsheetId, sheetId, randomUUID()] as const;
  const now = Date.now();
  const deadline = now + leaseMs;
  const [owned] = await sql.query<{ owner_token: string }>(
    `INSERT INTO document_sheet_writer_leases (spreadsheet_id, sheet_id, owner_token, expires_at)
     VALUES ($1, $2, $3, $4) ON CONFLICT (spreadsheet_id, sheet_id) DO UPDATE
     SET owner_token = excluded.owner_token, expires_at = excluded.expires_at
     WHERE document_sheet_writer_leases.expires_at <= $5 RETURNING owner_token`,
    [...key, new Date(deadline).toISOString(), new Date(now).toISOString()],
  );
  if (!owned || Date.now() >= deadline) throw new DocumentIssue('destination_unavailable');
  const owner = 'spreadsheet_id = $1 AND sheet_id = $2 AND owner_token = $3';
  const renew = async (waitMs = 0) => {
    const now = Date.now();
    const deadline = now + leaseMs + waitMs;
    const [current] = await sql.query<{ owner_token: string }>(
      `UPDATE document_sheet_writer_leases SET expires_at = $4 WHERE ${owner} AND expires_at > $5 RETURNING owner_token`,
      [...key, new Date(deadline).toISOString(), new Date(now).toISOString()],
    );
    if (!current || Date.now() >= deadline) throw new DocumentIssue('destination_unavailable');
  };
  try {
    const result = await operation(renew);
    await renew();
    return result;
  } finally {
    // A failed release leaves a bounded lease. An older token cannot release its replacement.
    await sql.query(`DELETE FROM document_sheet_writer_leases WHERE ${owner}`, key).catch(() => {});
  }
}
