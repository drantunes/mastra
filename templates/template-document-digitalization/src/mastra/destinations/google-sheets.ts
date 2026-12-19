import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { DestinationRecord, DocumentDestination, JsonValue } from '../../core/contracts.ts';
import { DocumentIssue } from '../../core/issues.ts';
import { sortKeys } from '../../core/json.ts';
import { GoogleClient, googleRequestTimeoutMs, type GoogleClientOptions } from '../google/client.ts';
import { findSheetRow, reserveSheetRow, withSheetWriter, type SheetRowReservation } from '../storage/sheet-rows.ts';
import type { RegistryDatabase } from '../storage/sql.ts';

const inlineKeyRows = 1000;
// A full page of quoted UUIDs occupies under 1 MiB of the 2 MiB response budget.
const keyRowsPerRead = 24_000;
const fixedHeaders = ['revision_id', 'schema_version', 'source_reference'];
const idSchema = z.string().regex(/^[A-Za-z0-9_-]{1,256}$/);
const extendedValue = z.object({
  stringValue: z.string().optional(),
  numberValue: z.number().optional(),
  boolValue: z.boolean().optional(),
  formulaValue: z.string().optional(),
  errorValue: z.object({}).optional(),
});
const cellSchema = z.object({ userEnteredValue: extendedValue.optional(), effectiveValue: extendedValue.optional() });
type Cell = z.infer<typeof cellSchema>;
type CellValue = string | number | boolean;
type SheetRow = [revisionId: string, schemaVersion: string, sourceReference: string, ...fields: CellValue[]];
const gridSchema = z.object({
  spreadsheetId: idSchema,
  sheets: z.array(
    z.object({
      properties: z.object({
        sheetId: z.int().nonnegative().default(0),
        sheetType: z.literal('GRID'),
        gridProperties: z.object({ rowCount: z.int().positive(), columnCount: z.int().positive() }),
      }),
      data: z
        .array(
          z.object({
            startRow: z.int().nonnegative().default(0),
            startColumn: z.int().nonnegative().default(0),
            rowData: z.array(z.object({ values: z.array(cellSchema).default([]) })).default([]),
          }),
        )
        .default([]),
    }),
  ),
});
const keyPageSchema = z.object({
  spreadsheetId: idSchema,
  valueRanges: z.tuple([
    z.object({
      dataFilters: z.tuple([
        z.object({
          gridRange: z.object({
            sheetId: z.int().nonnegative().default(0),
            startRowIndex: z.int().positive(),
            endRowIndex: z.int().positive(),
            startColumnIndex: z.literal(0).default(0),
            endColumnIndex: z.literal(1),
          }),
        }),
      ]),
      valueRange: z.object({
        majorDimension: z.literal('COLUMNS').default('COLUMNS'),
        values: z
          .array(z.array(z.union([z.string(), z.number(), z.boolean(), z.null()])))
          .max(1)
          .default([]),
      }),
    }),
  ]),
});

type KeyLocations = Map<string, number | 'duplicate' | undefined>;
type DeliveryResult = { reference: string } | { error: unknown };

type RenewSheetWriter = (waitMs?: number) => Promise<void>;

const fieldsMask =
  'spreadsheetId,sheets(properties(sheetId,sheetType,gridProperties(rowCount,columnCount)),data(startRow,startColumn,rowData(values(userEnteredValue,effectiveValue))))';

export interface GoogleSheetsDestinationOptions extends GoogleClientOptions {
  readonly spreadsheetId: string;
  readonly sheetId: number;
  /** Inclusive one-based last managed row. Row 1 contains the headers. */
  readonly lastRow: number;
  readonly fields: readonly { readonly header: string; readonly field: string }[];
}

export class GoogleSheetsDestination implements DocumentDestination {
  readonly id: string;
  private readonly sql: RegistryDatabase;
  private readonly google: GoogleClient;
  private readonly path: string;
  private readonly spreadsheetId: string;
  private readonly sheetId: number;
  private readonly lastRow: number;
  private readonly writerLeaseMs: number;
  private readonly headers: readonly string[];
  private readonly fields: readonly string[];
  private collecting?: { rows: SheetRow[]; results: Promise<DeliveryResult[]> };

  constructor(id: string, sql: RegistryDatabase, options: GoogleSheetsDestinationOptions) {
    const { spreadsheetId, sheetId, lastRow, fields } = options;
    if (
      !idSchema.safeParse(spreadsheetId).success ||
      !Number.isInteger(sheetId) ||
      sheetId < 0 ||
      sheetId > 2_147_483_647 ||
      !Number.isInteger(lastRow) ||
      lastRow < 2 ||
      lastRow > 10_000_000
    ) {
      throw new Error('Google Sheets requires a spreadsheet ID, numeric sheet ID and an inclusive last row.');
    }
    const headers = [...fixedHeaders, ...fields.map(({ header }) => header)];
    if (
      headers.some(header => !header.trim()) ||
      new Set(headers).size !== headers.length ||
      fields.some(({ field }) => !field)
    ) {
      throw new Error('Google Sheets requires distinct, nonempty headers and field names.');
    }
    this.id = id;
    this.sql = sql;
    this.spreadsheetId = spreadsheetId;
    this.path = `/v4/spreadsheets/${spreadsheetId}`;
    this.sheetId = sheetId;
    this.lastRow = lastRow;
    this.headers = headers;
    this.fields = fields.map(({ field }) => field);
    this.google = new GoogleClient('sheets', options);
    // Each request can fetch a credential twice and repeat that sequence after a 401.
    this.writerLeaseMs = 6 * (options.timeoutMs ?? googleRequestTimeoutMs) + 5_000;
  }

  async find(record: DestinationRecord): Promise<string | undefined> {
    const identity = { revisionId: record.revisionId, destinationId: this.id };
    const reserved = await findSheetRow(this.sql, identity);
    if (!reserved) return;
    const values = this.toRow(record);
    this.checkReservation(reserved, rowDigest(values));
    return withSheetWriter(this.sql, reserved, this.writerLeaseMs, async renew => {
      if (await this.isPublished(reserved.rowNumber, values, renew)) return this.reference(reserved.rowNumber);
    });
  }

  async deliver(record: DestinationRecord): Promise<string> {
    const values = this.toRow(record);
    // Join deliveries only until the SQL grant arrives. Never reuse a scan across leases.
    const batch = (this.collecting ??= this.startBatch());
    const index = batch.rows.push(values) - 1;
    if (batch.rows.length === 16) this.collecting = undefined;
    const result = (await batch.results)[index]!;
    if ('error' in result) throw result.error;
    return result.reference;
  }

  private startBatch() {
    const rows: SheetRow[] = [];
    const sheet = { spreadsheetId: this.spreadsheetId, sheetId: this.sheetId };
    const seal = () => {
      if (this.collecting?.rows === rows) this.collecting = undefined;
    };
    const results = withSheetWriter(this.sql, sheet, this.writerLeaseMs, async renew => {
      seal();
      const locations =
        rows.length > 1 && this.lastRow - 1 > inlineKeyRows
          ? await this.readKeyPages(
              rows.map(row => row[0]),
              renew,
            )
          : undefined;
      const outcomes: DeliveryResult[] = [];
      for (const row of rows) {
        try {
          outcomes.push({ reference: await this.publish(row, renew, locations) });
        } catch (error) {
          outcomes.push({ error });
        }
      }
      return outcomes;
    }).finally(seal);
    return { rows, results };
  }

  private async publish(values: SheetRow, renew: RenewSheetWriter, locations?: KeyLocations) {
    const valuesSha256 = rowDigest(values);
    const payload = { spreadsheetId: this.spreadsheetId, sheetId: this.sheetId, valuesSha256 };
    const reserved = await reserveSheetRow(
      this.sql,
      { revisionId: values[0], destinationId: this.id },
      payload,
      this.lastRow,
    );
    this.checkReservation(reserved, valuesSha256);
    const { rowNumber } = reserved;
    if (!(await this.isPublished(rowNumber, values, renew, locations))) {
      await renew();
      await this.google.json(`${this.path}/values:batchUpdateByDataFilter`, {
        json: {
          valueInputOption: 'RAW',
          data: [
            {
              dataFilter: this.filter(rowNumber - 1, rowNumber, values.length),
              majorDimension: 'ROWS',
              values: [values],
            },
          ],
        },
      });
      if (!(await this.isPublished(rowNumber, values, renew, false)))
        throw new DocumentIssue('destination_unavailable');
    }
    return this.reference(rowNumber);
  }

  private toRow(record: DestinationRecord): SheetRow {
    return [
      record.revisionId,
      record.schemaVersion,
      JSON.stringify({ fileId: record.source.fileId, sourceRevision: record.source.sourceRevision }),
      ...this.fields.map(field => toCell(Object.hasOwn(record.values, field) ? record.values[field] : undefined)),
    ];
  }

  private checkReservation(reserved: SheetRowReservation, valuesSha256: string) {
    if (
      reserved.spreadsheetId !== this.spreadsheetId ||
      reserved.sheetId !== this.sheetId ||
      reserved.valuesSha256 !== valuesSha256
    ) {
      throw new DocumentIssue('destination_conflict');
    }
    if (reserved.rowNumber > this.lastRow) throw new DocumentIssue('destination_unavailable');
  }

  private filter(startRowIndex: number, endRowIndex: number, endColumnIndex: number) {
    return { gridRange: { sheetId: this.sheetId, startRowIndex, endRowIndex, startColumnIndex: 0, endColumnIndex } };
  }

  private async isPublished(
    rowNumber: number,
    values: SheetRow,
    renew: RenewSheetWriter,
    searchKeys: KeyLocations | boolean = true,
  ): Promise<boolean> {
    const rowIndex = rowNumber - 1;
    const width = values.length;
    const inlineKeys = searchKeys && this.lastRow - 1 <= inlineKeyRows;
    const filters = [this.filter(0, 1, width), this.filter(rowIndex, rowIndex + 1, width)];
    if (inlineKeys) filters.push(this.filter(1, this.lastRow, 1));
    const rows = await this.readGrid(filters, width, renew);
    if (!this.headers.every((header, column) => matchesLiteral(rows.get(0)?.[column], header))) {
      throw new DocumentIssue('destination_conflict');
    }
    const row = rows.get(rowIndex) ?? [];
    const matches = values.every((value, column) => matchesLiteral(row[column], value));
    if (!matches && row.some(occupied)) throw new DocumentIssue('destination_conflict');
    if (inlineKeys) checkDuplicateKey(rows, rowIndex, values[0]);
    else if (searchKeys) {
      const locations = searchKeys === true ? await this.readKeyPages([values[0]], renew) : searchKeys;
      const location = locations.get(values[0]);
      if (location !== undefined && location !== rowIndex) throw new DocumentIssue('destination_conflict');
    }
    return matches;
  }

  private async readKeyPages(revisionIds: string[], renew: RenewSheetWriter) {
    const locations: KeyLocations = new Map(revisionIds.map(id => [id, undefined]));
    for (let start = 1; start < this.lastRow; start += keyRowsPerRead) {
      const end = Math.min(start + keyRowsPerRead, this.lastRow);
      await renew();
      const page = keyPageSchema.safeParse(
        await this.google.json(`${this.path}/values:batchGetByDataFilter`, {
          json: {
            dataFilters: [this.filter(start, end, 1)],
            majorDimension: 'COLUMNS',
            valueRenderOption: 'UNFORMATTED_VALUE',
          },
          renewSheetReadLease: renew,
        }),
      );
      if (!page.success || page.data.spreadsheetId !== this.spreadsheetId) {
        throw new DocumentIssue('destination_unavailable');
      }
      const [matched] = page.data.valueRanges;
      const { gridRange } = matched.dataFilters[0];
      const keys = matched.valueRange.values[0] ?? [];
      if (
        gridRange.sheetId !== this.sheetId ||
        gridRange.startRowIndex !== start ||
        gridRange.endRowIndex !== end ||
        keys.length > end - start
      ) {
        throw new DocumentIssue('destination_unavailable');
      }
      // Values omits trailing blanks. Interior cells retain their position within the requested range.
      for (const [offset, key] of keys.entries()) {
        if (typeof key === 'string' && locations.has(key)) {
          locations.set(key, locations.get(key) === undefined ? start + offset : 'duplicate');
        }
      }
    }
    return locations;
  }

  private async readGrid(
    dataFilters: ReturnType<GoogleSheetsDestination['filter']>[],
    width: number,
    renew: RenewSheetWriter,
  ) {
    await renew();
    const response = gridSchema.safeParse(
      await this.google.json(`${this.path}:getByDataFilter`, {
        params: new URLSearchParams({ fields: fieldsMask }),
        json: { includeGridData: true, dataFilters },
        renewSheetReadLease: renew,
      }),
    );
    if (!response.success || response.data.spreadsheetId !== this.spreadsheetId) {
      throw new DocumentIssue('destination_unavailable');
    }
    const sheet = response.data.sheets.find(sheet => sheet.properties.sheetId === this.sheetId);
    if (
      !sheet ||
      sheet.properties.gridProperties.rowCount < this.lastRow ||
      sheet.properties.gridProperties.columnCount < width
    ) {
      throw new DocumentIssue('destination_unavailable');
    }
    const actual = new Map<number, Cell[]>();
    for (const block of sheet.data) {
      for (const [offset, { values: cells }] of block.rowData.entries()) {
        const index = block.startRow + offset;
        const row = actual.get(index) ?? [];
        for (const [columnOffset, cell] of cells.entries()) row[block.startColumn + columnOffset] = cell;
        actual.set(index, row);
      }
    }
    return actual;
  }

  private reference(rowNumber: number) {
    return `https://docs.google.com/spreadsheets/d/${this.spreadsheetId}/edit#gid=${this.sheetId}&range=A${rowNumber}`;
  }
}

function checkDuplicateKey(rows: ReadonlyMap<number, Cell[]>, rowIndex: number, revisionId: string) {
  for (const [index, row] of rows) {
    const key = row[0];
    if (
      index !== rowIndex &&
      (key?.userEnteredValue?.stringValue === revisionId || key?.effectiveValue?.stringValue === revisionId)
    ) {
      throw new DocumentIssue('destination_conflict');
    }
  }
}

function toCell(value: JsonValue | undefined): CellValue {
  if (value === null || value === undefined) return '';
  if (typeof value === 'object') return JSON.stringify(sortKeys(value));
  return value;
}

function rowDigest(values: CellValue[]) {
  return createHash('sha256').update(JSON.stringify(values)).digest('hex');
}

function occupied(cell: Cell | undefined) {
  return Boolean(
    (cell?.userEnteredValue && Object.keys(cell.userEnteredValue).length) ||
    (cell?.effectiveValue && Object.keys(cell.effectiveValue).length),
  );
}

function matchesLiteral(cell: Cell | undefined, expected: CellValue): boolean {
  const value = cell?.userEnteredValue;
  if (expected === '') return value?.stringValue === '' || !occupied(cell);
  if (typeof expected === 'string') return value?.stringValue === expected;
  if (typeof expected === 'number') return value?.numberValue === expected;
  return value?.boolValue === expected;
}
