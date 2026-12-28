import { createHash, createHmac } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { z } from 'zod';
import type { JsonValue } from '../src/core/contracts.ts';
import { sortKeys } from '../src/core/json.ts';
import { readBoundedBody } from '../src/core/response.ts';
import { GoogleClient } from '../src/mastra/google/client.ts';
import { GoogleDriveSource } from '../src/mastra/sources/google-drive.ts';
import { openDatabase } from '../src/mastra/storage/database.ts';
import { SqlDocumentRegistry, type RevisionIdentity } from '../src/mastra/storage/registry.ts';
import type { ReviewRecord } from '../src/mastra/storage/review.ts';
import { findSheetRow } from '../src/mastra/storage/sheet-rows.ts';
import { DOCUMENT_WORKFLOW_ID, SCAN_WORKFLOW_ID } from '../src/mastra/workflows/index.ts';
import { expectedExamples } from '../tests/fixtures/demo/expected.ts';
import { evaluateLabeledDocuments } from '../tests/fixtures/demo/quality.ts';

export const identifier = z.string().regex(/^[A-Za-z0-9_-]{1,256}$/);
export const instant = z.iso.datetime();
export const digest = z.string().regex(/^[a-f0-9]{64}$/);
export const backend = z.enum(['turso', 'postgres']);
export type Backend = z.infer<typeof backend>;
export const phase = z.enum(['before-restart', 'after-restart', 'final']);
export type Phase = z.infer<typeof phase>;
const specimens = z.strictObject({
  harbor: identifier,
  orchard: identifier,
  summit: identifier,
  correctable: identifier,
  duplicate: identifier,
});
const labeledSpecimens = {
  harbor: ['harbor-maintenance-agreement.pdf', 'application/pdf'],
  orchard: ['orchard-service-agreement.pdf', 'application/pdf'],
  summit: ['summit-scan.png', 'image/png'],
  duplicate: ['harbor-maintenance-agreement.pdf', 'application/pdf'],
} as const;
const version = z.string().regex(/^v?\d+\.\d+\.\d+(?:[-+][A-Za-z0-9.-]+)?$/);
export const targetSchema = z.strictObject({
  alias: identifier,
  folderId: identifier,
  sourceId: identifier,
  destinationId: identifier,
  spreadsheetId: identifier,
  sheetId: z.int().nonnegative(),
  worksheet: z.string().min(1).max(100),
  lastRow: z.int().min(4).max(100),
  fields: z.array(z.string().min(1).max(50)).min(1).max(23),
  specimens: specimens.refine(v => new Set(Object.values(v)).size === 5),
  scheduleId: identifier,
  scheduleRunId: identifier,
  before: z.string().min(1),
  after: z.string().min(1),
  observations: z
    .strictObject({
      record: identifier,
      idleSince: instant,
      studioAnonymousDeniedAt: instant,
      studioSignInAt: instant,
      driveRestrictedAt: instant,
      sheetsRestrictedAt: instant,
      restartStartedAt: instant,
      restartFinishedAt: instant,
      reviewerId: z.string().min(1).max(128),
      sourceCommit: z.string().regex(/^[a-f0-9]{40}$/),
      sourceTreeSha256: digest,
      deploymentId: identifier,
      node: version,
      mastraCore: version,
      reducto: version,
      dbSdk: version,
    })
    .optional(),
});
type Target = z.infer<typeof targetSchema>;

const observation = z.strictObject({
  revisionId: z.uuid(),
  runId: z.uuid(),
  status: z.enum(['completed', 'review', 'duplicate']),
  reviewVersion: z.int().nonnegative().nullable(),
  original: digest.nullable(),
  evidence: digest.nullable(),
  decisionAt: instant.nullable(),
  row: z.int().positive().nullable(),
  receiptAttempts: z.int().positive().nullable(),
});

export const snapshotSchema = z.strictObject({
  backend,
  target: identifier,
  binding: digest,
  phase,
  observedAt: instant,
  schedule: z.strictObject({ runId: identifier, scheduledAt: z.int(), actualAt: z.int() }),
  harbor: observation,
  orchard: observation.nullable(),
  summit: observation,
  correctable: observation,
  duplicate: observation.nullable(),
  apiAuthorization: z.literal('observed'),
});
export type Snapshot = z.infer<typeof snapshotSchema>;

class PendingCheck extends Error {
  readonly code: string;

  constructor(code: string) {
    super(code);
    this.code = code;
  }
}

export function requireCheck(condition: unknown, code: string): asserts condition {
  if (!condition) throw new PendingCheck(code);
}

export function pendingReason(error: unknown) {
  return error instanceof PendingCheck ? error.code : 'input_or_read_unavailable';
}

export function fingerprint(secret: string, value: unknown) {
  const json: JsonValue = JSON.parse(JSON.stringify(value));
  return createHmac('sha256', secret)
    .update(JSON.stringify(sortKeys(json)))
    .digest('hex');
}

export function readAccess(family: Backend) {
  const prefix = `DOCUMENT_LIVE_${family.toUpperCase()}_`;
  const origin = process.env[prefix + 'ORIGIN'];
  const token = process.env[prefix + 'API_TOKEN'];
  const dbHost = process.env[prefix + 'DATABASE_HOST'];
  const dbUrl = process.env[prefix + 'DATABASE_URL'];
  const turso = family === 'turso';
  const dbToken = process.env.DOCUMENT_LIVE_TURSO_DATABASE_TOKEN;
  const account = process.env.DOCUMENT_LIVE_GOOGLE_VIEWER_JSON;
  requireCheck(origin && token && dbHost && dbUrl && (!turso || dbToken) && account, 'approved_access_required');
  const endpoint = new URL(origin);
  const database = new URL(dbUrl);
  requireCheck(
    endpoint.protocol === 'https:' &&
      endpoint.origin === origin &&
      !endpoint.username &&
      !endpoint.password &&
      /^[a-z0-9.-]+$/i.test(dbHost) &&
      database.hostname === dbHost &&
      /^[A-Za-z0-9._~+\/=\-]{1,4096}$/.test(token),
    'approved_endpoint_required',
  );
  requireCheck(
    turso
      ? database.protocol === 'libsql:' &&
          !database.username &&
          !database.password &&
          !database.search &&
          !database.hash
      : database.protocol === 'postgresql:' && database.search === '?sslmode=verify-full' && !database.hash,
    'managed_database_tls_required',
  );
  return {
    origin,
    token,
    env: turso
      ? { DATABASE_PROVIDER: 'turso', TURSO_DATABASE_URL: dbUrl, TURSO_AUTH_TOKEN: dbToken }
      : { DATABASE_PROVIDER: 'postgres', DATABASE_URL: dbUrl },
    google: { env: { DOCUMENT_GOOGLE_SERVICE_ACCOUNT_JSON: account } },
  };
}

const runSchema = z.object({
  runId: z.string(),
  workflowName: z.string(),
  status: z.enum(['success', 'suspended']),
});
const triggers = z.object({
  triggers: z.array(
    z.object({
      runId: z.string().nullable(),
      scheduleId: z.string(),
      outcome: z.string(),
      triggerKind: z.string().optional(),
      scheduledFireAt: z.int(),
      actualFireAt: z.int(),
    }),
  ),
});

async function api(access: ReturnType<typeof readAccess>, path: string, authenticated = true) {
  return fetch(access.origin + path, {
    method: 'GET',
    headers: authenticated ? { Authorization: `Bearer ${access.token}` } : {},
    redirect: 'error',
    signal: AbortSignal.timeout(15_000),
  });
}

async function apiJson(access: ReturnType<typeof readAccess>, path: string): Promise<unknown> {
  const result = await api(access, path);
  requireCheck(result.ok, 'workflow_api_read_unavailable');
  return JSON.parse((await readBoundedBody(result, 2 * 1024 * 1024, 'source_unavailable')).toString('utf8'));
}

async function workflowRun(access: ReturnType<typeof readAccess>, workflow: string, runId: string) {
  const path = `/api/workflows/${workflow}/runs/${runId}`;
  const run = runSchema.parse(await apiJson(access, path + '?fields=activeStepsPath&withNestedWorkflows=false'));
  requireCheck(run.runId === runId && run.workflowName === workflow, 'workflow_run_binding_mismatch');
  return run.status;
}

function literal(cell: { userEnteredValue?: Record<string, unknown>; effectiveValue?: Record<string, unknown> } = {}) {
  const { userEnteredValue: input = {}, effectiveValue: effective = {} } = cell;
  const [kind, extra] = Object.keys(input);
  if (!kind && Object.keys(effective).length === 0) return '';
  const value = kind && input[kind];
  requireCheck(
    !extra &&
      ['stringValue', 'numberValue', 'boolValue'].includes(kind) &&
      ['string', 'number', 'boolean'].includes(typeof value) &&
      value === effective[kind],
    'sheet_contains_nonliteral_managed_value',
  );
  return value;
}

export async function readSheetRows(
  target: Pick<Target, 'worksheet' | 'spreadsheetId' | 'sheetId' | 'lastRow' | 'fields'>,
  google: GoogleClient,
) {
  const columns = ['revision_id', 'schema_version', 'source_reference', ...target.fields];
  const tab = `'${target.worksheet.replaceAll("'", "''")}'`;
  const lastColumn = String.fromCharCode(64 + columns.length);
  const keyValues = z.record(z.string(), z.unknown()).optional();
  const grid = z.object({
    spreadsheetId: identifier,
    sheets: z.tuple([
      z.object({
        properties: z.object({
          sheetId: z.int().nonnegative().default(0),
          title: z.string(),
          gridProperties: z.object({ rowCount: z.int().positive() }),
        }),
        data: z.tuple([
          z.object({
            startRow: z.int().nonnegative().default(0),
            startColumn: z.literal(0).optional(),
            rowData: z
              .array(
                z.object({
                  values: z.array(z.object({ userEnteredValue: keyValues, effectiveValue: keyValues })).default([]),
                }),
              )
              .default([]),
          }),
        ]),
      }),
    ]),
  });

  async function readRange(start: number, end: number) {
    const params = new URLSearchParams({
      ranges: `${tab}!A${start}:${lastColumn}${end}`,
      fields:
        'spreadsheetId,sheets(properties(sheetId,title,gridProperties(rowCount)),data(startRow,startColumn,rowData(values(userEnteredValue,effectiveValue))))',
    });
    const result = grid.parse(await google.json(`/v4/spreadsheets/${target.spreadsheetId}`, { params }));
    const [sheet] = result.sheets;
    const [data] = sheet.data;
    requireCheck(
      result.spreadsheetId === target.spreadsheetId &&
        sheet.properties.sheetId === target.sheetId &&
        sheet.properties.title === target.worksheet &&
        data.startRow === start - 1 &&
        data.rowData.length <= end - start + 1,
      'sheet_binding_mismatch',
    );
    return { rows: data.rowData, rowCount: sheet.properties.gridProperties.rowCount };
  }

  const initial = await readRange(1, target.lastRow);
  requireCheck(initial.rowCount >= target.lastRow, 'sheet_binding_mismatch');
  const rows = initial.rows.map(({ values }) => columns.map((_, index) => literal(values[index])));
  requireCheck(
    columns.every((header, index) => rows[0]?.[index] === header),
    'sheet_headers_mismatch',
  );
  // Row allocation stops at lastRow, but the proof covers every managed column to the grid's end.
  const pageSize = 1000;
  for (let start = target.lastRow + 1; start <= initial.rowCount; start += pageSize) {
    const page = await readRange(start, Math.min(start + pageSize - 1, initial.rowCount));
    requireCheck(page.rowCount === initial.rowCount, 'sheet_binding_mismatch');
    requireCheck(
      !page.rows.some(row => row.values.some(cell => cell.userEnteredValue || cell.effectiveValue)),
      'sheet_data_beyond_last_row',
    );
  }
  return rows;
}

export function verifyAgreementRow(
  role: keyof Target['specimens'],
  revision: Pick<RevisionIdentity, 'schemaVersion' | 'fileId' | 'sourceRevision'> & { id: string },
  review: Pick<ReviewRecord, 'version' | 'values'> | undefined,
  decisionCount: number,
  fields: readonly string[],
  row: readonly unknown[],
  valuesSha256: string,
) {
  requireCheck(
    createHash('sha256').update(JSON.stringify(row)).digest('hex') === valuesSha256,
    'confirmed_literal_sheet_row_not_observed',
  );
  if (role === 'harbor' || role === 'orchard') {
    requireCheck(review?.version === 0 && decisionCount === 0, 'automatic_delivery_not_observed');
  }
  const agreement = fields.indexOf('agreement_id');
  const date = fields.indexOf('effective_date');
  requireCheck(
    review &&
      agreement >= 0 &&
      date >= 0 &&
      row[0] === revision.id &&
      row[1] === revision.schemaVersion &&
      row[2] === JSON.stringify({ fileId: revision.fileId, sourceRevision: revision.sourceRevision }) &&
      typeof review.values.agreementId === 'string' &&
      typeof review.values.effectiveDate === 'string' &&
      row[3 + agreement] === review.values.agreementId &&
      row[3 + date] === review.values.effectiveDate,
    'sheet_reviewed_values_mismatch',
  );
}

export async function readLiveEvidence(family: Backend, target: Target, stage: Phase, secret: string) {
  const access = readAccess(family);
  const database = openDatabase(access.env);
  try {
    const registry = new SqlDocumentRegistry(database.registry);
    const drive = new GoogleDriveSource(target.sourceId, { ...access.google, folderId: target.folderId });
    const [{ revisions, continuationToken }, rows, scheduleStatus, triggerResult] = await Promise.all([
      drive.listPage(),
      readSheetRows(target, new GoogleClient('sheets', access.google)),
      workflowRun(access, SCAN_WORKFLOW_ID, target.scheduleRunId),
      apiJson(access, `/api/schedules/${target.scheduleId}/triggers?limit=100`),
    ]);
    requireCheck(!continuationToken, 'drive_demo_folder_not_isolated');
    const trigger = triggers.parse(triggerResult).triggers.find(item => item.runId === target.scheduleRunId);
    requireCheck(
      scheduleStatus === 'success' &&
        trigger?.outcome === 'published' &&
        trigger.triggerKind === 'schedule-fire' &&
        trigger.scheduleId === target.scheduleId &&
        trigger.actualFireAt >= trigger.scheduledFireAt &&
        trigger.runId === `sched_${trigger.scheduleId}_${trigger.scheduledFireAt}`,
      'native_schedule_fire_not_observed',
    );
    const staged = [
      'harbor',
      'summit',
      'correctable',
      ...(stage === 'before-restart' ? [] : ['orchard']),
      ...(stage === 'final' ? ['duplicate'] : []),
    ] as (keyof Target['specimens'])[];
    requireCheck(
      revisions.length === staged.length &&
        staged.every(role => revisions.some(file => file.fileId === target.specimens[role])),
      'drive_stage_mismatch',
    );
    const driveReader = new GoogleClient('drive', access.google);
    await Promise.all(
      staged.map(async role => {
        if (role === 'correctable') return;
        const fileId = target.specimens[role];
        const [fixture, mimeType] = labeledSpecimens[role];
        const [response, bytes] = await Promise.all([
          driveReader.json(`/drive/v3/files/${fileId}`, {
            params: new URLSearchParams({
              fields: 'id,mimeType,headRevisionId,sha256Checksum,md5Checksum',
              supportsAllDrives: 'true',
            }),
          }),
          readFile(new URL(`../tests/fixtures/demo/${fixture}`, import.meta.url)),
        ]);
        const metadata = z
          .object({
            id: identifier,
            mimeType: z.string(),
            headRevisionId: z.string(),
            sha256Checksum: digest.optional(),
            md5Checksum: z
              .string()
              .regex(/^[a-f0-9]{32}$/)
              .optional(),
          })
          .parse(response);
        const checksum = metadata.sha256Checksum ?? metadata.md5Checksum;
        requireCheck(
          metadata.id === fileId &&
            metadata.mimeType === mimeType &&
            metadata.headRevisionId === revisions.find(file => file.fileId === fileId)?.sourceRevision &&
            checksum ===
              createHash(metadata.sha256Checksum ? 'sha256' : 'md5')
                .update(bytes)
                .digest('hex'),
          'labeled_drive_specimen_not_observed',
        );
      }),
    );

    async function read(role: keyof Target['specimens']) {
      const file = revisions.find(revision => revision.fileId === target.specimens[role]);
      requireCheck(file, 'drive_specimen_not_observed');
      const revision = await registry.findRevision({
        ...file,
        pipelineId: 'agreements',
        sourceId: target.sourceId,
        schemaVersion: 'v1',
      });
      requireCheck(
        revision && z.uuid().safeParse(revision.id).success && z.uuid().safeParse(revision.runId).success,
        'registry_revision_not_observed',
      );
      const expectedStatus =
        role === 'duplicate'
          ? 'duplicate'
          : role === 'summit' || (role === 'correctable' && stage !== 'final')
            ? 'review'
            : 'completed';
      requireCheck(revision.status === expectedStatus, 'registry_disposition_mismatch');
      const identity = { revisionId: revision.id, destinationId: target.destinationId };
      const [attempt, review, decisions, receipt, reservation, state] = await Promise.all([
        registry.getAttempt(revision.id),
        registry.getReview(revision.id),
        registry.listReviewDecisions(revision.id),
        registry.findReceipt(revision.id, target.destinationId),
        findSheetRow(database.registry, identity),
        workflowRun(access, DOCUMENT_WORKFLOW_ID, revision.runId),
      ]);
      requireCheck(state === (expectedStatus === 'review' ? 'suspended' : 'success'), 'workflow_disposition_mismatch');
      const rowIndices = rows.flatMap((row, index) => (row[0] === revision.id ? [index + 1] : []));
      if (expectedStatus === 'completed') {
        requireCheck(
          reservation &&
            reservation.spreadsheetId === target.spreadsheetId &&
            reservation.sheetId === target.sheetId &&
            rowIndices.length === 1 &&
            rowIndices[0] === reservation.rowNumber &&
            reservation.rowNumber > 1 &&
            receipt?.status === 'confirmed' &&
            receipt.destinationReference ===
              `https://docs.google.com/spreadsheets/d/${target.spreadsheetId}/edit#gid=${target.sheetId}&range=A${reservation.rowNumber}`,
          'confirmed_literal_sheet_row_not_observed',
        );
        verifyAgreementRow(
          role,
          revision,
          review,
          decisions.length,
          target.fields,
          rows[reservation.rowNumber - 1]!,
          reservation.valuesSha256,
        );
      } else {
        requireCheck(!receipt && !reservation && rowIndices.length === 0, 'unexpected_destination_effect');
      }
      if (role === 'duplicate') {
        requireCheck(
          !attempt && !review && decisions.length === 0 && revision.canonicalRevisionId,
          'duplicate_extraction_or_review_observed',
        );
      } else {
        requireCheck(
          attempt?.status === 'completed' &&
            attempt.providerId === 'reducto' &&
            attempt.providerJobId &&
            attempt.values &&
            attempt.evidence &&
            review,
          'original_reducto_result_not_observed',
        );
      }
      if (role === 'summit') {
        requireCheck(
          (attempt?.evidence?.['/effectiveDate']?.length ?? 0) >= 2 &&
            review?.issues.some(issue => issue.code === 'effective_date_ambiguous' && issue.severity === 'error') &&
            decisions.length === 0,
          'summit_hard_conflict_not_observed',
        );
      }
      if (role === 'correctable') {
        const path = `/document-reviews/${revision.id}`;
        const [unauthorized, unauthorizedRun, inspection] = await Promise.all([
          api(access, path, false),
          api(access, `/api/workflows/${DOCUMENT_WORKFLOW_ID}/runs/${revision.runId}`, false),
          apiJson(access, path),
        ]);
        const details = z
          .object({
            revisionId: z.uuid(),
            runId: z.uuid(),
            status: z.string(),
            original: z.object({ values: z.json(), evidence: z.json() }),
            review: z.object({ version: z.int() }),
          })
          .parse(inspection);
        await Promise.all([unauthorized.body?.cancel(), unauthorizedRun.body?.cancel()]);
        requireCheck(
          [401, 403].includes(unauthorized.status) &&
            [401, 403].includes(unauthorizedRun.status) &&
            details.revisionId === revision.id &&
            details.runId === revision.runId &&
            details.status === revision.status &&
            details.review.version === review?.version &&
            fingerprint(secret, details.original) ===
              fingerprint(secret, { values: attempt?.values, evidence: attempt?.evidence }),
          'direct_api_operator_boundary_not_observed',
        );
        requireCheck(
          attempt?.evidence?.['/effectiveDate']?.length === 1,
          'correctable_authoritative_citation_not_observed',
        );
        if (stage === 'final') {
          const [decision] = decisions;
          requireCheck(
            decisions.length === 1 &&
              decision.action === 'correct' &&
              decision.correctedPaths.length === 1 &&
              decision.correctedPaths[0] === '/effectiveDate' &&
              decision.operatorId === target.observations?.reviewerId &&
              review?.version === decision.version + 1 &&
              typeof review.values.effectiveDate === 'string' &&
              attempt?.values?.effectiveDate !== review.values.effectiveDate &&
              fingerprint(secret, { ...attempt?.values, effectiveDate: review.values.effectiveDate }) ===
                fingerprint(secret, review.values),
            'authorized_value_only_correction_not_observed',
          );
        } else {
          requireCheck(
            review?.version === 0 &&
              decisions.length === 0 &&
              review.issues.some(
                issue =>
                  ['effective_date_citation_mismatch', 'effective_date_required'].includes(issue.code) &&
                  issue.severity === 'error',
              ),
            'correctable_initial_review_not_observed',
          );
        }
      }
      return {
        revision,
        attempt,
        initialReview: revision.status === 'review' || decisions.length > 0,
        observed: observation.parse({
          revisionId: revision.id,
          runId: revision.runId,
          status: revision.status,
          reviewVersion: review?.version ?? null,
          original: attempt ? fingerprint(secret, attempt) : null,
          evidence: attempt?.evidence ? fingerprint(secret, attempt.evidence) : null,
          decisionAt: decisions[0]?.decidedAt ?? null,
          row: reservation?.rowNumber ?? null,
          receiptAttempts: receipt?.attempts ?? null,
        }),
      };
    }

    const [harbor, summit, correctable, orchard, duplicate] = await Promise.all([
      read('harbor'),
      read('summit'),
      read('correctable'),
      stage === 'before-restart' ? undefined : read('orchard'),
      stage === 'final' ? read('duplicate') : undefined,
    ]);
    if (duplicate)
      requireCheck(
        duplicate.revision.canonicalRevisionId === harbor.revision.id,
        'canonical_duplicate_link_not_observed',
      );
    requireCheck(
      rows.filter(row => row.some(cell => cell !== '')).length ===
        (stage === 'final' ? 4 : stage === 'after-restart' ? 3 : 2),
      'unexpected_rows_in_isolated_worksheet',
    );
    const snapshot = snapshotSchema.parse({
      backend: family,
      target: target.alias,
      phase: stage,
      observedAt: new Date().toISOString(),
      binding: fingerprint(secret, { origin: access.origin, ...target, observations: undefined }),
      schedule: { runId: trigger.runId, scheduledAt: trigger.scheduledFireAt, actualAt: trigger.actualFireAt },
      harbor: harbor.observed,
      summit: summit.observed,
      correctable: correctable.observed,
      orchard: orchard?.observed ?? null,
      duplicate: duplicate?.observed ?? null,
      apiAuthorization: 'observed',
    });
    const quality =
      orchard &&
      evaluateLabeledDocuments([
        {
          label: expectedExamples[labeledSpecimens.harbor[0]],
          attempt: harbor.attempt!,
          initialReview: harbor.initialReview,
        },
        {
          label: expectedExamples[labeledSpecimens.orchard[0]],
          attempt: orchard.attempt!,
          initialReview: orchard.initialReview,
        },
        {
          label: expectedExamples[labeledSpecimens.summit[0]],
          attempt: summit.attempt!,
          initialReview: summit.initialReview,
        },
      ]);
    return { snapshot, quality };
  } finally {
    await database.close();
  }
}
