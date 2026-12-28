import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createNodeServer } from '@mastra/deployer/server';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import { z } from 'zod';
import type { DocumentValidator, JsonObject } from '../src/core/contracts.ts';
import { LocalJsonDestination } from '../src/mastra/destinations/local-json.ts';
import { createDocumentServer } from '../src/mastra/server.ts';
import type { RevisionClaim } from '../src/mastra/storage/registry.ts';
import { DOCUMENT_WORKFLOW_ID, SCAN_WORKFLOW_ID } from '../src/mastra/workflows/index.ts';
import { testDatabaseDrivers } from './fixtures/database.ts';
import { identity, localSource, openIntake, pdf, until } from './fixtures/intake-runtime.ts';
import { extraction, startReducto } from './fixtures/reducto-server.ts';
import { recordDiagnostics } from './fixtures/review-diagnostics.ts';

process.env.MASTRA_TELEMETRY_DISABLED = '1';

const mayaToken = 'test-only-document-operator-maya-0123456789';
const theoToken = 'test-only-document-operator-theo-9876543210';
const fileName = 'sensitive-test-agreement.pdf';
const rawContent = 'fixture-file-content-marker';
const excerpt = 'fixture-citation-excerpt-marker';
const providerValue = 'fixture-provider-customer-marker';
const correctionValue = 'fixture-corrected-customer-marker-ação';
const replacementValue = 'fixture-replacement-customer-marker';
const initialDate = '2026-01-02';
const citedDate = '2026-04-20';
const schema = z.strictObject({ ticket: z.string(), effectiveDate: z.iso.date() });
const extractionSchema = {
  type: 'object',
  properties: { ticket: { type: 'string' }, effectiveDate: { type: 'string' } },
  required: ['ticket', 'effectiveDate'],
  additionalProperties: false,
} as const;

const validation: DocumentValidator = {
  id: 'agreement-date',
  validate({ values, evidence, correctedPaths }) {
    return values.effectiveDate === citedDate &&
      evidence['/effectiveDate']?.[0]?.text === excerpt &&
      correctedPaths?.includes('/effectiveDate')
      ? []
      : [{ code: 'date_citation_mismatch', path: '/effectiveDate', severity: 'error' }];
  },
};

type Intake = Awaited<ReturnType<typeof openIntake>>;
type Capture = ReturnType<typeof recordDiagnostics>;
type Request = (
  path: string,
  options?: { token?: string | null; body?: object; method?: string; headers?: Record<string, string> },
) => Promise<Response>;

function journey(
  name: string,
  prove: (context: {
    app: Intake;
    revision: RevisionClaim;
    request: Request;
    reviewPath: string;
    exportRoot: string;
    diagnostics: Capture;
    deniedTokens: string[];
    provider: Awaited<ReturnType<typeof startReducto>>;
  }) => Promise<void>,
  validator = validation,
  recoverKnownJob = false,
  configureAuth?: (
    context: TestContext,
    driver: 'local' | 'postgres',
  ) => Promise<{ env: NodeJS.ProcessEnv; token: string; deniedTokens: string[] }>,
) {
  test(name, async t => {
    await testDatabaseDrivers(t, async (directory, env, driver, context) => {
      const auth = await configureAuth?.(context, driver);
      const root = join(directory, 'input');
      const exportRoot = join(directory, 'exports');
      await mkdir(root);
      await writeFile(join(root, fileName), pdf(rawContent));
      const [file] = (await localSource(root).listPage()).revisions;
      const jobId = 'private-provider-job-reference';
      const result = extraction(jobId, {
        ticket: providerValue,
        effectiveDate: {
          value: initialDate,
          citations: [{ content: excerpt, bbox: { page: 1, left: 0, top: 0.1, width: 0.2, height: 0.03 } }],
        },
      });
      const provider = await startReducto(call => {
        if (call.path === '/extract') {
          return recoverKnownJob ? { httpStatus: 504, body: { error: { job_id: jobId } } } : result;
        }
        if (call.path === `/job/${jobId}`) {
          return { status: 'Completed', type: 'Extract', result };
        }
        return undefined;
      });
      try {
        const diagnostics = recordDiagnostics();
        let clock = Date.now();
        const app = await openIntake({
          root,
          env,
          baseURL: provider.baseURL,
          schema,
          extractionSchema,
          validators: [validator],
          now: () => clock,
          mastraOptions: { observability: diagnostics.observability },
          logger: diagnostics.logger,
          configureServer: runtime => ({
            ...createDocumentServer({
              ...runtime,
              env: auth?.env ?? { DOCUMENT_OPERATOR_TOKENS: JSON.stringify({ maya: mayaToken, theo: theoToken }) },
            }),
            port: 0,
            handleShutdownSignals: false,
          }),
        });
        try {
          const server = await createNodeServer(app.mastra, { isDev: !auth, tools: {} });
          try {
            if (!server.listening) await once(server, 'listening');
            const address = server.address();
            assert.ok(address && typeof address === 'object');
            const baseURL = `http://127.0.0.1:${address.port}`;
            const request: Request = (
              path,
              { token = auth?.token ?? mayaToken, body, method = body ? 'POST' : 'GET', headers: extra } = {},
            ) => {
              const headers = new Headers(extra);
              if (token) headers.set('Authorization', `Bearer ${token}`);
              if (body) headers.set('Content-Type', 'application/json');
              return fetch(new URL(path, baseURL), {
                method,
                headers,
                body: Buffer.isBuffer(body) ? new Uint8Array(body) : body && JSON.stringify(body),
              });
            };
            if (auth && !auth.env.MASTRA_ENVIRONMENT_ID) {
              // The identity provider is unavailable on the first key request.
              assert.equal((await request('/document-scans', { method: 'POST' })).status, 401);
            }
            assert.equal((await request('/document-scans', { method: 'POST' })).status, 202);
            let held: RevisionClaim | undefined;
            if (recoverKnownJob) {
              held = await until(async () => {
                const row = await app.registry.findRevision(identity(file!));
                if (row?.status !== 'held') return;
                const run = await app.worker.getWorkflowRunById(row.runId);
                const store = await app.database.storage.getStore('workflows');
                if (run?.status === 'suspended' && !(await store?.getRunOwnership({ runId: row.runId }))?.live)
                  return row;
              }, 'the original native run to suspend with a known paid job');
              assert.equal((await app.registry.getAttempt(held.id))?.providerJobId, jobId);
              clock += 120_000;
              assert.equal((await request('/document-scans', { method: 'POST' })).status, 202);
            }
            const revision = await until(async () => {
              const row = await app.registry.findRevision(identity(file!));
              if (row?.status !== 'review') return;
              const run = await app.worker.getWorkflowRunById(row.runId);
              const store = await app.database.storage.getStore('workflows');
              const owner = await store?.getRunOwnership({ runId: row.runId });
              if (run?.status === 'suspended' && !owner?.live) return row;
            }, 'the native run to suspend for review');
            assert.equal(revision.status, 'review');
            if (held) {
              assert.equal(revision.id, held.id);
              assert.equal(revision.runId, held.runId);
              assert.deepEqual(
                provider.calls.map(call => call.path),
                ['/upload', '/extract', `/job/${jobId}`],
              );
            }
            await prove({
              app,
              revision,
              request,
              reviewPath: `/document-reviews/${revision.id}`,
              exportRoot,
              diagnostics,
              deniedTokens: auth?.deniedTokens ?? [],
              provider,
            });
          } finally {
            await new Promise<void>((resolve, reject) => {
              server.close(error => (error ? reject(error) : resolve()));
              if ('closeAllConnections' in server) server.closeAllConnections();
            });
          }
        } finally {
          await app.close();
        }
      } finally {
        await provider.close();
      }
    });
  });
}

function decision(revision: RevisionClaim, action: 'correct' | 'acknowledge' | 'reject', reviewVersion = 0) {
  return { action, runId: revision.runId, reviewVersion };
}

async function waitForState(app: Intake, revision: RevisionClaim, state: RevisionClaim['status'], native: string) {
  return until(async () => {
    const row = await app.registry.getRevision(revision.id);
    if (row?.status !== state) return;
    const run = await app.worker.getWorkflowRunById(revision.runId);
    const store = await app.database.storage.getStore('workflows');
    if (run?.status === native && !(await store?.getRunOwnership({ runId: revision.runId }))?.live) return row;
  }, `revision ${state} and native run ${native}`);
}

async function waitForSuspension(app: Intake, revision: RevisionClaim, reason: string) {
  const store = await app.database.storage.getStore('workflows');
  assert.ok(store);
  return until(async () => {
    const run = await app.worker.getWorkflowRunById(revision.runId);
    const step = run?.steps?.['extract-claimed-revision'] as { suspendPayload?: { reason?: string } } | undefined;
    if (
      run?.status === 'suspended' &&
      step?.suspendPayload?.reason === reason &&
      !(await store.getRunOwnership({ runId: revision.runId }))?.live
    )
      return run;
  }, `the original native run to suspend with ${reason}`);
}

async function noExport(app: Intake, revision: RevisionClaim, exportRoot: string) {
  assert.equal(await app.registry.findReceipt(revision.id, 'future-archive'), undefined);
  await assert.rejects(readFile(join(exportRoot, revision.id, 'document.json')), { code: 'ENOENT' });
}

journey(
  'corrects_and_revalidates_same_run',
  async ({ app, revision, request, reviewPath, exportRoot, provider }) => {
    const initial = await request(reviewPath);
    assert.equal(initial.status, 200);
    assert.equal(initial.headers.get('cache-control'), 'no-store');
    const initialEvidence = await initial.json();
    assert.deepEqual(initialEvidence.source, { fileId: fileName, sourceRevision: revision.sourceRevision });
    assert.equal(initialEvidence.original.values.effectiveDate, initialDate);
    assert.equal(initialEvidence.original.evidence['/effectiveDate'][0].text, excerpt);
    assert.equal(initialEvidence.review.issues[0].code, 'date_citation_mismatch');
    const invalidRun = await request(reviewPath + '/decision', {
      body: {
        ...decision(revision, 'reject'),
        runId: randomUUID(),
      },
    });
    assert.equal(invalidRun.status, 404);
    await noExport(app, revision, exportRoot);

    for (const paths of [
      ['effectiveDate'],
      ['/effectiveDate~2'],
      ['/effectiveDate', '/effectiveDate'],
      ['/effectiveDate/year', '/effectiveDate'],
    ]) {
      const invalid = await request(reviewPath + '/decision', {
        body: { ...decision(revision, 'correct'), corrections: paths.map(path => ({ path, value: citedDate })) },
      });
      assert.equal(invalid.status, 400);
      assert.deepEqual(await invalid.json(), { error: 'invalid_decision' });
    }
    const disallowed = await request(reviewPath + '/decision', {
      body: { ...decision(revision, 'correct'), corrections: [{ path: '/unsupported~1field', value: citedDate }] },
    });
    assert.equal(disallowed.status, 400);
    assert.deepEqual(await disallowed.json(), { error: 'correction_path_not_allowed' });
    assert.equal(await app.registry.getStagedDecision(revision.id), undefined);

    const response = await request(reviewPath + '/decision', {
      token: theoToken,
      body: {
        ...decision(revision, 'correct'),
        corrections: [{ path: '/effectiveDate', value: citedDate }],
      },
    });
    assert.equal(response.status, 202);
    const accepted = await response.json();
    assert.equal(accepted.runId, revision.runId);
    await waitForState(app, revision, 'completed', 'success');

    const completed = await (await request(reviewPath)).json();
    assert.equal(completed.runId, revision.runId);
    assert.deepEqual(completed.original, initialEvidence.original);
    assert.deepEqual(completed.review, {
      version: 1,
      values: { ticket: providerValue, effectiveDate: citedDate },
      issues: [],
    });
    const [record] = completed.decisions;
    assert.deepEqual(record && { ...record, decidedAt: undefined }, {
      action: 'correct',
      version: 0,
      correctedPaths: ['/effectiveDate'],
      operatorId: 'theo',
      decidedAt: undefined,
    });
    assert.equal(new Date(record.decidedAt).toISOString(), record.decidedAt);
    assert.equal(await app.registry.getStagedDecision(revision.id), undefined);
    const receipt = await app.registry.findReceipt(revision.id, 'future-archive');
    assert.equal(receipt?.status, 'confirmed');
    assert.equal(receipt?.destinationReference, `${revision.id}/document.json`);
    assert.deepEqual(
      JSON.parse(await readFile(join(exportRoot, receipt!.destinationReference!), 'utf8')).values,
      completed.review.values,
    );
    assert.equal(provider.calls.filter(({ path }) => path === '/extract').length, 1);
    assert.equal((await app.worker.listWorkflowRuns()).total, 1);
  },
  validation,
  true,
);

journey(
  'a suspension for another revision cannot accept a decision',
  async ({ app, revision, request, reviewPath, exportRoot }) => {
    const store = await app.database.storage.getStore('workflows');
    assert.ok(store);
    const key = { workflowName: DOCUMENT_WORKFLOW_ID, runId: revision.runId };
    const snapshot = await store.loadWorkflowSnapshot(key);
    assert.ok(snapshot);
    const step = snapshot.context['extract-claimed-revision'];
    assert.ok(step?.status === 'suspended');
    step.suspendPayload = { reason: 'review_required', revisionId: randomUUID(), reviewVersion: 0 };
    await store.persistWorkflowSnapshot({ ...key, snapshot, expectedStatus: 'suspended' });

    const response = await request(reviewPath + '/decision', { body: decision(revision, 'reject') });
    assert.equal(response.status, 409);
    assert.deepEqual(await response.json(), { error: 'workflow_reconciliation_required' });
    assert.equal((await app.scan()).failed, 1);
    assert.equal((await app.registry.getRevision(revision.id))?.issueCode, 'workflow_reconciliation_required');
    assert.equal(await app.registry.getStagedDecision(revision.id), undefined);
    assert.deepEqual(await app.registry.listReviewDecisions(revision.id), []);
    await noExport(app, revision, exportRoot);
  },
);

journey('hard_constraint_survives_acknowledgement', async ({ app, revision, request, reviewPath, exportRoot }) => {
  assert.equal((await request(reviewPath + '/decision', { body: decision(revision, 'acknowledge') })).status, 202);
  await until(async () => (await app.registry.getReview(revision.id))?.version === 1 || undefined, 'acknowledgement');
  assert.equal((await app.registry.getRevision(revision.id))?.status, 'review');
  assert.equal((await app.registry.getReview(revision.id))?.issues[0]?.code, 'date_citation_mismatch');
  await noExport(app, revision, exportRoot);
  await waitForState(app, revision, 'review', 'suspended');

  assert.equal(
    (
      await request(reviewPath + '/decision', {
        body: {
          ...decision(revision, 'correct', 1),
          corrections: [{ path: '/effectiveDate', value: '2026-01-03' }],
        },
      })
    ).status,
    202,
  );
  await until(
    async () => (await app.registry.getReview(revision.id))?.version === 2 || undefined,
    'incomplete correction',
  );
  await waitForState(app, revision, 'review', 'suspended');
  assert.equal((await app.registry.getReview(revision.id))?.values.effectiveDate, '2026-01-03');
  assert.equal((await app.registry.getReview(revision.id))?.issues[0]?.severity, 'error');
  assert.deepEqual(
    (await app.registry.listReviewDecisions(revision.id)).map(item => item.action),
    ['acknowledge', 'correct'],
  );
  await noExport(app, revision, exportRoot);
});

journey(
  'acknowledging a warning preserves an earlier authorized date correction',
  async ({ app, revision, request, reviewPath, exportRoot }) => {
    const response = await request(reviewPath + '/decision', {
      body: { ...decision(revision, 'correct'), corrections: [{ path: '/effectiveDate', value: citedDate }] },
    });
    assert.equal(response.status, 202);
    await until(async () => (await app.registry.getReview(revision.id))?.version === 1 || undefined, 'date correction');
    await waitForState(app, revision, 'review', 'suspended');
    assert.deepEqual(
      (await app.registry.getReview(revision.id))?.issues.map(issue => issue.severity),
      ['warning'],
    );
    await noExport(app, revision, exportRoot);
    const accepted = await request(reviewPath + '/decision', { body: decision(revision, 'acknowledge', 1) });
    assert.equal(accepted.status, 202);
    await waitForState(app, revision, 'completed', 'success');
    assert.equal((await app.registry.getReview(revision.id))?.version, 2);
    assert.equal(
      JSON.parse(await readFile(join(exportRoot, revision.id, 'document.json'), 'utf8')).values.effectiveDate,
      citedDate,
    );
  },
  {
    id: 'agreement-with-warning',
    validate(record) {
      return [...validation.validate(record), { severity: 'warning', code: 'check_ticket', path: '/ticket' }];
    },
  },
);

journey('rejects_once_without_export', async ({ app, revision, request, reviewPath, exportRoot }) => {
  const attempts = await Promise.all(
    [mayaToken, theoToken].map(token =>
      request(reviewPath + '/decision', { token, body: decision(revision, 'reject') }),
    ),
  );
  assert.deepEqual(attempts.map(response => response.status).sort(), [202, 409]);
  await waitForState(app, revision, 'rejected', 'success');
  const stale = await request(reviewPath + '/decision', {
    body: {
      ...decision(revision, 'correct'),
      corrections: [{ path: '/effectiveDate', value: citedDate }],
    },
  });
  assert.equal(stale.status, 409);
  const records = await app.registry.listReviewDecisions(revision.id);
  assert.deepEqual(
    records.map(item => [item.action, item.operatorId]),
    [['reject', attempts[0].status === 202 ? 'maya' : 'theo']],
  );
  assert.equal((await app.registry.getReview(revision.id))?.values.effectiveDate, initialDate);
  await noExport(app, revision, exportRoot);
});

journey(
  'Studio Form binds decisions to the displayed review without manual versions or JSON corrections',
  async ({ app, revision, request, reviewPath, exportRoot, provider }) => {
    const base = '/api/workflows/extract-document';
    const headers = { 'x-mastra-client-type': 'studio' };
    const capabilities = await request('/api/auth/capabilities', { headers });
    assert.equal((await capabilities.json()).user?.id, 'maya');
    const me = await request('/api/auth/me', { headers, token: theoToken });
    assert.equal((await me.json())?.id, 'theo');
    for (const token of [null, 'invalid']) {
      const anonymous = await request('/api/auth/capabilities', { headers, token });
      assert.equal((await anonymous.json()).user, undefined);
    }
    const recent = async () => {
      const page = await request(base + '/runs?limit=20&offset=0&summary=true', { headers });
      assert.equal(page.status, 200);
      return (await page.json()).runs[0].runId;
    };
    const resume = (id: string, resumeData: object, token = mayaToken) =>
      request(base + '/resume-stream?runId=' + id, {
        token,
        headers,
        body: { step: ['extract-claimed-revision'], resumeData, perStep: false },
      });
    const workflow = await (await request(base, { headers })).json();
    const schema = JSON.parse(workflow.allSteps['extract-claimed-revision'].resumeSchema).json;
    assert.deepEqual(Object.keys(schema.properties), ['decision', 'confirmedValue', 'field']);
    const first = await recent();
    assert.equal(first, revision.runId);
    const correct = { decision: 'Confirm or correct', confirmedValue: citedDate };
    for (const denied of [
      {},
      { decision: correct.decision },
      { ...correct, field: 'ticket' },
      { ...correct, operatorId: 'other' },
      { ...correct, reviewVersion: 0 },
      { ...correct, decision: 'Reject document' },
    ]) {
      assert.equal((await resume(first, denied)).status, 400);
    }
    assert.deepEqual(await app.registry.listReviewDecisions(revision.id), []);
    const invalid = await resume(first, { ...correct, confirmedValue: '2025-06-31', field: 'effectiveDate' });
    assert.equal(invalid.status, 200);
    assert.match(await invalid.text(), /workflow-step-suspended/);
    await waitForState(app, revision, 'review', 'suspended');
    await noExport(app, revision, exportRoot);
    assert.equal((await resume(first, correct)).status, 409);
    const current = await recent();
    assert.notEqual(current, first);
    const lookup = await request(base + '/create-run?runId=' + current, { headers, body: {} });
    assert.equal((await lookup.json()).runId, current);
    const detail = await (await request(base + '/runs/' + current, { headers })).json();
    assert.equal(detail.runId, revision.runId);
    const payload = detail.steps['extract-claimed-revision'].suspendPayload['Review effective date'];
    assert.deepEqual(payload.source, { fileId: fileName, sourceRevision: revision.sourceRevision });
    assert.equal(payload.decisions.length, 1);
    assert.equal(payload.original.evidence['/effectiveDate'][0].text, excerpt);
    assert.equal(payload.review.values.effectiveDate, '2025-06-31');
    const fixed = await resume(current, correct, theoToken);
    assert.equal(fixed.status, 200);
    assert.match(await fixed.text(), /workflow-finish/);
    await waitForState(app, revision, 'completed', 'success');
    const saved = await (await request(reviewPath)).json();
    assert.equal(saved.review.values.effectiveDate, citedDate);
    assert.equal(saved.original.values.effectiveDate, initialDate);
    assert.deepEqual(
      saved.decisions.map((d: { operatorId: string }) => d.operatorId),
      ['maya', 'theo'],
    );
    assert.equal(provider.calls.filter(call => call.path === '/extract').length, 1);
    assert.equal((await resume(current, correct)).status, 409);
  },
);

journey(
  'Studio rejects a document without exporting or requiring correction fields',
  async ({ app, revision, request, exportRoot }) => {
    const response = await request('/api/workflows/extract-document/resume-stream?runId=' + revision.runId, {
      body: {
        step: ['extract-claimed-revision'],
        resumeData: { decision: 'Reject document', field: '', confirmedValue: '' },
      },
    });
    assert.equal(response.status, 200);
    await response.text();
    await waitForState(app, revision, 'rejected', 'success');
    await noExport(app, revision, exportRoot);
    assert.equal((await app.registry.listReviewDecisions(revision.id))[0]?.action, 'reject');
  },
);

journey(
  'Studio resumes the same suspended extraction with an authenticated, versioned decision',
  async ({ app, revision, request, reviewPath, exportRoot, provider }) => {
    const base = '/api/workflows/extract-document';
    const query = '?runId=' + revision.runId;
    const resume = (resumeData: object, token = mayaToken) =>
      request(base + '/resume-stream' + query, {
        token,
        body: {
          step: ['extract-claimed-revision'],
          resumeData,
          perStep: false,
          requestContext: { operatorId: 'untrusted' },
        },
      });
    for (const route of ['/create-run', '/resume-stream']) {
      for (const suffix of ['', query + '&runId=' + randomUUID()]) {
        const ambiguous = await request(base + route + suffix, { body: {} });
        assert.equal(ambiguous.status, 400);
        assert.deepEqual(await ambiguous.json(), { error: 'existing_run_required' });
      }
    }
    const lookup = await request(base + '/create-run' + query, { body: {} });
    assert.equal(lookup.status, 200);
    assert.equal((await lookup.json()).runId, revision.runId);
    assert.equal((await request(base + '/create-run?runId=' + randomUUID(), { body: {} })).status, 404);
    const detail = await request(base + '/runs/' + revision.runId);
    assert.equal(detail.headers.get('cache-control'), 'no-store');
    const payload = (await detail.json()).steps['extract-claimed-revision'].suspendPayload;
    assert.equal(payload.reviewVersion, 0);
    assert.equal(payload.review.issues[0].path, '/effectiveDate');
    assert.equal(payload.original.evidence['/effectiveDate'][0].text, excerpt);
    const correct = {
      action: 'correct',
      reviewVersion: 0,
      corrections: [{ path: '/effectiveDate', value: citedDate }],
    };
    for (const denied of [
      { ...correct, operatorId: 'forged' },
      { decisionId: randomUUID() },
      { ...correct, corrections: [{ path: '/ticket', value: 'x' }] },
    ]) {
      assert.equal((await resume(denied)).status, 400);
    }
    assert.equal(
      (await request(base + '/resume-stream' + query, { body: { step: ['other'], resumeData: correct } })).status,
      400,
    );
    assert.equal((await resume({ ...correct, reviewVersion: 1 })).status, 409);
    assert.deepEqual(await app.registry.listReviewDecisions(revision.id), []);
    const invalid = await resume({ ...correct, corrections: [{ path: '/effectiveDate', value: 'not-a-date' }] });
    assert.equal(invalid.status, 200);
    const suspended = await invalid.text();
    assert.match(suspended, /workflow-step-suspended/);
    await waitForState(app, revision, 'review', 'suspended');
    await noExport(app, revision, exportRoot);
    assert.equal((await resume(correct)).status, 409);
    const fixed = await resume({ ...correct, reviewVersion: 1 }, theoToken);
    assert.equal(fixed.status, 200);
    const chunks = (await fixed.text())
      .split('\x1e')
      .filter(Boolean)
      .map(value => JSON.parse(value));
    assert.ok(chunks.some(c => c.type === 'workflow-finish' && c.payload.workflowStatus === 'success'));
    await waitForState(app, revision, 'completed', 'success');
    const saved = await (await request(reviewPath)).json();
    assert.equal(saved.runId, revision.runId);
    assert.equal(saved.original.values.effectiveDate, initialDate);
    assert.deepEqual(
      saved.decisions.map((d: { operatorId: string }) => d.operatorId),
      ['maya', 'theo'],
    );
    assert.equal(saved.review.values.effectiveDate, citedDate);
    assert.equal(provider.calls.filter(call => call.path === '/extract').length, 1);
    assert.equal((await resume({ ...correct, reviewVersion: 2 })).status, 409);
    const store = await app.database.storage.getStore('workflows');
    const snapshot = JSON.stringify(
      await store?.getWorkflowRunById({ workflowName: DOCUMENT_WORKFLOW_ID, runId: revision.runId }),
    );
    for (const secret of [excerpt, providerValue, citedDate, 'not-a-date', 'untrusted'])
      assert.ok(!snapshot.includes(secret));
  },
);

journey('protects_evidence_and_direct_resume', async ({ app, revision, request, reviewPath, exportRoot }) => {
  const native = `/api/workflows/${DOCUMENT_WORKFLOW_ID}`;
  const runQuery = `?runId=${revision.runId}`;
  const accesses = [
    [reviewPath, 'GET'],
    [reviewPath + '/decision', 'POST'],
    [`${native}/runs/${revision.runId}`, 'GET'],
    [native + '/runs', 'GET'],
    [native + '/start' + runQuery, 'POST'],
    [native + '/retry' + runQuery, 'POST'],
    [native + '/resume' + runQuery, 'POST'],
    [native + '/resume-async' + runQuery, 'POST'],
    [native + '/resume-no-wait' + runQuery, 'POST'],
    [native + '/resume-stream' + runQuery, 'POST'],
    [native + '/restart' + runQuery, 'POST'],
    [native + '/time-travel' + runQuery, 'POST'],
    [`${native}/runs/${revision.runId}/steps/execute`, 'POST'],
    ['/__restart-active-workflow-runs', 'POST'],
  ];
  for (const [path, method] of accesses) {
    for (const token of [null, 'incorrect-test-token']) {
      const denied = await request(path!, { method, token });
      assert.equal(denied.status, 401, `${method} ${path}`);
      const body = await denied.text();
      assert.equal(body.includes(excerpt) || body.includes(providerValue) || body.includes(revision.id), false);
    }
  }

  for (const path of [native + '/create-run', native + '/resume-stream', native + '/runs/' + revision.runId]) {
    const denied = await request(path + runQuery, { method: 'PUT' });
    assert.equal(denied.status, 403);
    assert.deepEqual(await denied.json(), { error: 'document_route_required' });
  }

  const signedRead = await request(`${native}/runs/${revision.runId}`);
  assert.equal(signedRead.status, 200);
  assert.equal((await signedRead.json()).status, 'suspended');
  const signedMutation = await request(native + '/resume' + runQuery, { body: { resumeData: {} } });
  assert.equal(signedMutation.status, 403);
  assert.deepEqual(await app.registry.getRevision(revision.id), revision);
  assert.equal((await app.registry.getReview(revision.id))?.version, 0);
  assert.equal(await app.registry.getStagedDecision(revision.id), undefined);
  assert.deepEqual(await app.registry.listReviewDecisions(revision.id), []);
  await noExport(app, revision, exportRoot);

  const store = await app.database.storage.getStore('workflows');
  assert.ok(store);
  await store.deleteWorkflowRunById({
    workflowName: DOCUMENT_WORKFLOW_ID,
    runId: revision.runId,
    expectedStatus: 'suspended',
  });
  assert.equal(await store.getWorkflowRunById({ workflowName: DOCUMENT_WORKFLOW_ID, runId: revision.runId }), null);
  const unavailable = await request(reviewPath + '/decision', { body: decision(revision, 'reject') });
  assert.equal(unavailable.status, 409);
  assert.deepEqual(await unavailable.json(), { error: 'workflow_reconciliation_required' });
  assert.equal((await app.scan()).failed, 1);
  const after = await (await request(reviewPath)).json();
  assert.equal(after.issueCode, 'workflow_reconciliation_required');
  assert.equal(after.review.version, 0);
  assert.deepEqual(after.decisions, []);
  assert.equal(after.original.evidence['/effectiveDate'][0].text, excerpt);
  assert.equal(await app.registry.getStagedDecision(revision.id), undefined);
  assert.equal(await store.getWorkflowRunById({ workflowName: DOCUMENT_WORKFLOW_ID, runId: revision.runId }), null);
  await noExport(app, revision, exportRoot);
});

test('retry removes only abandoned local staging files for that revision', async t => {
  const root = await mkdtemp(join(tmpdir(), 'staging-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const record = {
    revisionId: randomUUID(),
    schemaVersion: 'v1',
    source: { fileId: 'order.pdf', sourceRevision: '1' },
    values: { order: 'private' },
  };
  const prefix = join(root, `.${record.revisionId}.`);
  const abandoned = await mkdtemp(prefix + '2147483647.');
  const active = await mkdtemp(prefix + process.pid + '.');
  const legacy = await mkdtemp(prefix);
  const unrelated = await mkdtemp(join(root, `.${randomUUID()}.2147483647.`));
  for (const path of [abandoned, active, legacy, unrelated]) await writeFile(join(path, 'document.json'), 'private');
  await utimes(legacy, 0, 0);
  await utimes(active, 0, 0);
  await new LocalJsonDestination('archive', root).deliver(record);
  await assert.rejects(stat(legacy), { code: 'ENOENT' });
  await assert.rejects(stat(abandoned), { code: 'ENOENT' });
  for (const path of [active, unrelated]) assert.equal(await readFile(join(path, 'document.json'), 'utf8'), 'private');
});

test('JSON publication and recovery only need traversal above an existing export directory', async t => {
  const parent = await mkdtemp(join(tmpdir(), 'private-exports-'));
  t.after(async () => {
    await chmod(parent, 0o700);
    await rm(parent, { recursive: true, force: true });
  });
  const existing = join(parent, 'exports');
  await mkdir(existing, { mode: 0o700 });
  await chmod(parent, 0o111);
  try {
    await readdir(parent);
    return t.skip('The process can list the export parent despite mode 0111.');
  } catch (error) {
    assert.ok(error instanceof Error && 'code' in error && error.code === 'EACCES');
  }
  for (const root of [existing, join(existing, 'year', 'month', 'invoices')]) {
    const record = {
      revisionId: randomUUID(),
      schemaVersion: 'v1',
      source: { fileId: 'invoice.pdf', sourceRevision: '1' },
      values: { invoice: 'INV-2041' },
    };
    const destination = () => new LocalJsonDestination('archive', root);
    const reference = `${record.revisionId}/document.json`;
    const results = await Promise.allSettled([destination().deliver(record), destination().deliver(record)]);
    for (const result of results) assert.deepEqual(result, { status: 'fulfilled', value: reference });
    assert.equal(await destination().find(record), reference);
    assert.deepEqual(await readdir(root), [record.revisionId]);
    assert.deepEqual(JSON.parse(await readFile(join(root, reference), 'utf8')), record);
  }
});

async function interruptPublication(directory: string, env: NodeJS.ProcessEnv, root: string, baseURL: string) {
  const fixture = fileURLToPath(new URL('./fixtures/run-intake.ts', import.meta.url));
  const child = fork(fixture, [root, baseURL, '', 'export'], {
    cwd: directory,
    env: { PATH: process.env.PATH, MASTRA_TELEMETRY_DISABLED: '1', ...env },
    stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
  });
  const exited = once(child, 'exit');
  try {
    const [checkpoint] = await Promise.race([
      once(child, 'message', { signal: AbortSignal.timeout(15_000) }),
      exited.then(() => {
        throw new Error('Worker exited before publication.');
      }),
    ]);
    assert.equal(checkpoint, 'export');
    child.kill('SIGKILL');
    const [, signal] = await exited;
    assert.equal(signal, 'SIGKILL');
  } finally {
    if (child.pid && child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await exited;
  }
}

test('reconciles_atomic_json_without_extraction', async t => {
  await testDatabaseDrivers(t, async (directory, env) => {
    const root = join(directory, 'input');
    const exportRoot = join(directory, 'exports');
    await mkdir(root);
    await writeFile(join(root, fileName), pdf(rawContent));
    const [file] = (await localSource(root).listPage()).revisions;
    const provider = await startReducto();
    try {
      await interruptPublication(directory, env, root, provider.baseURL);
      let clock = Date.now();
      const app = await openIntake({ root, env, baseURL: provider.baseURL, now: () => clock });
      try {
        const pending = await app.registry.findRevision(identity(file!));
        assert.ok(pending);
        assert.equal(pending.status, 'exporting');
        const receipt = await app.registry.findReceipt(pending.id, 'future-archive');
        assert.equal(receipt?.status, 'pending');
        assert.equal(receipt?.destinationReference, null);
        const destination = join(exportRoot, pending.id, 'document.json');
        const original = await readFile(destination);
        assert.deepEqual(await readdir(exportRoot), [pending.id]);
        assert.deepEqual(await readdir(join(exportRoot, pending.id)), ['document.json']);
        assert.equal((await stat(destination)).mode & 0o777, 0o600);
        const values: JsonObject = JSON.parse(original.toString()).values;
        assert.deepEqual(values, (await app.registry.getReview(pending.id))?.values);
        assert.equal(provider.calls.filter(call => call.path === '/extract').length, 1);

        const store = await app.database.storage.getStore('workflows');
        assert.ok(store);
        const owner = await store.getRunOwnership({ runId: pending.runId });
        // Simulate expiry of the dead worker's fence while keeping its running snapshot intact.
        if (owner?.live) assert.equal(await store.releaseRunOwnership(owner), true);
        await writeFile(destination, '{"different":"external record"}\n');
        const getRevision = app.registry.getRevision.bind(app.registry);
        let firstRestartReadFailed = false;
        app.registry.getRevision = async revisionId => {
          if (revisionId === pending.id && !firstRestartReadFailed) {
            firstRestartReadFailed = true;
            throw new Error('Simulated first registry read failure during native restart.');
          }
          return getRevision(revisionId);
        };
        await app.mastra.restartAllActiveWorkflowRuns();
        await waitForSuspension(app, pending, 'storage_unavailable');
        assert.ok(firstRestartReadFailed);
        assert.equal((await app.registry.getRevision(pending.id))?.status, 'exporting');
        assert.equal((await app.registry.findReceipt(pending.id, 'future-archive'))?.status, 'pending');
        assert.equal(await readFile(destination, 'utf8'), '{"different":"external record"}\n');

        await app.scan();
        await waitForSuspension(app, pending, 'delivery_pending');
        assert.equal((await app.registry.getRevision(pending.id))?.issueCode, 'destination_conflict');
        assert.equal((await app.registry.findReceipt(pending.id, 'future-archive'))?.status, 'pending');
        assert.equal(await readFile(destination, 'utf8'), '{"different":"external record"}\n');

        await writeFile(destination, original);
        await app.scan();
        await waitForState(app, pending, 'completed', 'success');
        const recovered = await app.registry.findReceipt(pending.id, 'future-archive');
        assert.equal(recovered?.status, 'confirmed');
        assert.equal(recovered?.destinationReference, `${pending.id}/document.json`);
        assert.deepEqual(await readFile(destination), original);
        assert.deepEqual(await readdir(exportRoot), [pending.id]);
        assert.deepEqual(
          provider.calls.map(call => call.path),
          ['/upload', '/extract'],
        );
        assert.equal((await app.worker.listWorkflowRuns()).total, 1);

        const completeDelivery = app.registry.completeDelivery.bind(app.registry);
        let confirmationAttempts = 0;
        app.registry.completeDelivery = async (revision, destinationId, reference) => {
          confirmationAttempts++;
          if (confirmationAttempts === 1) {
            const published = JSON.parse(await readFile(join(exportRoot, reference), 'utf8'));
            assert.equal(published.revisionId, revision.id);
            throw new Error('Simulated receipt transaction failure after publication.');
          }
          const confirmed = await completeDelivery(revision, destinationId, reference);
          if (confirmed && confirmationAttempts === 2)
            throw new Error('Simulated lost receipt commit acknowledgement.');
          return confirmed;
        };
        await writeFile(join(root, 'live-storage-retry.pdf'), pdf('second distinct document'));
        const liveFile = (await localSource(root).listPage()).revisions.find(
          file => file.fileId === 'live-storage-retry.pdf',
        );
        assert.ok(liveFile);
        assert.equal((await app.scan()).queued, 1);
        const live = await until(
          () => app.registry.findRevision(identity(liveFile)),
          'the newly dispatched live revision',
        );
        await waitForSuspension(app, live, 'storage_unavailable');
        assert.equal(confirmationAttempts, 1);
        assert.notEqual(live.runId, pending.runId);
        const liveDestination = join(exportRoot, live.id, 'document.json');
        const published = await readFile(liveDestination);
        assert.equal(JSON.parse(published.toString()).revisionId, live.id);
        assert.equal((await app.registry.findReceipt(live.id, 'future-archive'))?.status, 'pending');
        assert.deepEqual(
          provider.calls.map(call => call.path),
          ['/upload', '/extract', '/upload', '/extract'],
        );
        await app.scan();
        await until(
          async () => (await app.registry.getRevision(live.id))?.status === 'completed' || undefined,
          'the receipt commit whose acknowledgement is lost',
        );
        await waitForSuspension(app, live, 'storage_unavailable');
        assert.equal((await app.registry.getRevision(live.id))?.holdsCapacity, 0);
        assert.equal((await app.registry.findReceipt(live.id, 'future-archive'))?.status, 'confirmed');
        await app.scan();
        await waitForState(app, live, 'completed', 'success');
        assert.equal(confirmationAttempts, 2);
        const liveReceipt = await app.registry.findReceipt(live.id, 'future-archive');
        assert.equal(liveReceipt?.status, 'confirmed');
        assert.equal(liveReceipt?.destinationReference, `${live.id}/document.json`);
        assert.deepEqual(await readFile(liveDestination), published);
        assert.deepEqual(await readdir(join(exportRoot, live.id)), ['document.json']);
        assert.deepEqual(
          provider.calls.map(call => call.path),
          ['/upload', '/extract', '/upload', '/extract'],
        );
        assert.equal((await app.worker.listWorkflowRuns()).total, 2);

        const finishWork = app.registry.finishWork.bind(app.registry);
        let extractionAcknowledgementLost = false;
        app.registry.finishWork = async (...args) => {
          const persisted = await finishWork(...args);
          if (persisted && 'result' in args[1] && !extractionAcknowledgementLost) {
            extractionAcknowledgementLost = true;
            throw new Error('Simulated lost extraction commit acknowledgement.');
          }
          return persisted;
        };
        await writeFile(join(root, 'lost-extraction-ack.pdf'), pdf('third distinct document'));
        const lostFile = (await localSource(root).listPage()).revisions.find(
          file => file.fileId === 'lost-extraction-ack.pdf',
        );
        assert.ok(lostFile);
        assert.equal((await app.scan()).queued, 1);
        const lost = await until(
          () => app.registry.findRevision(identity(lostFile)),
          'the lost-acknowledgement revision',
        );
        await waitForSuspension(app, lost, 'storage_unavailable');
        assert.ok(extractionAcknowledgementLost);
        assert.equal((await app.registry.getRevision(lost.id))?.status, 'validation_pending');
        const extraction = await app.registry.getAttempt(lost.id);
        assert.equal(extraction?.status, 'completed');
        await noExport(app, lost, exportRoot);
        assert.equal(provider.calls.filter(call => call.path === '/extract').length, 3);
        await app.scan();
        await waitForState(app, lost, 'completed', 'success');
        assert.deepEqual(await app.registry.getAttempt(lost.id), extraction);
        assert.equal((await app.registry.findReceipt(lost.id, 'future-archive'))?.status, 'confirmed');
        assert.equal(provider.calls.filter(call => call.path === '/extract').length, 3);

        let dispatchReadFailed = false;
        app.registry.getRevision = async revisionId => {
          const row = await getRevision(revisionId);
          if (row?.fileId === 'early-storage-retry.pdf' && !dispatchReadFailed) {
            dispatchReadFailed = true;
            throw new Error('Simulated first registry read failure before processing.');
          }
          return row;
        };
        await writeFile(join(root, 'early-storage-retry.pdf'), pdf('fourth distinct document'));
        const earlyFile = (await localSource(root).listPage()).revisions.find(
          file => file.fileId === 'early-storage-retry.pdf',
        );
        assert.ok(earlyFile);
        assert.equal((await app.scan()).queued, 1);
        const early = await until(() => app.registry.findRevision(identity(earlyFile)), 'the early dispatch revision');
        await waitForSuspension(app, early, 'storage_unavailable');
        assert.ok(dispatchReadFailed);
        assert.equal((await app.registry.getRevision(early.id))?.status, 'dispatching');
        assert.equal(await app.registry.getAttempt(early.id), undefined);
        assert.equal((await app.scan()).queued, 0);
        clock += 120_000;
        assert.equal((await app.scan()).queued, 1);
        await waitForState(app, early, 'completed', 'success');
        assert.equal((await app.registry.findReceipt(early.id, 'future-archive'))?.status, 'confirmed');
        assert.deepEqual(
          provider.calls.map(call => call.path),
          ['/upload', '/extract', '/upload', '/extract', '/upload', '/extract', '/upload', '/extract'],
        );
        assert.equal((await app.worker.listWorkflowRuns()).total, 4);
      } finally {
        await app.close();
      }
    } finally {
      await provider.close();
    }
  });
});

journey(
  'keeps_content_out_of_telemetry_and_snapshots',
  async ({ app, revision, request, reviewPath, diagnostics, exportRoot }) => {
    const malformed = Buffer.from(
      JSON.stringify({ ...decision(revision, 'correct'), corrections: [{ path: '/ticket', value: correctionValue }] }),
    );
    malformed[malformed.indexOf(correctionValue)] = 0xff;
    const invalid = await request(reviewPath + '/decision', { body: malformed });
    assert.equal(invalid.status, 400);
    assert.deepEqual(await invalid.json(), { error: 'invalid_decision' });
    assert.equal(await app.registry.getStagedDecision(revision.id), undefined);
    const rejectedInput = await request(reviewPath + '/decision', {
      body: {
        ...decision(revision, 'correct'),
        reviewerId: mayaToken,
        corrections: [{ path: '/ticket', value: correctionValue }],
      },
    });
    assert.equal(rejectedInput.status, 400);
    const errorBody = await rejectedInput.text();
    assert.deepEqual(JSON.parse(errorBody), { error: 'invalid_decision' });

    const providerOriginal = await app.registry.getAttempt(revision.id);
    const accepted = await request(reviewPath + '/decision', {
      body: {
        ...decision(revision, 'correct'),
        corrections: [{ path: '/ticket', value: correctionValue }],
      },
    });
    assert.equal(accepted.status, 202);
    const decisionReference = (await accepted.json()).decisionId;
    const store = await app.database.storage.getStore('workflows');
    assert.ok(store);
    const snapshot = await until(async () => {
      const raw = await store.getWorkflowRunById({ workflowName: DOCUMENT_WORKFLOW_ID, runId: revision.runId });
      const value = JSON.stringify(raw);
      return value.includes('validation_unavailable') && value.includes(decisionReference) ? value : undefined;
    }, 'opaque review reference and safe diagnostic in storage');
    await waitForState(app, revision, 'review', 'suspended');
    const afterFailure = await app.registry.getReview(revision.id);
    assert.equal(afterFailure?.version, 1);
    assert.equal(afterFailure?.values.ticket, providerValue);
    assert.deepEqual(
      afterFailure?.issues.map(issue => issue.code),
      ['ticket_review'],
    );
    assert.equal(await app.registry.getStagedDecision(revision.id), undefined);
    assert.deepEqual(
      (await app.registry.listReviewDecisions(revision.id)).map(({ decidedAt, ...item }) => item),
      [{ version: 0, operatorId: 'maya', action: 'correct', correctedPaths: [], issueCode: 'validation_unavailable' }],
    );
    const staleDecision = await request(reviewPath + '/decision', { body: decision(revision, 'reject') });
    assert.equal(staleDecision.status, 409);

    const replacement = await request(reviewPath + '/decision', {
      token: theoToken,
      body: {
        ...decision(revision, 'correct', 1),
        corrections: [{ path: '/ticket', value: replacementValue }],
      },
    });
    assert.equal(replacement.status, 202);
    await until(
      async () => (await app.registry.getReview(revision.id))?.version === 2 || undefined,
      'replacement decision',
    );
    await waitForState(app, revision, 'review', 'suspended');
    const replacementSnapshot = await store.getWorkflowRunById({
      workflowName: DOCUMENT_WORKFLOW_ID,
      runId: revision.runId,
    });
    assert.ok(replacementSnapshot?.snapshot);
    assert.equal((await app.registry.getReview(revision.id))?.values.ticket, replacementValue);
    assert.deepEqual(await app.registry.getAttempt(revision.id), providerOriginal);
    await noExport(app, revision, exportRoot);

    assert.equal((await request(reviewPath + '/decision', { body: decision(revision, 'reject', 2) })).status, 202);
    await waitForState(app, revision, 'rejected', 'success');
    assert.deepEqual(
      (await app.registry.listReviewDecisions(revision.id)).map(item => [item.action, item.operatorId]),
      [
        ['correct', 'maya'],
        ['correct', 'theo'],
        ['reject', 'maya'],
      ],
    );
    assert.deepEqual(await app.registry.getAttempt(revision.id), providerOriginal);
    const terminalSnapshot = await store.getWorkflowRunById({
      workflowName: DOCUMENT_WORKFLOW_ID,
      runId: revision.runId,
    });
    const scanRuns = await app.mastra.getWorkflow(SCAN_WORKFLOW_ID).listWorkflowRuns();
    assert.match(snapshot, new RegExp(revision.id));
    assert.match(snapshot, new RegExp(revision.runId));
    assert.ok(diagnostics.logs.some(entry => entry.includes('validation_unavailable') && entry.includes(revision.id)));
    assert.ok(diagnostics.spans.some(entry => entry.includes('validation_unavailable') && entry.includes(revision.id)));
    const captured: string = JSON.stringify({
      snapshot,
      replacementSnapshot,
      terminalSnapshot,
      scanRuns,
      errorBody,
      logs: diagnostics.logs,
      spans: diagnostics.spans,
    });
    for (const marker of [
      mayaToken,
      theoToken,
      'reducto-test-key',
      rawContent,
      fileName,
      excerpt,
      providerValue,
      correctionValue,
      replacementValue,
      'private-provider-job-reference',
    ]) {
      assert.equal(captured.includes(marker), false, 'private application data reached diagnostics');
    }
    assert.equal(await app.registry.getStagedDecision(revision.id), undefined);
    await noExport(app, revision, exportRoot);
  },
  {
    id: 'private-diagnostic-fixture',
    validate({ values, evidence }) {
      if (values.ticket === correctionValue) {
        throw new Error(`Private validation detail: ${values.ticket} ${evidence['/effectiveDate']?.[0]?.text}`);
      }
      return [{ code: 'ticket_review', severity: 'error', path: '/ticket' }];
    },
  },
);

journey(
  'production operators need a signed access token and project membership',
  async ({ app, revision, request, reviewPath, deniedTokens }) => {
    const path = reviewPath + '/decision';
    const body = decision(revision, 'reject');
    for (const token of [null, mayaToken, ...deniedTokens]) {
      assert.equal((await request(reviewPath, { token })).status, 401);
      assert.equal((await request(path, { token, body })).status, 401);
      assert.equal((await request('/document-scans', { token, method: 'POST' })).status, 401);
    }
    assert.equal((await request(reviewPath)).status, 200);
    assert.equal((await request('/api/workflows/extract-document/runs')).status, 200);
    assert.equal((await request('/api/workflows/extract-document/resume', { body: {} })).status, 403);
    assert.equal((await request(path, { body })).status, 202);
    await waitForState(app, revision, 'rejected', 'success');
    assert.deepEqual(
      (await app.registry.listReviewDecisions(revision.id)).map(d => d.operatorId),
      ['reviewer-1'],
    );
  },
  validation,
  false,
  async (context, driver) => {
    const alg = driver === 'local' ? 'ES256' : 'RS256';
    const issuer = 'https://identity.example.org/';
    const audience = 'documents-api';
    const jwksUrl = issuer + 'keys';
    const subject = 'provider|user-42';
    const { publicKey, privateKey } = await generateKeyPair(alg);
    const jwks = { keys: [{ ...(await exportJWK(publicKey)), kid: 'primary', alg }] };
    let available = false;
    const keys = createServer((_req, res) => {
      if (!available) {
        available = true;
        res.writeHead(503).end();
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(jwks));
    });
    keys.listen(0, '127.0.0.1');
    await once(keys, 'listening');
    context.after(() => {
      keys.close();
      keys.closeAllConnections();
    });
    const address = keys.address();
    assert.ok(address && typeof address === 'object');
    const send = globalThis.fetch;
    context.mock.method(globalThis, 'fetch', ((input, init) => {
      const url = new URL(input instanceof Request ? input.url : input);
      if (url.href === jwksUrl) return send(`http://127.0.0.1:${address.port}/keys`, init);
      assert.equal(url.hostname, '127.0.0.1');
      return send(input, init);
    }) satisfies typeof fetch);
    const now = Math.floor(Date.now() / 1000);
    const issue = (claims: object, key = privateKey, typ = 'at+jwt') =>
      new SignJWT({
        iss: issuer,
        aud: audience,
        sub: subject,
        exp: now + 3600,
        ...claims,
      })
        .setProtectedHeader({ alg, kid: 'primary', typ })
        .sign(key);
    return {
      env: {
        NODE_ENV: 'production',
        MASTRA_HOST: '127.0.0.1',
        DOCUMENT_OPERATOR_TOKENS: JSON.stringify({ maya: mayaToken }),
        DOCUMENT_OPERATOR_AUTH: JSON.stringify({ issuer, audience, jwksUrl, operators: { 'reviewer-1': subject } }),
      },
      token: await issue({}),
      deniedTokens: await Promise.all([
        issue({ sub: 'someone-else' }),
        issue({ iss: 'https://other.example.org/' }),
        issue({ aud: 'other-api' }),
        issue({ exp: now - 60 }),
        issue({ exp: undefined }),
        issue({ nbf: now + 3600 }),
        issue({ token_use: 'id' }),
        issue({}, privateKey, 'id_token'),
        issue({}, (await generateKeyPair(alg)).privateKey),
      ]),
    };
  },
);

journey(
  'Mastra Platform authenticates organization sessions and personal tokens with role and key restrictions',
  async ({ app, request, revision, reviewPath, deniedTokens }) => {
    const path = reviewPath + '/decision';
    const body = decision(revision, 'reject');
    const studioPath = '/api/workflows/extract-document/resume-stream?runId=' + revision.runId;
    const studioBody = { step: ['extract-claimed-revision'], resumeData: { decision: 'Acknowledge warnings' } };
    const login = await request('/api/auth/sso/login', { token: null });
    assert.equal(login.status, 200);
    assert.equal(new URL((await login.json()).url).searchParams.get('organization_id'), 'org_documents');
    for (const token of [null, mayaToken, ...deniedTokens]) {
      assert.equal((await request(reviewPath, { token })).status, 401);
      assert.equal((await request('/document-scans', { token, method: 'POST' })).status, 401);
      assert.equal((await request(path, { token, body })).status, 401);
    }
    for (const token of ['sk_viewer', 'sk_member', 'sk_readonly']) {
      assert.equal((await request(reviewPath, { token })).status, 200);
      assert.equal((await request(path, { token, body })).status, 403);
      assert.equal((await request(studioPath, { token, body: studioBody })).status, 403);
      if (token !== 'sk_member')
        assert.equal((await request('/document-scans', { token, method: 'POST' })).status, 403);
    }
    assert.equal((await request(reviewPath, { token: 'sk_empty' })).status, 403);
    assert.equal((await request('/api/workflows/extract-document/runs', { token: 'sk_empty' })).status, 403);
    assert.equal((await request('/api/workflows/extract-document/runs', { token: 'sk_readonly' })).status, 200);
    assert.equal((await request('/api/workflows/extract-document/runs')).status, 200);
    assert.equal(
      (await request('/api/workflows/extract-document/resume', { token: 'sk_admin', body: {} })).status,
      403,
    );
    const cookie = '__Host-wos-session=admin-session';
    const session = { token: null, headers: { cookie } };
    assert.equal((await request(reviewPath, session)).status, 200);
    assert.equal((await request('/api/auth/me', session)).status, 200);
    assert.equal(
      (await request(path, { token: null, headers: { cookie, 'sec-fetch-site': 'cross-site' }, body })).status,
      403,
    );
    assert.equal(
      (
        await request(studioPath, {
          token: null,
          headers: { cookie, 'sec-fetch-site': 'cross-site' },
          body: studioBody,
        })
      ).status,
      403,
    );
    assert.deepEqual(await app.registry.listReviewDecisions(revision.id), []);
    const stream = await request(studioPath, {
      token: null,
      headers: { cookie, 'sec-fetch-site': 'same-origin' },
      body: studioBody,
    });
    assert.equal(stream.status, 200);
    assert.match(await stream.text(), /workflow-step-suspended/);
    await waitForSuspension(app, revision, 'review_required');
    assert.equal((await app.registry.getReview(revision.id))?.version, 1);
    assert.equal(
      (
        await request(path, {
          token: null,
          headers: { cookie, 'sec-fetch-site': 'same-origin' },
          body: decision(revision, 'reject', 1),
        })
      ).status,
      202,
    );
    await waitForState(app, revision, 'rejected', 'success');
    assert.deepEqual(
      (await app.registry.listReviewDecisions(revision.id)).map(d => d.operatorId),
      ['user_platform_admin', 'user_platform_admin'],
    );
  },
  validation,
  false,
  async context => {
    const organizationId = 'org_documents';
    const projectId = 'project_documents';
    const verifier = createServer((req, res) => {
      const reply = (data: object) =>
        res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(data));
      const member = {
        organizationId,
        memberOrgIds: [organizationId],
        user: { id: 'user_platform_admin' },
        role: 'admin',
      };
      if (req.url === '/auth/me' && req.headers.cookie === 'wos-session=admin-session') return reply(member);
      if (req.url === '/auth/verify' && req.headers['x-organization-id'] === organizationId) {
        const key = req.headers.authorization?.slice(7);
        if (key === 'sk_outside') return reply({ ...member, memberOrgIds: ['another-org'] });
        if (key === 'sk_other_org') return reply({ ...member, organizationId: 'another-org' });
        if (key === 'sk_unknown') return reply({ ...member, role: 'unknown' });
        if (key === 'sk_member' || key === 'sk_viewer' || key === 'sk_admin')
          return reply({ ...member, user: { id: key.slice(3) + '-id' }, role: key.slice(3) });
        if (key === 'sk_other_project' || key === 'sk_empty' || key === 'sk_readonly') {
          const projects = [key === 'sk_other_project' ? 'other' : projectId];
          const permissions = key === 'sk_empty' ? [] : ['workflows:read'];
          return reply({ ...member, apiKey: { id: 'key', scope: { projects, permissions } } });
        }
      }
      res.writeHead(401).end();
    });
    verifier.listen(0, '127.0.0.1');
    await once(verifier, 'listening');
    context.after(() => {
      verifier.close();
      verifier.closeAllConnections();
    });
    const address = verifier.address();
    assert.ok(address && typeof address === 'object');
    const send = globalThis.fetch;
    context.mock.method(globalThis, 'fetch', ((input, init) => {
      const url = new URL(input instanceof Request ? input.url : input);
      if (url.origin === 'https://platform.mastra.ai')
        return send(`http://127.0.0.1:${address.port}${url.pathname.slice(3)}`, init);
      assert.equal(url.hostname, '127.0.0.1');
      return send(input, init);
    }) satisfies typeof fetch);
    return {
      env: {
        NODE_ENV: 'production',
        MASTRA_HOST: '127.0.0.1',
        MASTRA_ENVIRONMENT_ID: 'production',
        MASTRA_ORGANIZATION_ID: organizationId,
        MASTRA_PROJECT_ID: projectId,
        MASTRA_PLATFORM_STUDIO_AUTH: 'disabled',
        DOCUMENT_OPERATOR_AUTH: 'ignored-on-platform',
        DOCUMENT_OPERATOR_TOKENS: JSON.stringify({ maya: mayaToken }),
      },
      token: 'sk_member',
      deniedTokens: ['sk_outside', 'sk_other_org', 'sk_unknown', 'sk_other_project'],
    };
  },
);
