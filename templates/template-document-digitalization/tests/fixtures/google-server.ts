import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, verify } from 'node:crypto';
import { once } from 'node:events';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { buffer } from 'node:stream/consumers';

export const folderId = 'private-fixture-folder';
export const spreadsheetId = 'private-fixture-spreadsheet';
export const sheetId = 37;
export const driveConnection = 'c_fixture_drive';
export const sheetsConnection = 'c_fixture_sheets';
const connectHost = 'integrations.us.mastra.ai';
const tokenHost = 'oauth2.googleapis.com';
const driveHost = 'www.googleapis.com';
const sheetsHost = 'sheets.googleapis.com';
const serviceEmail = 'fixture-writer@fixtures.iam.gserviceaccount.com';
const platformKey = 'test-platform-secret';
const folderPath = '/drive/v3/files';
const sheetPath = `/v4/spreadsheets/${spreadsheetId}`;
const pageToken = 'opaque+second/page=';
const headers = ['revision_id', 'schema_version', 'source_reference', 'order_id', 'items'];
const serviceScopes = {
  drive: 'https://www.googleapis.com/auth/drive.readonly',
  sheets: 'https://www.googleapis.com/auth/spreadsheets',
} as const;

type Service = keyof typeof serviceScopes;
type Mode = 'local' | 'platform';
type Token = { id: number; service: Service; mode: Mode };
type Literal = string | boolean | number;
type Value = { stringValue: string } | { numberValue: number } | { boolValue: boolean } | { formulaValue: string };
interface Cell {
  userEnteredValue: Value;
  effectiveValue: Value;
}
interface Range {
  sheetId: number;
  startRowIndex: number;
  endRowIndex: number;
  startColumnIndex: number;
  endColumnIndex: number;
}
interface Write {
  valueInputOption: 'RAW' | 'USER_ENTERED';
  data: { dataFilter: { gridRange: Range }; majorDimension: 'ROWS'; values: Literal[][] }[];
}
interface DriveMetadata {
  modifiedTime?: string;
  id: string;
  headRevisionId: string;
  mimeType: string;
  parents: string[];
  trashed: boolean;
  size: string;
  sha256Checksum: string;
  capabilities: { canDownload: boolean };
}
interface DriveFile {
  metadata: DriveMetadata;
  bytes: Buffer;
  metadataAfterMedia?: Partial<DriveMetadata>;
}

export function driveFile(id: string, bytes: Buffer, metadata: Partial<DriveMetadata> = {}): DriveFile {
  return {
    bytes,
    metadata: {
      id,
      headRevisionId: `head-${id}`,
      mimeType: 'application/pdf',
      parents: [folderId],
      trashed: false,
      size: String(bytes.length),
      sha256Checksum: createHash('sha256').update(bytes).digest('hex'),
      capabilities: { canDownload: true },
      ...metadata,
    },
  };
}

function literal(value: Literal): Value {
  if (typeof value === 'string') return { stringValue: value };
  if (typeof value === 'number') return { numberValue: value };
  return { boolValue: value };
}

export async function startGoogle(lastRow = 12) {
  const signingKey = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const localEnv = {
    DOCUMENT_GOOGLE_SERVICE_ACCOUNT_JSON: JSON.stringify({
      type: 'service_account',
      client_email: serviceEmail,
      private_key: signingKey.privateKey.export({ type: 'pkcs8', format: 'pem' }),
      private_key_id: 'fixture-key',
      token_uri: 'https://unused-fixture-origin.invalid/token',
    }),
  };
  const platformEnv = {
    ...localEnv,
    MASTRA_PLATFORM_REGION: 'us',
    MASTRA_PLATFORM_SECRET_KEY: platformKey,
    MASTRA_PROJECT_ID: 'fixture-project',
  };
  const replies = {
    folderAllowed: true,
    undated: false,
    sheetId,
    connectionAllowed: true,
    throttleNextList: false,
    incompleteNextList: false,
    incompleteSecondPage: false,
    expireNextConnectCredential: false,
    rejectNextMediaToken: false,
    rejectNextMediaFile: new Set<string>(),
    pages: [] as DriveFile[][],
  };
  const calls = {
    credentials: [] as Token[],
    pages: [] as { continuation: string | null; mode: Mode; since?: string }[],
    media: [] as { fileId: string; tokenId: number; status: number; mode: Mode }[],
    writes: [] as Write[],
    gridResponseBytes: [] as number[],
    sheetReads: [] as { ranges: Range[]; status: number }[],
  };
  const allTokens = new Map<string, Token>();
  const sheet = Array.from({ length: lastRow }, () => new Array<Cell | undefined>(headers.length));
  sheet[0] = headers.map(value => ({ userEnteredValue: literal(value), effectiveValue: literal(value) }));
  const downloaded = new Set<string>();
  const mediaPauses = new Map<string, Promise<void>>();
  const errors: unknown[] = [];
  const unexpectedHosts: string[] = [];
  let holdWrite: ((write: { apply(): void; drop(): void }) => void) | undefined;
  let holdKeyPage: (() => Promise<void>) | undefined;
  let remainingReads: number | undefined;
  const server = createServer((request, response) => {
    void dispatch(request, response).catch(error => {
      errors.push(error);
      if (!response.headersSent) reply(response, 500, { error: 'fixture request assertion' });
      else response.destroy();
    });
  });

  function issue(mode: Mode, service: Service) {
    const id = calls.credentials.length + 1;
    const token = { id, mode, service };
    const value = `fixture-google-${id}`;
    allTokens.set(`Bearer ${value}`, token);
    calls.credentials.push(token);
    return value;
  }

  function authorize(request: IncomingMessage, service: Service) {
    const token = allTokens.get(request.headers.authorization ?? '');
    assert.equal(token?.service, service, `authenticated ${service} request`);
    return token!;
  }

  async function dispatch(request: IncomingMessage, response: ServerResponse) {
    const url = new URL(request.url!, 'http://127.0.0.1');
    const { pathname, searchParams } = url;
    const host = request.headers['x-fixture-provider'];
    const body = await buffer(request);
    if (host === tokenHost) {
      assert.equal(`${request.method} ${pathname}`, 'POST /token');
      const form = new URLSearchParams(body.toString('utf8'));
      assert.equal(form.get('grant_type'), 'urn:ietf:params:oauth:grant-type:jwt-bearer');
      const [header, payload, signature] = form.get('assertion')!.split('.');
      assert.equal(JSON.parse(Buffer.from(header!, 'base64url').toString('utf8')).alg, 'RS256');
      assert.ok(
        verify(
          'RSA-SHA256',
          Buffer.from(`${header}.${payload}`),
          signingKey.publicKey,
          Buffer.from(signature!, 'base64url'),
        ),
      );
      const claims = JSON.parse(Buffer.from(payload!, 'base64url').toString('utf8'));
      assert.equal(claims.iss, serviceEmail);
      assert.equal(claims.aud, `https://${tokenHost}/token`);
      const service = claims.scope === serviceScopes.drive ? 'drive' : 'sheets';
      assert.equal(claims.scope, serviceScopes[service]);
      reply(response, 200, { access_token: issue('local', service), token_type: 'Bearer', expires_in: 3600 });
      return;
    }
    if (host === connectHost) {
      assert.equal(request.method, 'GET');
      assert.equal(request.headers.authorization, `Bearer ${platformKey}`);
      assert.equal(request.headers['x-mastra-project-id'], 'fixture-project');
      const service = pathname === `/v2/connections/${driveConnection}/credentials` ? 'drive' : 'sheets';
      assert.equal(pathname, `/v2/connections/${service === 'drive' ? driveConnection : sheetsConnection}/credentials`);
      if (!replies.connectionAllowed) {
        reply(response, 404, { detail: 'private-connect-diagnostic' });
        return;
      }
      const lifetime = replies.expireNextConnectCredential ? -60_000 : 3_600_000;
      replies.expireNextConnectCredential = false;
      reply(response, 200, {
        type: 'oauth2',
        accessToken: issue('platform', service),
        expiresAt: replies.undated ? null : new Date(Date.now() + lifetime).toISOString(),
      });
      return;
    }
    if (host === driveHost) {
      const token = authorize(request, 'drive');
      assert.equal(request.method, 'GET');
      assert.equal(body.length, 0);
      if (pathname === `${folderPath}/${folderId}` || pathname === `${folderPath}/root`) {
        if (!replies.folderAllowed) reply(response, 404, { error: { message: 'private-drive-diagnostic' } });
        else reply(response, 200, { id: folderId, mimeType: 'application/vnd.google-apps.folder', trashed: false });
        return;
      }
      if (pathname === folderPath) {
        const query = searchParams.get('q')!;
        const since = query.match(/ and modifiedTime >= '([^']+)'$/)?.[1];
        assert.equal(
          query,
          `'${folderId}' in parents and trashed = false` + (since ? ` and modifiedTime >= '${since}'` : ''),
        );
        const continuation = searchParams.get('pageToken');
        assert.ok(continuation === null || continuation === pageToken);
        calls.pages.push({ continuation, mode: token.mode, since });
        if (replies.throttleNextList) {
          replies.throttleNextList = false;
          response.setHeader('Retry-After', '0');
          reply(response, 429, { error: { message: 'private-rate-limit-diagnostic' } });
          return;
        }
        if (replies.incompleteNextList || (continuation && replies.incompleteSecondPage)) {
          replies.incompleteNextList = false;
          reply(response, 200, { incompleteSearch: true, files: replies.pages[0]?.map(({ metadata }) => metadata) });
          return;
        }
        const next = continuation === null && replies.pages.length > 1;
        reply(response, 200, {
          files:
            replies.pages[continuation === null ? 0 : 1]
              ?.map(({ metadata }) => metadata)
              .filter(file => !since || !file.modifiedTime || file.modifiedTime >= since) ?? [],
          ...(next && { nextPageToken: pageToken }),
        });
        return;
      }
      const fileId = pathname.slice(folderPath.length + 1);
      const file = replies.pages.flat().find(file => file.metadata.id === fileId);
      assert.ok(pathname.startsWith(`${folderPath}/`) && file, 'requested a known Drive file');
      if (searchParams.get('alt') === 'media') {
        const status = replies.rejectNextMediaToken ? 401 : replies.rejectNextMediaFile.has(fileId) ? 403 : 200;
        replies.rejectNextMediaToken = false;
        calls.media.push({ fileId, tokenId: token.id, mode: token.mode, status });
        await mediaPauses.get(fileId);
        if (status !== 200) reply(response, status, { error: { message: 'private-media-diagnostic' } });
        else {
          downloaded.add(fileId);
          response.writeHead(200, { 'Content-Type': file.metadata.mimeType }).end(file.bytes);
        }
        return;
      }
      reply(response, 200, {
        ...file.metadata,
        ...(downloaded.has(fileId) && file.metadataAfterMedia),
      });
      return;
    }
    assert.equal(host, sheetsHost);
    authorize(request, 'sheets');
    if (request.method === 'GET' && pathname === sheetPath) {
      const match = /^'Orders'!A(\d+):E(\d+)$/.exec(searchParams.get('ranges') ?? '');
      assert.ok(match);
      const startRow = Number(match[1]) - 1;
      const end = Number(match[2]);
      assert.ok(end - startRow <= 1000 && end <= lastRow);
      const rowData = sheet.slice(startRow, end).map(row => ({ values: Array.from(row, cell => cell ?? {}) }));
      reply(response, 200, {
        spreadsheetId,
        sheets: [
          {
            properties: {
              title: 'Orders',
              sheetId: replies.sheetId || undefined,
              gridProperties: { rowCount: lastRow },
            },
            data: [{ startRow, rowData }],
          },
        ],
      });
      return;
    }
    assert.equal(request.method, 'POST');
    const payload = JSON.parse(body.toString('utf8'));
    if ([`${sheetPath}:getByDataFilter`, `${sheetPath}/values:batchGetByDataFilter`].includes(pathname)) {
      const ranges = (payload.dataFilters as { gridRange: Range }[]).map(filter => filter.gridRange);
      const status = remainingReads === 0 ? 429 : 200;
      calls.sheetReads.push({ ranges, status });
      if (status === 429) {
        remainingReads = 60;
        response.setHeader('Retry-After', '0');
        reply(response, 429, { error: 'read quota exceeded' });
        return;
      }
      if (remainingReads !== undefined) remainingReads--;
      if (ranges.some(range => range.startRowIndex > 1 && range.endColumnIndex === 1)) await holdKeyPage?.();
      if (pathname.endsWith('/values:batchGetByDataFilter')) {
        assert.equal(payload.majorDimension, 'COLUMNS');
        assert.equal(payload.valueRenderOption, 'UNFORMATTED_VALUE');
        const valueRanges = ranges.map(range => {
          checkRange(range);
          assert.equal(range.startColumnIndex, 0);
          assert.equal(range.endColumnIndex, 1);
          const values = sheet.slice(range.startRowIndex, range.endRowIndex).map(row => {
            const value = row[0]?.effectiveValue;
            if (value && 'stringValue' in value) return value.stringValue;
            if (value && 'numberValue' in value) return value.numberValue;
            if (value && 'boolValue' in value) return value.boolValue;
            return '';
          });
          while (values.at(-1) === '') values.pop();
          return {
            dataFilters: [{ gridRange: range }],
            valueRange: {
              range: `Private!A${range.startRowIndex + 1}:A${range.endRowIndex}`,
              majorDimension: 'COLUMNS',
              ...(values.length && { values: [values] }),
            },
          };
        });
        calls.gridResponseBytes.push(reply(response, 200, { spreadsheetId, valueRanges }));
        return;
      }
      const data = ranges.map(range => {
        checkRange(range);
        return {
          startRow: range.startRowIndex,
          startColumn: range.startColumnIndex,
          rowData: sheet.slice(range.startRowIndex, range.endRowIndex).map(row => ({
            values: Array.from(row.slice(range.startColumnIndex, range.endColumnIndex), cell => cell ?? {}),
          })),
        };
      });
      const grid = {
        spreadsheetId,
        sheets: [
          {
            properties: {
              sheetId: replies.sheetId || undefined,
              sheetType: 'GRID',
              gridProperties: { rowCount: lastRow, columnCount: headers.length },
            },
            data,
          },
        ],
      };
      calls.gridResponseBytes.push(reply(response, 200, grid));
      return;
    }
    assert.equal(pathname, `${sheetPath}/values:batchUpdateByDataFilter`);
    const write = payload as Write;
    calls.writes.push(write);
    const apply = () => {
      for (const {
        dataFilter: { gridRange: range },
        values,
      } of write.data) {
        checkRange(range);
        assert.equal(values.length, range.endRowIndex - range.startRowIndex);
        for (const [offset, valuesInRow] of values.entries()) {
          assert.equal(valuesInRow.length, range.endColumnIndex - range.startColumnIndex);
          for (const [column, value] of valuesInRow.entries()) {
            const entered =
              write.valueInputOption === 'USER_ENTERED' && typeof value === 'string' && value.startsWith('=')
                ? { formulaValue: value }
                : literal(value);
            sheet[range.startRowIndex + offset]![range.startColumnIndex + column] = {
              userEnteredValue: entered,
              effectiveValue: entered,
            };
          }
        }
      }
    };
    if (holdWrite) {
      const signal = holdWrite;
      holdWrite = undefined;
      signal({ apply, drop: () => response.destroy() });
      return;
    }
    apply();
    reply(response, 200, { spreadsheetId });
  }

  function checkRange(range: Range) {
    assert.equal(range.sheetId, replies.sheetId);
    assert.ok(range.startRowIndex >= 0 && range.endRowIndex <= lastRow && range.endRowIndex > range.startRowIndex);
    assert.ok(range.startColumnIndex >= 0 && range.endColumnIndex <= headers.length);
  }

  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const base = `http://127.0.0.1:${address.port}`;
  const transport: typeof globalThis.fetch = (input, init) => {
    const original = new URL(input instanceof Request ? input.url : input);
    if (
      original.protocol !== 'https:' ||
      ![connectHost, tokenHost, driveHost, sheetsHost].includes(original.hostname)
    ) {
      unexpectedHosts.push(original.origin);
      throw new Error('Unexpected fixture provider origin.');
    }
    const forwarded = new Headers(init?.headers);
    forwarded.set('x-fixture-provider', original.hostname);
    return fetch(new URL(original.pathname + original.search, base), { ...init, headers: forwarded });
  };
  return {
    localEnv,
    platformEnv,
    transport,
    replies,
    calls,
    limitSheetReads(remaining: number) {
      remainingReads = remaining;
    },
    holdMedia(fileId: string) {
      assert.ok(!mediaPauses.has(fileId));
      const pause = holdResponse();
      mediaPauses.set(fileId, pause.wait);
      return () => {
        mediaPauses.delete(fileId);
        pause.release();
      };
    },
    holdLaterKeyPage() {
      assert.equal(holdKeyPage, undefined);
      const pause = holdResponse();
      let waiting = false;
      holdKeyPage = () => {
        waiting = true;
        return pause.wait;
      };
      return {
        waiting: () => waiting,
        release() {
          holdKeyPage = undefined;
          pause.release();
        },
      };
    },
    holdNextWrite() {
      assert.equal(holdWrite, undefined);
      return new Promise<{ apply(): void; drop(): void }>(resolve => {
        holdWrite = resolve;
      });
    },
    row(row: number) {
      return structuredClone(sheet[row - 1]);
    },
    cell(row: number, column: number, userEnteredValue: Value, effectiveValue = userEnteredValue) {
      sheet[row - 1]![column - 1] = { userEnteredValue, effectiveValue };
    },
    clearCell(row: number, column: number) {
      sheet[row - 1]![column - 1] = undefined;
    },
    keyRows(key: string) {
      return sheet.flatMap((row, index) => {
        const value = row[0]?.effectiveValue;
        return value && 'stringValue' in value && value.stringValue === key ? [index + 1] : [];
      });
    },
    async close() {
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) => server.close(error => (error ? reject(error) : resolve())));
      assert.deepEqual(unexpectedHosts, []);
      assert.deepEqual(errors, []);
    },
  };
}

function reply(response: ServerResponse, status: number, payload: unknown) {
  const encoded = JSON.stringify(payload);
  response.writeHead(status, { 'Content-Type': 'application/json' }).end(encoded);
  return Buffer.byteLength(encoded);
}

function holdResponse() {
  let release = () => {};
  const wait = new Promise<void>(resolve => {
    release = resolve;
  });
  return { wait, release };
}
