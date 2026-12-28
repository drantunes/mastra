import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { z } from 'zod';
import { readSheetRows } from '../scripts/live-evidence.ts';
import { GoogleClient } from '../src/mastra/google/client.ts';
import { DocumentIssue } from '../src/core/issues.ts';
import { GoogleSheetsDestination } from '../src/mastra/destinations/google-sheets.ts';
import { openDatabase } from '../src/mastra/storage/database.ts';
import { migrateRegistry } from '../src/mastra/storage/migrations.ts';
import { findSheetRow, reserveSheetRow, withSheetWriter } from '../src/mastra/storage/sheet-rows.ts';
import { GoogleDriveSource } from '../src/mastra/sources/google-drive.ts';
import { SqlDocumentRegistry, type RevisionClaim, type RevisionIdentity } from '../src/mastra/storage/registry.ts';
import type { RegistryDatabase } from '../src/mastra/storage/sql.ts';
import { testDatabaseDrivers } from './fixtures/database.ts';
import { driveConnection, driveFile, folderId, sheetId, spreadsheetId, startGoogle } from './fixtures/google-server.ts';
import { identity, localSource, openIntake, pdf, until } from './fixtures/intake-runtime.ts';
import { extraction, startReducto } from './fixtures/reducto-server.ts';

process.env.MASTRA_TELEMETRY_DISABLED = '1';

const driveSourceId = 'private-drive';
const sheetsDestinationId = 'reviewed-orders';
const literalOrder = '=SUM(2,3)';
const items = [{ sku: 'sprocket', quantity: 3 }];
const values = { orderId: literalOrder, items };
const schema = z.object({ orderId: z.string(), items: z.array(z.object({ sku: z.string(), quantity: z.number() })) });
const sheetFields = [
  { header: 'order_id', field: 'orderId' },
  { header: 'items', field: 'items' },
];

type Intake = Awaited<ReturnType<typeof openIntake>>;
type Google = Awaited<ReturnType<typeof startGoogle>>;
type Reducto = Awaited<ReturnType<typeof startReducto>>;
type DriveFile = ReturnType<typeof driveFile>;

async function proof(
  t: TestContext,
  run: (context: { root: string; env: NodeJS.ProcessEnv; google: Google; reducto: Reducto }) => Promise<void>,
  lastRow?: number,
) {
  await testDatabaseDrivers(t, async (directory, env) => {
    const root = join(directory, 'input');
    await mkdir(root);
    const google = await startGoogle(lastRow);
    try {
      const reducto = await startReducto((call, calls) => {
        if (call.path === '/extract') return extraction(`job-${calls.length}`, values);
      });
      try {
        await run({ root, env, google, reducto });
      } finally {
        await reducto.close();
      }
    } finally {
      await google.close();
    }
  });
}

function driveIdentity(file: DriveFile, pipelineId: string) {
  return identity(
    { fileId: file.metadata.id, sourceRevision: file.metadata.headRevisionId },
    { pipelineId, sourceId: driveSourceId },
  );
}

function openDriveApp(
  context: { root: string; env: NodeJS.ProcessEnv; google: Google; reducto: Reducto },
  mode: 'local' | 'platform',
  profileId: string,
  limit = 8,
  now?: () => number,
) {
  const { root, env, google, reducto } = context;
  return openIntake({
    root,
    env,
    baseURL: reducto.baseURL,
    profileId,
    now,
    cron: '0 0 1 1 *',
    schema,
    limit,
    source: new GoogleDriveSource(driveSourceId, {
      folderId,
      connectionId: driveConnection,
      env: mode === 'local' ? google.localEnv : google.platformEnv,
      fetch: google.transport,
      pageSize: 6,
    }),
  });
}

async function awaitRevision(
  app: Intake,
  key: RevisionIdentity,
  status: RevisionClaim['status'],
  native: 'success' | 'suspended',
  code?: string,
) {
  return until(
    async () => {
      const row = await app.registry.findRevision(key);
      if (!row || row.status !== status || (code && row.issueCode !== code)) return;
      const run = await app.worker.getWorkflowRunById(row.runId);
      if (run?.status !== native) return;
      const store = await app.database.storage.getStore('workflows');
      assert.ok(store);
      if ((await store.getRunOwnership({ runId: row.runId }))?.live) return;
      return { row, run };
    },
    `revision ${key.fileId} in ${status} / ${native}${code ? ` with ${code}` : ''}`,
  );
}

function paidPaths(reducto: Reducto) {
  return reducto.calls.map(call => call.path);
}

function revisions(sql: RegistryDatabase, profile: string) {
  return sql.query<{ fileId: string; sourceRevision: string; status: string }>(
    `SELECT file_id AS "fileId", source_revision AS "sourceRevision", status FROM document_revisions
     WHERE pipeline_id = $1 ORDER BY file_id`,
    [profile],
  );
}

function sheetReservations(sql: RegistryDatabase) {
  return sql.query<{
    revisionId: string;
    spreadsheetId: string;
    sheetId: number;
    rowNumber: number;
    valuesSha256: string;
  }>(
    `SELECT revision_id AS "revisionId", spreadsheet_id AS "spreadsheetId", sheet_id AS "sheetId",
      row_number AS "rowNumber", values_sha256 AS "valuesSha256" FROM document_sheet_rows ORDER BY row_number`,
  );
}

function resultValues(row: RevisionClaim) {
  return [
    row.id,
    row.schemaVersion,
    JSON.stringify({ fileId: row.fileId, sourceRevision: row.sourceRevision }),
    literalOrder,
    '[{"quantity":3,"sku":"sprocket"}]',
  ];
}

test('live evidence rejects duplicate and stray cells beyond the delivery range', async t => {
  const google = await startGoogle(1006);
  t.after(() => google.close());
  google.replies.sheetId = 0;
  const client = new GoogleClient('sheets', { env: google.localEnv, fetch: google.transport });
  const target = { spreadsheetId, sheetId: 0, worksheet: 'Orders', lastRow: 4, fields: ['order_id', 'items'] };
  for (const row of [2, 3, 4]) google.cell(row, 1, { stringValue: 'id-' + row });
  assert.equal((await readSheetRows(target, client)).length, 4);
  for (const [row, column] of [
    [5, 1],
    [1006, 5],
  ]) {
    google.cell(row, column, { stringValue: 'id-2' });
    await assert.rejects(readSheetRows(target, client), { code: 'sheet_data_beyond_last_row' });
    google.clearCell(row, column);
  }
});

test('Drive root uses its canonical parent and reuses undated credentials until a 401', async t => {
  const google = await startGoogle();
  t.after(() => google.close());
  const file = driveFile('file', pdf('root'));
  google.replies.pages = [[file]];
  google.replies.undated = true;
  const source = () =>
    new GoogleDriveSource(driveSourceId, {
      folderId: 'root',
      connectionId: driveConnection,
      env: google.platformEnv,
      fetch: google.transport,
    });
  const drive = source();
  const [revision] = (await drive.listPage()).revisions;
  const limits = { maxBytes: 1000, maxConcurrentRuns: 1 };
  assert.deepEqual((await drive.download(revision, limits)).bytes, file.bytes);
  assert.equal(google.calls.credentials.length, 1);
  google.replies.rejectNextMediaToken = true;
  await drive.download(revision, limits);
  assert.equal(google.calls.credentials.length, 2);
  file.metadataAfterMedia = { parents: ['other'] };
  await assert.rejects(source().download(revision, limits), { code: 'source_changed' });
});

test('reads_private_paginated_drive_in_both_modes', async t => {
  await proof(t, async context => {
    const { google, reducto } = context;
    const first = driveFile('active-first', pdf('first private Drive document'));
    const second = driveFile('active-second', pdf('second private Drive document'));
    google.replies.pages = [
      [
        first,
        driveFile('trashed', pdf('trashed'), { trashed: true }),
        driveFile('other-parent', pdf('other parent'), { parents: ['other-private-folder'] }),
        driveFile('native', pdf('native'), { mimeType: 'application/vnd.google-apps.document' }),
      ],
      [
        driveFile('oversize', pdf('oversize'), { size: '1001' }),
        driveFile('no-revision', pdf('missing binary revision'), { headRevisionId: '' }),
        driveFile('shortcut', pdf('shortcut'), { mimeType: 'application/vnd.google-apps.shortcut' }),
        second,
      ],
    ];

    for (const mode of ['local', 'platform'] as const) {
      const profile = `${mode}-drive`;
      const app = await openDriveApp(context, mode, profile);
      try {
        const paidBefore = reducto.calls.length;
        google.replies.rejectNextMediaToken = true;
        if (mode === 'platform') google.replies.expireNextConnectCredential = true;
        google.replies.throttleNextList = true;
        assert.deepEqual(await app.scan(), { scanned: 2, queued: 2, skipped: 0, failed: 0 });
        await Promise.all(
          [first, second].map(file => awaitRevision(app, driveIdentity(file, profile), 'completed', 'success')),
        );

        assert.deepEqual(
          await revisions(app.database.registry, profile),
          [first, second].map(({ metadata }) => ({
            fileId: metadata.id,
            sourceRevision: metadata.headRevisionId,
            status: 'completed',
          })),
        );
        const pages = google.calls.pages.filter(page => page.mode === mode);
        assert.equal(pages.length, 3);
        assert.deepEqual(
          pages.slice(0, 2).map(page => page.continuation),
          [null, null],
        );
        assert.ok(pages[2]?.continuation);
        const media = google.calls.media.filter(call => call.mode === mode);
        const rejected = media.find(call => call.status === 401);
        assert.ok(rejected);
        const renewed = media.find(call => call.fileId === rejected.fileId && call.status === 200);
        assert.ok(renewed && renewed.tokenId !== rejected.tokenId);
        assert.deepEqual(
          media
            .filter(call => call.status === 200)
            .map(call => call.fileId)
            .sort(),
          [first.metadata.id, second.metadata.id],
        );
        const credentials = google.calls.credentials.filter(token => token.mode === mode);
        assert.ok(credentials.length >= (mode === 'platform' ? 3 : 2));
        if (mode === 'platform') assert.ok(media.every(call => call.tokenId !== credentials[0]!.id));
        const uploads = reducto.calls.slice(paidBefore).filter(call => call.path === '/upload');
        assert.equal(uploads.length, 2);
        for (const file of [first, second]) {
          assert.equal(uploads.filter(call => call.body.includes(file.bytes)).length, 1);
        }
      } finally {
        await app.close();
      }
    }
  });
});

test('preserves_private_access_on_denial', async t => {
  await proof(t, async context => {
    const { google, reducto } = context;
    const privateFile = driveFile('protected-doc', pdf('private before and after grant restoration'));
    const profile = 'private-grant';
    const key = driveIdentity(privateFile, profile);
    google.replies.pages = [[privateFile]];
    google.replies.connectionAllowed = false;
    const app = await openDriveApp(context, 'platform', profile);
    try {
      const denied = {
        scanned: 0,
        queued: 0,
        skipped: 0,
        failed: 1,
        issues: [{ pipelineId: profile, code: 'source_access_unavailable' }],
      };
      assert.deepEqual(await app.scan(), denied);
      google.replies.connectionAllowed = true;
      google.replies.folderAllowed = false;
      assert.deepEqual(await app.scan(), denied);
      assert.deepEqual(await revisions(app.database.registry, profile), []);
      assert.deepEqual(google.calls.pages, []);
      assert.deepEqual(paidPaths(reducto), []);

      google.replies.folderAllowed = true;
      google.replies.incompleteNextList = true;
      assert.deepEqual(await app.scan(), {
        ...denied,
        issues: [{ pipelineId: profile, code: 'source_retry_pending' }],
      });
      assert.deepEqual(await revisions(app.database.registry, profile), []);
      google.replies.rejectNextMediaFile.add(privateFile.metadata.id);
      assert.equal((await app.scan()).queued, 1);
      const { row: claim, run } = await awaitRevision(app, key, 'processing', 'suspended', 'source_access_unavailable');
      const suspended = run.steps?.['extract-claimed-revision'];
      assert.ok(suspended && !Array.isArray(suspended));
      assert.deepEqual(suspended.suspendPayload, {
        revisionId: claim.id,
        reason: 'source_access_unavailable',
      });
      assert.equal(claim.holdsCapacity, 0);
      assert.equal(await app.registry.getAttempt(claim.id), undefined);
      assert.deepEqual(paidPaths(reducto), []);
      assert.equal(google.calls.media.at(-1)?.status, 403);
      assert.ok(google.calls.credentials.every(token => token.mode === 'platform'));
      assert.doesNotMatch(JSON.stringify(run), /private-(?:connect|drive|media)-diagnostic|fixture-google-/);

      google.replies.rejectNextMediaFile.delete(privateFile.metadata.id);
      google.replies.folderAllowed = false;
      const recoveredWithoutListing = await app.scan();
      assert.equal(recoveredWithoutListing.failed, 1);
      assert.equal(recoveredWithoutListing.scanned, 0);
      assert.equal(recoveredWithoutListing.queued, 1);
      const { row: recovered } = await awaitRevision(app, key, 'completed', 'success');
      assert.equal(recovered.id, claim.id);
      assert.equal(recovered.runId, claim.runId);
      assert.ok(recovered.leaseVersion > claim.leaseVersion);
      assert.equal(recovered.issueCode, null);
      assert.deepEqual(paidPaths(reducto), ['/upload', '/extract']);
      assert.ok(reducto.calls[0]?.body.includes(privateFile.bytes));

      google.replies.folderAllowed = true;
      const moved = driveFile('moved-after-download', pdf('moved before extraction'));
      moved.metadataAfterMedia = { parents: ['different-folder'] };
      const changed = driveFile('changed-after-download', pdf('new binary revision before extraction'));
      changed.metadataAfterMedia = { headRevisionId: 'different-head' };
      const badChecksum = driveFile('wrong-checksum', pdf('valid signature, invalid checksum'), {
        sha256Checksum: '0'.repeat(64),
      });
      const badSignature = driveFile('wrong-signature', Buffer.from('not a PDF, even with the expected checksum'));
      const oversizedStream = driveFile('overlong-stream', pdf('longer than the reported metadata length'), {
        size: '8',
      });
      const shiftedSize = driveFile('size-changed-after-download', pdf('reported size changed after media'));
      shiftedSize.metadataAfterMedia = { size: String(shiftedSize.bytes.length + 1) };
      const shiftedType = driveFile('type-changed-after-download', pdf('reported type changed after media'));
      shiftedType.metadataAfterMedia = { mimeType: 'image/png' };
      const shortStream = driveFile('short-stream', pdf('shorter than listed metadata'));
      shortStream.metadata.size = String(shortStream.bytes.length + 1);
      const mediaFailures = [
        [moved, 'source_changed'],
        [changed, 'source_changed'],
        [badChecksum, 'source_changed'],
        [badSignature, 'source_unsupported_mime'],
        [oversizedStream, 'source_changed'],
        [shiftedSize, 'source_changed'],
        [shiftedType, 'source_changed'],
        [shortStream, 'source_changed'],
      ] as const;
      google.replies.pages = [[...mediaFailures.map(([file]) => file)]];
      assert.equal((await app.scan()).queued, mediaFailures.length);
      const failed = await Promise.all(
        mediaFailures.map(([file, code]) =>
          awaitRevision(app, driveIdentity(file, profile), 'failed', 'success', code),
        ),
      );
      for (const { row } of failed) assert.equal(await app.registry.getAttempt(row.id), undefined);
      assert.deepEqual(paidPaths(reducto), ['/upload', '/extract']);
      assert.ok(google.calls.credentials.every(token => token.mode === 'platform'));
    } finally {
      await app.close();
    }
    const profileWithOneSlot = 'private-one-slot';
    const blocked = driveFile('blocked-slot', pdf('private file with an unresolved grant'));
    const fresh = driveFile('fresh-slot', pdf('readable file arriving alongside a denied revision'));
    const blockedKey = driveIdentity(blocked, profileWithOneSlot);
    const freshKey = driveIdentity(fresh, profileWithOneSlot);
    google.replies.pages = [[blocked]];
    google.replies.rejectNextMediaFile.add(blocked.metadata.id);
    const oneSlot = await openDriveApp(context, 'platform', profileWithOneSlot, 1);
    let originalWorkerClosed = false;
    try {
      const paidBefore = reducto.calls.length;
      assert.equal((await oneSlot.scan()).queued, 1);
      const { row: original } = await awaitRevision(
        oneSlot,
        blockedKey,
        'processing',
        'suspended',
        'source_access_unavailable',
      );
      google.replies.pages = [[blocked, fresh]];
      const releaseBlocked = google.holdMedia(blocked.metadata.id);
      const releaseFresh = google.holdMedia(fresh.metadata.id);
      try {
        assert.equal((await oneSlot.scan()).queued, 1);
        assert.ok(
          await oneSlot.registry.findRevision(freshKey),
          'fresh input can take the only slot during a slow denial',
        );
        assert.equal((await oneSlot.registry.getRevision(original.id))?.leaseVersion, original.leaseVersion);
      } finally {
        releaseBlocked();
        releaseFresh();
      }
      await awaitRevision(oneSlot, freshKey, 'completed', 'success');
      assert.equal(await oneSlot.registry.getAttempt(original.id), undefined);
      assert.deepEqual(paidPaths(reducto).slice(paidBefore), ['/upload', '/extract']);
      assert.ok(reducto.calls[paidBefore]?.body.includes(fresh.bytes));

      const nextFresh = driveFile('second-fresh-slot', pdf('fresh file at the next scan'));
      const nextFreshKey = driveIdentity(nextFresh, profileWithOneSlot);
      google.replies.pages = [[blocked, fresh, nextFresh]];
      const releaseRetry = google.holdMedia(blocked.metadata.id);
      const releaseNextFresh = google.holdMedia(nextFresh.metadata.id);
      try {
        assert.equal((await oneSlot.scan()).queued, 1);
        assert.equal(
          await oneSlot.registry.findRevision(nextFreshKey),
          undefined,
          'the denied run gets a bounded retry turn',
        );
      } finally {
        releaseRetry();
        releaseNextFresh();
      }
      await until(async () => {
        const row = await oneSlot.registry.getRevision(original.id);
        return row && row.holdsCapacity === 0 && row.leaseVersion > original.leaseVersion ? true : undefined;
      }, 'the denied run to release its retry slot');
      const { row: deniedAgain } = await awaitRevision(
        oneSlot,
        blockedKey,
        'processing',
        'suspended',
        'source_access_unavailable',
      );
      assert.ok(deniedAgain.leaseVersion > original.leaseVersion);
      assert.equal(await oneSlot.registry.getAttempt(original.id), undefined);

      const thirdFresh = driveFile('third-fresh-slot', pdf('another readable file while access is denied'));
      google.replies.pages = [[blocked, fresh, nextFresh, thirdFresh]];
      const releaseSecondFreshTurn = google.holdMedia(nextFresh.metadata.id);
      try {
        assert.equal((await oneSlot.scan()).queued, 1);
        assert.ok(
          await oneSlot.registry.findRevision(nextFreshKey),
          'repeated denials leave a turn for the next fresh file',
        );
      } finally {
        releaseSecondFreshTurn();
      }
      await awaitRevision(oneSlot, nextFreshKey, 'completed', 'success');

      google.replies.rejectNextMediaFile.delete(blocked.metadata.id);
      await oneSlot.close();
      originalWorkerClosed = true;
      const reopened = await openDriveApp(context, 'platform', profileWithOneSlot, 1);
      try {
        const contender = await openDriveApp(context, 'platform', profileWithOneSlot, 1);
        try {
          const releaseRestored = google.holdMedia(blocked.metadata.id);
          try {
            await Promise.all([reopened.scan(), contender.scan()]);
            assert.equal(
              await reopened.registry.findRevision(driveIdentity(thirdFresh, profileWithOneSlot)),
              undefined,
            );
          } finally {
            releaseRestored();
          }
          const { row: recovered } = await awaitRevision(reopened, blockedKey, 'completed', 'success');
          assert.equal(recovered.runId, original.runId);
          assert.equal(recovered.id, original.id);
          assert.deepEqual(paidPaths(reducto).slice(paidBefore), [
            '/upload',
            '/extract',
            '/upload',
            '/extract',
            '/upload',
            '/extract',
          ]);
          assert.ok(reducto.calls[paidBefore + 4]?.body.includes(blocked.bytes));
        } finally {
          await contender.close();
        }
      } finally {
        await reopened.close();
      }
    } finally {
      if (!originalWorkerClosed) await oneSlot.close();
    }
  });
});

test('expired SQL replies cannot start or continue a Sheets write', async t => {
  await testDatabaseDrivers(t, async (_, env) => {
    const db = openDatabase(env);
    try {
      await migrateRegistry(db.registry);
      let clock = Date.now();
      for (const delay of ['acquire', 'renew']) {
        let started = false;
        let wrote = false;
        const now = t.mock.method(Date, 'now', () => clock);
        try {
          const sql: RegistryDatabase = {
            ...db.registry,
            async query<Row extends object>(statement: string, args?: Parameters<RegistryDatabase['query']>[1]) {
              const rows = await db.registry.query<Row>(statement, args);
              if (rows.length && (started ? 'renew' : 'acquire') === delay) clock += 100;
              return rows;
            },
          };
          await assert.rejects(
            withSheetWriter(sql, { spreadsheetId, sheetId }, 100, async renew => {
              started = true;
              await renew();
              wrote = true;
            }),
            { code: 'destination_unavailable' },
          );
          assert.equal(started, delay === 'renew');
          assert.equal(wrote, false);
        } finally {
          now.mock.restore();
        }
      }
    } finally {
      await db.close();
    }
  });
});

test('concurrent deliveries share one key scan and still verify each reserved row', async t => {
  const lastRow = 100_001;
  await proof(
    t,
    async ({ env, google }) => {
      const database = openDatabase(env);
      try {
        await migrateRegistry(database.registry);
        const registry = new SqlDocumentRegistry(database.registry);
        google.replies.sheetId = 0;
        const destination = new GoogleSheetsDestination(sheetsDestinationId, database.registry, {
          spreadsheetId,
          sheetId: 0,
          lastRow,
          fields: sheetFields,
          env: google.localEnv,
          fetch: google.transport,
        });
        const records = [];
        for (let i = 0; i < 5; i++) {
          const source = { fileId: 'order-' + i, sourceRevision: 'v1' };
          const { claim } = await registry.claimRevision({
            ...identity(source),
            runId: 'run-' + i,
            ownerToken: 'writer-' + i,
            leaseExpiresAt: new Date().toISOString(),
          });
          await registry.reserveReceipt(claim.id, destination.id);
          records.push({ revisionId: claim.id, schemaVersion: claim.schemaVersion, source, values });
        }
        google.cell(lastRow, 1, { stringValue: records[3]!.revisionId });
        const results = await Promise.allSettled(records.map(record => destination.deliver(record)));
        assert.deepEqual(
          results.map(result => result.status),
          ['fulfilled', 'fulfilled', 'fulfilled', 'rejected', 'fulfilled'],
        );
        assert.ok(results[3]?.status === 'rejected' && results[3].reason.code === 'destination_conflict');
        assert.equal(google.calls.writes.length, 4);
        const scans = google.calls.sheetReads.filter(read => read.ranges.length === 1);
        assert.equal(scans.filter(read => read.ranges[0]?.startRowIndex === 1).length, 1);
        assert.ok(google.calls.sheetReads.length <= 15);
        for (const record of records) assert.equal(google.keyRows(record.revisionId).length, 1);
        google.clearCell(lastRow, 1);
        await destination.deliver(records[3]!);
        assert.deepEqual(google.keyRows(records[3]!.revisionId), [5]);
        const key = { revisionId: records[0].revisionId, destinationId: destination.id };
        const reservation = await findSheetRow(database.registry, key);
        assert.ok(reservation);
        assert.deepEqual(await reserveSheetRow(database.registry, key, reservation, lastRow), reservation);
        for (const mismatch of [{ spreadsheetId: 'another' }, { sheetId: 1 }, { valuesSha256: 'a'.repeat(64) }]) {
          await assert.rejects(reserveSheetRow(database.registry, key, { ...reservation, ...mismatch }, lastRow), {
            code: 'destination_conflict',
          });
        }
      } finally {
        await database.close();
      }
    },
    lastRow,
  );
});

test('reconciles_one_literal_sheet_row', async t => {
  const lastRow = 100_001;
  const lateDuplicate = 100_001;
  await proof(
    t,
    async ({ root, env, google, reducto }) => {
      for (let row = 10; row < 58_000; row++) {
        google.cell(row, 1, { stringValue: `00000000-0000-4000-8000-${String(row).padStart(12, '0')}` });
      }
      const openWorker = () =>
        openIntake({
          root,
          env,
          baseURL: reducto.baseURL,
          cron: '0 0 1 1 *',
          schema,
          destination: database =>
            new GoogleSheetsDestination(sheetsDestinationId, database, {
              spreadsheetId,
              sheetId,
              lastRow,
              fields: sheetFields,
              env: google.localEnv,
              fetch: google.transport,
              timeoutMs: 10_000,
            }),
        });
      const addOrder = async (name: string) => {
        await writeFile(join(root, name), pdf(name));
        const source = localSource(root);
        let cursor: string | undefined;
        do {
          const page = await source.listPage(cursor);
          const file = page.revisions.find(candidate => candidate.fileId === name);
          if (file) return identity(file);
          cursor = page.continuationToken;
        } while (cursor);
        throw new Error('The fixture order was not listed by the local source.');
      };
      const first = await addOrder('01-late.pdf');
      const a = await openWorker();
      try {
        const b = await openWorker();
        try {
          const laterPage = google.holdLaterKeyPage();
          try {
            assert.equal((await a.scan()).queued, 1);
            await until(async () => {
              if (laterPage.waiting()) return true;
              const revision = await a.registry.findRevision(first);
              assert.notEqual(
                revision?.issueCode,
                'destination_unavailable',
                'a populated grid can use its free configured rows',
              );
            }, 'a later key page in the populated grid');
            const expired = await b.database.registry.query(
              `UPDATE document_sheet_writer_leases SET expires_at = $3 WHERE spreadsheet_id = $1 AND sheet_id = $2
               RETURNING sheet_id`,
              [spreadsheetId, sheetId, new Date(0).toISOString()],
            );
            assert.equal(expired.length, 1);
          } finally {
            laterPage.release();
          }
          const { row: expiredRevision } = await awaitRevision(
            a,
            first,
            'exporting',
            'suspended',
            'destination_unavailable',
          );
          assert.equal(google.calls.writes.length, 0);
          assert.equal((await b.registry.findReceipt(expiredRevision.id, sheetsDestinationId))?.status, 'pending');
          const firstRequest = google.holdNextWrite();
          // Other reads from the same Google identity have already used 57 of 60 requests in the window.
          const beforeQuota = google.calls.sheetReads.length;
          google.limitSheetReads(3);
          await a.scan();
          await until(async () => {
            if (google.calls.writes.length > 0) return true;
            if (!google.calls.sheetReads.slice(beforeQuota).some(read => read.status === 429)) return;
            const row = await a.registry.findRevision(first);
            assert.notEqual(
              row?.issueCode,
              'destination_unavailable',
              'read-quota recovery must reach the pending write',
            );
          }, 'reconciliation to continue after the read quota refills');
          const delayed = await firstRequest;
          const reads = google.calls.sheetReads.slice(beforeQuota);
          const throttled = reads.findIndex(read => read.status === 429);
          assert.ok(throttled > 0 && reads[throttled]?.ranges.every(range => range.startRowIndex > 1));
          assert.deepEqual(reads[throttled + 1], { ranges: reads[throttled]?.ranges, status: 200 });
          assert.ok(reads.length < 60);
          assert.ok(google.calls.gridResponseBytes.every(bytes => bytes <= 2 * 1024 * 1024));
          const pending = await b.registry.findRevision(first);
          assert.ok(pending);
          const expected = resultValues(pending);
          const [reserved] = await sheetReservations(b.database.registry);
          assert.deepEqual(reserved, {
            revisionId: pending.id,
            spreadsheetId,
            sheetId,
            rowNumber: 2,
            valuesSha256: createHash('sha256').update(JSON.stringify(expected)).digest('hex'),
          });
          const pendingReceipt = await b.registry.findReceipt(pending.id, sheetsDestinationId);
          assert.equal(pendingReceipt?.status, 'pending');
          assert.deepEqual(google.keyRows(pending.id), []);
          const sameRecord = {
            revisionId: pending.id,
            schemaVersion: pending.schemaVersion,
            source: { fileId: pending.fileId, sourceRevision: pending.sourceRevision },
            values,
          };
          await assert.rejects(
            b.destination.deliver(sameRecord),
            error => error instanceof DocumentIssue && error.code === 'destination_unavailable',
          );
          assert.equal(google.calls.writes.length, 1);
          delayed.drop();
          await awaitRevision(a, first, 'exporting', 'suspended', 'destination_unavailable');
          assert.equal((await b.registry.findReceipt(pending.id, sheetsDestinationId))?.status, 'pending');
          await assert.rejects(
            b.destination.deliver({ ...sameRecord, values: { ...values, orderId: 'edited values' } }),
            error => error instanceof DocumentIssue && error.code === 'destination_conflict',
          );

          await b.scan();
          const { row: delivered } = await awaitRevision(b, first, 'completed', 'success');
          assert.equal(delivered.id, pending.id);
          assert.equal(delivered.runId, pending.runId);
          assert.equal(google.calls.writes.length, 2);
          assert.deepEqual(google.calls.writes[0], google.calls.writes[1]);
          assert.equal(google.calls.writes[0]?.valueInputOption, 'RAW');
          assert.deepEqual(google.calls.writes[0]?.data[0]?.dataFilter.gridRange, {
            sheetId,
            startRowIndex: 1,
            endRowIndex: 2,
            startColumnIndex: 0,
            endColumnIndex: 5,
          });
          assert.deepEqual(google.calls.writes[0]?.data[0]?.values, [expected]);
          const literalRow = expected.map(stringValue => ({
            userEnteredValue: { stringValue },
            effectiveValue: { stringValue },
          }));
          assert.deepEqual(google.row(2), literalRow);
          delayed.apply();
          assert.deepEqual(google.row(2), literalRow);
          assert.deepEqual(google.keyRows(delivered.id), [2]);
          const confirmed = await b.database.registry.query<{ status: string; destinationReference: string }>(
            'SELECT status, destination_reference AS "destinationReference" FROM document_delivery_receipts WHERE revision_id = $1',
            [delivered.id],
          );
          assert.deepEqual(confirmed, [
            {
              status: 'confirmed',
              destinationReference: `https://docs.google.com/spreadsheets/d/${spreadsheetId}/edit#gid=${sheetId}&range=A2`,
            },
          ]);
          assert.deepEqual(paidPaths(reducto), ['/upload', '/extract']);

          const beforeSecond = google.calls.sheetReads.length;
          const second = await addOrder('02-already-applied.pdf');
          const secondRequest = google.holdNextWrite();
          assert.equal((await a.scan()).queued, 1);
          const applied = await secondRequest;
          // Leave room for the verification read and five deliveries per user per minute.
          assert.ok(google.calls.sheetReads.length - beforeSecond + 1 <= 60 / 5);
          applied.apply();
          applied.drop();
          const { row: ambiguous } = await awaitRevision(
            a,
            second,
            'exporting',
            'suspended',
            'destination_unavailable',
          );
          assert.deepEqual(google.keyRows(ambiguous.id), [3]);
          assert.equal((await b.registry.findReceipt(ambiguous.id, sheetsDestinationId))?.status, 'pending');
          await b.scan();
          await awaitRevision(b, second, 'completed', 'success');
          assert.equal((await b.registry.findReceipt(ambiguous.id, sheetsDestinationId))?.status, 'confirmed');
          assert.equal(google.calls.writes.length, 3);

          const third = await addOrder('03-conflicting-cell.pdf');
          google.cell(4, 4, { formulaValue: literalOrder }, { numberValue: 5 });
          assert.equal((await a.scan()).queued, 1);
          const { row: conflict } = await awaitRevision(a, third, 'exporting', 'suspended', 'destination_conflict');
          const conflictCells = google.row(4);
          assert.deepEqual(conflictCells?.[3], {
            userEnteredValue: { formulaValue: literalOrder },
            effectiveValue: { numberValue: 5 },
          });
          const conflictAttempts = (await b.registry.findReceipt(conflict.id, sheetsDestinationId))!.attempts;
          google.clearCell(4, 4);
          google.cell(lateDuplicate, 1, { formulaValue: `="${conflict.id}"` }, { stringValue: conflict.id });
          await b.scan();
          await until(async () => {
            const receipt = await a.registry.findReceipt(conflict.id, sheetsDestinationId);
            return (receipt?.attempts ?? 0) > conflictAttempts ? true : undefined;
          }, 'a second reconciliation with a duplicate key');
          await awaitRevision(b, third, 'exporting', 'suspended', 'destination_conflict');
          assert.ok(google.row(4)?.every(cell => cell === undefined));
          assert.deepEqual(google.keyRows(conflict.id), [lateDuplicate]);
          assert.equal(google.calls.writes.length, 3);
          assert.equal((await b.registry.findReceipt(conflict.id, sheetsDestinationId))?.status, 'pending');
          assert.deepEqual(
            (await sheetReservations(b.database.registry)).map(row => row.rowNumber),
            [2, 3, 4],
          );
          assert.equal(paidPaths(reducto).filter(path => path === '/extract').length, 3);
        } finally {
          await b.close();
        }
      } finally {
        await a.close();
      }
    },
    lastRow,
  );
});

test('Drive resumes a complete window across restarts and finds older arrivals on the daily scan', async t => {
  await proof(t, async context => {
    const { google } = context;
    const profile = 'incremental';
    const start = Date.parse('2026-04-01T12:00:00Z');
    let clock = start;
    const open = () => openDriveApp(context, 'platform', profile, 2, () => clock);
    const old = driveFile('old', pdf('original'), { modifiedTime: '2025-01-01T00:00:00.000Z' });
    const moved = driveFile('moved', pdf('moved'), { modifiedTime: old.metadata.modifiedTime });
    const since = '2026-04-01T11:58:00.000Z';
    const changed = driveFile('old', pdf('updated'), { headRevisionId: 'new-head', modifiedTime: since });
    google.replies.pages = [[old]];
    const first = await open();
    try {
      assert.equal((await first.scan()).queued, 1);
      await awaitRevision(first, driveIdentity(old, profile), 'completed', 'success');
    } finally {
      await first.close();
    }
    const app = await open();
    try {
      clock += 900_000;
      google.replies.pages = [[moved], [changed]];
      google.replies.incompleteSecondPage = true;
      assert.equal((await app.scan()).failed, 1);
      google.replies.incompleteSecondPage = false;
      clock += 900_000;
      assert.deepEqual(await app.scan(), { scanned: 1, queued: 1, skipped: 0, failed: 0 });
      assert.deepEqual(
        google.calls.pages.map(page => page.since),
        [undefined, since, since, since, since],
      );
      await awaitRevision(app, driveIdentity(changed, profile), 'completed', 'success');
      clock = start + 86_400_000 - 1;
      assert.equal((await app.scan()).scanned, 0);
      clock++;
      assert.deepEqual(await app.scan(), { scanned: 2, queued: 1, skipped: 1, failed: 0 });
      await awaitRevision(app, driveIdentity(moved, profile), 'completed', 'success');
      assert.equal((await app.scan()).scanned, 0);
    } finally {
      await app.close();
    }
  });
});

test('Drive retries an unchanged revision when the previous scan ran out of capacity', async t => {
  await proof(t, async context => {
    const profile = 'busy';
    let clock = Date.now();
    const app = await openDriveApp(context, 'platform', profile, 1, () => clock);
    try {
      const file = driveFile('waiting', pdf('waiting'), { modifiedTime: new Date(clock).toISOString() });
      assert.equal((await app.scan()).failed, 0);
      const occupied = await app.registry.reserveDispatch(
        {
          ...driveIdentity(driveFile('occupied', pdf('occupied')), profile),
          runId: crypto.randomUUID(),
          ownerToken: crypto.randomUUID(),
          leaseExpiresAt: new Date(clock + 3600_000).toISOString(),
        },
        1,
      );
      assert.ok(occupied);
      context.google.replies.pages = [[file]];
      clock += 900_000;
      assert.deepEqual(await app.scan(), { scanned: 1, queued: 0, skipped: 1, failed: 0 });
      await app.registry.releaseCapacity(occupied);
      clock += 900_000;
      assert.equal((await app.scan()).queued, 1);
      await awaitRevision(app, driveIdentity(file, profile), 'completed', 'success');
    } finally {
      await app.close();
    }
  });
});

test('a large page of known revisions needs bounded reads and no admission transactions', async t => {
  await testDatabaseDrivers(t, async (_, env) => {
    const db = openDatabase(env);
    try {
      await migrateRegistry(db.registry);
      const page = Array.from({ length: 501 }, (_, i) => ({ fileId: `file-${i}`, sourceRevision: 'original' }));
      const profile = { pipelineId: 'orders', sourceId: 'incoming', schemaVersion: 'v1' };
      await db.registry.write(async tx => {
        for (const { fileId, sourceRevision } of page) {
          await tx.query(
            `INSERT INTO document_revisions
            (id, pipeline_id, source_id, file_id, source_revision, schema_version, run_id, owner_token,
             lease_expires_at, attempts, status, holds_capacity)
            VALUES ($1, $2, $3, $1, $4, $5, $1, $1, 'expired', 1, 'completed', 0)`,
            [fileId, profile.pipelineId, profile.sourceId, sourceRevision, profile.schemaVersion],
          );
        }
      });
      const reads = t.mock.method(db.registry, 'query');
      const writes = t.mock.method(db.registry, 'write');
      const registry = new SqlDocumentRegistry(db.registry);
      assert.deepEqual(await registry.unseenRevisions(profile, page), []);
      assert.equal(reads.mock.callCount(), 3);
      assert.equal(writes.mock.callCount(), 0);
      for (const i of [249, 250, 500]) page[i].sourceRevision = 'new';
      assert.deepEqual(await registry.unseenRevisions(profile, page), [page[249], page[250], page[500]]);
      assert.deepEqual(await registry.unseenRevisions({ ...profile, schemaVersion: 'v2' }, page), page);
    } finally {
      await db.close();
    }
  });
});
