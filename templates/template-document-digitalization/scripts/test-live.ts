import { lstat, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import { openDatabase } from '../src/mastra/storage/database.ts';
import { SqlDocumentRegistry } from '../src/mastra/storage/registry.ts';
import {
  type Backend,
  type Snapshot,
  backend,
  digest,
  fingerprint,
  pendingReason,
  phase,
  readAccess,
  readLiveEvidence,
  requireCheck,
  snapshotSchema,
  targetSchema,
} from './live-evidence.ts';

const proofs = ['demonstrates_two_profiles_review_and_rescan', 'hosted_tick_and_review_survive_restart'];
const planSchema = z.strictObject({
  localOrder: z.strictObject({ workspace: z.string().min(1), revisionId: z.uuid() }),
  turso: targetSchema,
  postgres: targetSchema,
});
const envelope = z.strictObject({ snapshot: snapshotSchema, signature: digest });

async function readJson(path: string): Promise<unknown> {
  const file = await lstat(path);
  requireCheck(file.isFile() && file.size <= 1024 * 1024, 'proof_file_required');
  return JSON.parse(await readFile(path, 'utf8'));
}

async function signedEvidence(path: string, secret: string) {
  const { snapshot, signature } = envelope.parse(await readJson(path));
  requireCheck(fingerprint(secret, snapshot) === signature, 'snapshot_signature_mismatch');
  return snapshot;
}

async function readLocalOrder({ workspace, revisionId }: z.infer<typeof planSchema>['localOrder']) {
  const storage = join(workspace, '.mastra', 'mastra.db');
  requireCheck((await lstat(storage)).isFile(), 'local_order_database_required');
  const database = openDatabase({ DATABASE_PROVIDER: 'local', MASTRA_STORAGE_URL: pathToFileURL(storage).href });
  try {
    const registry = new SqlDocumentRegistry(database.registry);
    const [revision, attempt, receipt] = await Promise.all([
      registry.getRevision(revisionId),
      registry.getAttempt(revisionId),
      registry.findReceipt(revisionId, 'work-orders'),
    ]);
    const reference = `${revisionId}/document.json`;
    requireCheck(
      revision?.status === 'completed' &&
        revision.pipelineId === 'work-orders' &&
        revision.fileId === 'maintenance-work-order.pdf' &&
        revision.schemaVersion === 'v1' &&
        attempt?.status === 'completed' &&
        attempt.providerId === 'reducto' &&
        attempt.providerJobId &&
        receipt?.status === 'confirmed' &&
        receipt.destinationReference === reference &&
        receipt.attempts === 1,
      'local_order_confirmed_receipt_not_observed',
    );
    const document = await readJson(join(workspace, 'work-orders', 'exports', reference));
    requireCheck(
      typeof attempt.values?.ticketNumber === 'string' &&
        attempt.values.ticketNumber.trim() === 'MW-4186' &&
        isDeepStrictEqual(document, {
          revisionId,
          schemaVersion: revision.schemaVersion,
          source: { fileId: revision.fileId, sourceRevision: revision.sourceRevision },
          values: { ticketNumber: 'MW-4186' },
        }),
      'local_order_artifact_mismatch',
    );
    return { revisionId, extraction: attempt.providerId, artifacts: 1, confirmedReceipts: 1 };
  } finally {
    await database.close();
  }
}

function verifyDelivery(before: Snapshot, after: Snapshot, current: Snapshot) {
  requireCheck(
    before.harbor.row === current.harbor.row &&
      after.harbor.row === current.harbor.row &&
      before.harbor.original === current.harbor.original &&
      after.harbor.original === current.harbor.original &&
      before.harbor.receiptAttempts === current.harbor.receiptAttempts &&
      after.harbor.receiptAttempts === current.harbor.receiptAttempts &&
      before.correctable.revisionId === current.correctable.revisionId &&
      after.correctable.revisionId === current.correctable.revisionId &&
      before.correctable.original === current.correctable.original &&
      after.correctable.original === current.correctable.original &&
      before.correctable.row === null &&
      before.correctable.receiptAttempts === null &&
      after.correctable.row === null &&
      after.correctable.receiptAttempts === null &&
      current.correctable.row &&
      current.correctable.receiptAttempts &&
      current.duplicate?.row === null &&
      current.duplicate.receiptAttempts === null,
    'delivery_and_rescan_history_mismatch',
  );
}

function verifyHistory(
  before: Snapshot,
  after: Snapshot,
  current: Snapshot,
  target: z.infer<typeof targetSchema>,
  secret: string,
) {
  const manual = target.observations;
  requireCheck(manual, 'manual_observations_required');
  requireCheck(
    fingerprint(secret, before.schedule) === fingerprint(secret, current.schedule) &&
      fingerprint(secret, after.schedule) === fingerprint(secret, current.schedule) &&
      !before.orchard &&
      after.orchard &&
      current.orchard &&
      !before.duplicate &&
      !after.duplicate &&
      current.duplicate &&
      fingerprint(secret, after.orchard) === fingerprint(secret, current.orchard),
    'staged_progress_history_mismatch',
  );
  requireCheck(
    fingerprint(secret, before.correctable) === fingerprint(secret, after.correctable) &&
      before.correctable.status === 'review' &&
      before.correctable.reviewVersion === 0 &&
      !before.correctable.row &&
      current.correctable.status === 'completed' &&
      current.correctable.row &&
      current.correctable.reviewVersion === 1 &&
      current.correctable.revisionId === before.correctable.revisionId &&
      current.correctable.runId === before.correctable.runId &&
      current.correctable.original === before.correctable.original &&
      current.correctable.evidence === before.correctable.evidence &&
      [before.summit, after.summit].every(
        value => fingerprint(secret, value) === fingerprint(secret, current.summit),
      ) &&
      [before.harbor, after.harbor].every(value => fingerprint(secret, value) === fingerprint(secret, current.harbor)),
    'restart_review_or_original_evidence_mismatch',
  );
  const beforeAt = Date.parse(before.observedAt);
  const afterAt = Date.parse(after.observedAt);
  const finalAt = Date.parse(current.observedAt);
  requireCheck(
    Date.parse(manual.idleSince) + 60_000 <= current.schedule.scheduledAt &&
      current.schedule.actualAt <= beforeAt &&
      Date.parse(manual.studioAnonymousDeniedAt) <= Date.parse(manual.studioSignInAt) &&
      Date.parse(manual.studioSignInAt) <= finalAt &&
      Date.parse(manual.driveRestrictedAt) <= finalAt &&
      Date.parse(manual.sheetsRestrictedAt) <= finalAt &&
      beforeAt <= Date.parse(manual.restartStartedAt) &&
      Date.parse(manual.restartStartedAt) < Date.parse(manual.restartFinishedAt) &&
      Date.parse(manual.restartFinishedAt) <= afterAt &&
      current.correctable.decisionAt &&
      afterAt <= Date.parse(current.correctable.decisionAt) &&
      Date.parse(current.correctable.decisionAt) <= finalAt,
    'manual_observation_timeline_mismatch',
  );
  // The operator ID is compared to the persisted decision and stays private.
  const { reviewerId: _, ...manualEvidence } = manual;
  return { source: 'manual', ...manualEvidence };
}

async function readPlan() {
  requireCheck(process.env.DOCUMENT_LIVE_AUTHORIZED === '1', 'operator_authorization_required');
  const planFile = process.env.DOCUMENT_LIVE_PLAN;
  const secret = process.env.DOCUMENT_LIVE_EVIDENCE_KEY;
  requireCheck(planFile && secret && /^[a-f0-9]{64}$/.test(secret), 'live_plan_and_evidence_key_required');
  const plan = planSchema.parse(await readJson(planFile));
  requireCheck(
    plan.turso.alias !== plan.postgres.alias &&
      plan.turso.folderId !== plan.postgres.folderId &&
      (plan.turso.spreadsheetId !== plan.postgres.spreadsheetId || plan.turso.sheetId !== plan.postgres.sheetId),
    'independent_managed_targets_required',
  );
  return { plan, secret };
}

async function collect() {
  requireCheck(process.argv.length === 2, 'invalid_live_check_arguments');
  const { plan, secret } = await readPlan();
  const families = ['turso', 'postgres'] as const satisfies readonly Backend[];
  const configured = await Promise.all(
    families.map(async family => {
      const target = plan[family];
      requireCheck(target.observations, 'manual_observations_required');
      readAccess(family);
      const before = await signedEvidence(target.before, secret);
      const after = await signedEvidence(target.after, secret);
      return { family, target, before, after };
    }),
  );
  requireCheck(
    new Set(
      configured.map(({ target }) => `${target.observations?.sourceCommit}:${target.observations?.sourceTreeSha256}`),
    ).size === 1,
    'managed_builds_do_not_match',
  );

  const localOrder = await readLocalOrder(plan.localOrder);
  const targets = [];
  for (const { family, target, before, after } of configured) {
    const { snapshot, quality } = await readLiveEvidence(family, target, 'final', secret);
    requireCheck(
      before.phase === 'before-restart' &&
        after.phase === 'after-restart' &&
        [before, after].every(
          capture =>
            capture.backend === family && capture.target === target.alias && capture.binding === snapshot.binding,
        ),
      'snapshot_target_mismatch',
    );
    requireCheck(quality, 'live_labeled_provider_samples_required');
    targets.push({ target, before, after, snapshot, quality });
  }
  return { secret, localOrder, targets };
}

async function capture() {
  const [, familyArg, stageArg, ...extra] = process.argv.slice(2);
  const { plan, secret } = await readPlan();
  const family = backend.parse(familyArg);
  const stage = phase.parse(stageArg);
  requireCheck(stage !== 'final' && extra.length === 0, 'capture_phase_required');
  const { snapshot } = await readLiveEvidence(family, plan[family], stage, secret);
  console.log(JSON.stringify({ snapshot, signature: fingerprint(secret, snapshot) }));
}

async function sanitized<T>(check: () => Promise<T>) {
  try {
    return await check();
  } catch (error) {
    throw new Error(pendingReason(error));
  }
}

process.env.MASTRA_TELEMETRY_DISABLED = '1';
if (process.argv[2] === 'local') {
  try {
    const revisionId = z.uuid().safeParse(process.argv[3]).data;
    requireCheck(revisionId && process.argv.length === 4, 'local_revision_id_required');
    console.log(JSON.stringify(await readLocalOrder({ workspace: process.cwd(), revisionId })));
  } catch (error) {
    console.error(JSON.stringify({ status: 'pending', reason: pendingReason(error) }));
    process.exitCode = 1;
  }
} else if (process.argv[2] === 'capture') {
  try {
    await capture();
  } catch (error) {
    console.error(JSON.stringify({ status: 'pending', reason: pendingReason(error), proofs }));
    process.exitCode = 1;
  }
} else {
  let collected: ReturnType<typeof collect> | undefined;
  const getEvidence = () => (collected ??= collect());
  await test(proofs[0], async t => {
    const { localOrder, targets } = await sanitized(getEvidence);
    await sanitized(async () => {
      for (const { before, after, snapshot } of targets) verifyDelivery(before, after, snapshot);
    });
    t.diagnostic(JSON.stringify({ localOrder, targets: targets.map(({ snapshot }) => snapshot) }));
  });
  await test(proofs[1], async t => {
    const { secret, targets } = await sanitized(getEvidence);
    const evidence = await sanitized(async () =>
      targets.map(({ before, after, snapshot, target, quality }) => ({
        backend: snapshot.backend,
        manual: verifyHistory(before, after, snapshot, target, secret),
        observedProviderQuality: quality,
      })),
    );
    t.diagnostic(JSON.stringify({ status: 'evidence_ready_for_independent_review', evidence }));
  });
}
