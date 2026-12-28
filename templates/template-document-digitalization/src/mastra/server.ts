import { createHash, timingSafeEqual } from 'node:crypto';
import {
  getWebRequest,
  registerApiRoute,
  type IMastraAuthProvider,
  type MiddlewareHandler,
  type ServerConfigInput,
} from '@mastra/core/server';
import { isStudioClientTypeHeader, MASTRA_CLIENT_TYPE_HEADER } from '@mastra/server/server-adapter';
import { z } from 'zod';
import { PlatformOperators } from '../config/platform-operators.ts';
import { bearerToken, configuredOperators, operatorId, type TrustedOperatorResolver } from '../config/operators.ts';
import type { ResolvedPipeline } from '../core/contracts.ts';
import { isMastraPlatform, type DatabaseResources } from './storage/database.ts';
import type { DocumentRegistry } from './storage/registry.ts';
import { type createDocumentWorkflows, DOCUMENT_WORKFLOW_ID, SCAN_WORKFLOW_ID } from './workflows/index.ts';
import { canReconcileReview, matchesPipeline, nativeState, reconcileReview } from './workflows/document-state.ts';
import { correctValues } from './workflows/review.ts';

const tokenFormat = /^[A-Za-z0-9._~-]{32,512}$/;
const localHosts = new Set(['127.0.0.1', '::1']);
const deployments = [
  'MASTRA_CLOUD_API_ENDPOINT',
  'MASTRA_PLATFORM_PROJECT_ID',
  'VERCEL',
  'NETLIFY',
  'AWS_EXECUTION_ENV',
  'AWS_LAMBDA_FUNCTION_NAME',
  'K_SERVICE',
  'RENDER',
  'FLY_APP_NAME',
  'RAILWAY_ENVIRONMENT_ID',
  'WEBSITE_INSTANCE_ID',
  'CF_PAGES',
];

const binding = {
  runId: z.uuid(),
  reviewVersion: z.int().nonnegative(),
};
const correctionPath = z
  .string()
  .max(1024)
  .regex(/^(?:\/(?:[^~/]|~[01])*)+$/);
const submission = z.discriminatedUnion('action', [
  z.strictObject({
    ...binding,
    action: z.literal('correct'),
    corrections: z
      .array(z.strictObject({ path: correctionPath, value: z.json() }))
      .min(1)
      .max(50)
      .refine(corrections => {
        const paths = corrections.map(({ path }) => path);
        return (
          new Set(paths).size === paths.length && !paths.some(path => paths.some(other => other.startsWith(path + '/')))
        );
      }, 'Correction paths must be unique and must not overlap.'),
  }),
  z.strictObject({ ...binding, action: z.literal('acknowledge') }),
  z.strictObject({ ...binding, action: z.literal('reject') }),
]);

export function createDocumentServer({
  pipelines,
  registry,
  storage,
  workflows,
  env = process.env,
  hostedIdentity,
}: {
  pipelines: ReadonlyMap<string, ResolvedPipeline>;
  registry: DocumentRegistry;
  storage: DatabaseResources['storage'];
  workflows: ReturnType<typeof createDocumentWorkflows>;
  env?: NodeJS.ProcessEnv;
  hostedIdentity?: TrustedOperatorResolver;
}): ServerConfigInput {
  const platform = isMastraPlatform(env) ? new PlatformOperators(env) : undefined;
  const hosted =
    Boolean(platform) ||
    deployments.some(key => Boolean(env[key])) ||
    (env.NODE_ENV === 'production' && env.MASTRA_DEV !== 'true' && env.DOCUMENT_AUTH_MODE !== 'local');
  const configuredHost = env.MASTRA_HOST || env.HOST;
  const host = configuredHost === 'localhost' ? '127.0.0.1' : configuredHost || (hosted ? undefined : '127.0.0.1');
  const resolveOperator = platform
    ? undefined
    : (hostedIdentity ??
      configuredOperators(env.DOCUMENT_OPERATOR_AUTH) ??
      (!hosted && localHosts.has(host ?? '') ? localOperators(env.DOCUMENT_OPERATOR_TOKENS) : undefined));

  const requests = new WeakMap<Request, ReturnType<TrustedOperatorResolver>>();
  function authenticate(request: Request) {
    if (platform) return platform.authenticateToken('', request);
    let resolved = requests.get(request);
    if (!resolved) {
      resolved = (async () => {
        const token = bearerToken(request);
        if (!token || !resolveOperator) return null;
        try {
          const candidate = await resolveOperator(request, token);
          const parsed = operatorId.safeParse(candidate?.id);
          return parsed.success ? { id: parsed.data } : null;
        } catch {
          return null;
        }
      })();
      requests.set(request, resolved);
    }
    return resolved;
  }
  const auth: IMastraAuthProvider<{ id: string }> = {
    async authenticateToken(_token, request) {
      const raw = getWebRequest(request);
      return raw ? authenticate(raw) : null;
    },
    authorizeUser(_user, request) {
      const raw = getWebRequest(request);
      if (!raw) return false;
      const { pathname } = new URL(raw.url);
      return !pathname.startsWith('/api/') || ['GET', 'HEAD'].includes(raw.method);
    },
  };

  const middleware: MiddlewareHandler = async (c, next) => {
    const { pathname } = new URL(c.req.url);
    if (platform) {
      // An injected Studio provider would take precedence over the document policy.
      if (isStudioClientTypeHeader(c.req.header(MASTRA_CLIENT_TYPE_HEADER)) && c.get('mastra').getStudio()?.auth) {
        return c.json({ error: 'Set MASTRA_PLATFORM_STUDIO_AUTH=disabled to use the template sign-in.' }, 403);
      }
      if (isPlatformAuthRoute(pathname, c.req.method)) return next();
    }
    if (pathname === '/api' || pathname.startsWith('/api/') || pathname === '/__restart-active-workflow-runs') {
      if (!(await authenticate(c.req.raw))) return c.json({ error: 'operator_required' }, 401);
      if (!['GET', 'HEAD'].includes(c.req.method)) return c.json({ error: 'document_route_required' }, 403);
    }
    await next();
  };

  const getReview = registerApiRoute('/document-reviews/:revisionId', {
    method: 'GET',
    async handler(c) {
      const operator = await authenticate(c.req.raw);
      if (!operator) return c.json({ error: 'operator_required' }, 401);
      if (platform && !platform.permits(operator, 'read', c.req.raw)) return c.json({ error: 'forbidden' }, 403);
      const revisionId = z.uuid().safeParse(c.req.param('revisionId'));
      if (!revisionId.success) return c.json({ error: 'revision_not_found' }, 404);
      try {
        const revision = await registry.getRevision(revisionId.data);
        if (!revision) return c.json({ error: 'revision_not_found' }, 404);
        const extraction = await registry.getAttempt(revision.id);
        if (!extraction?.values || !extraction.evidence) return c.json({ error: 'evidence_not_found' }, 404);
        const review = await registry.getReview(revision.id);
        const decisions = await registry.listReviewDecisions(revision.id);
        return c.json(
          {
            revisionId: revision.id,
            runId: revision.runId,
            status: revision.status,
            ...(revision.issueCode && { issueCode: revision.issueCode }),
            original: { values: extraction.values, evidence: extraction.evidence },
            review: review && { version: review.version, values: review.values, issues: review.issues },
            decisions,
          },
          200,
          { 'Cache-Control': 'no-store' },
        );
      } catch {
        return c.json({ error: 'storage_unavailable' }, 503);
      }
    },
  });

  const decide = registerApiRoute('/document-reviews/:revisionId/decision', {
    method: 'POST',
    async handler(c) {
      const operator = await authenticate(c.req.raw);
      if (!operator) return c.json({ error: 'operator_required' }, 401);
      if (platform && !platform.permits(operator, 'review', c.req.raw)) return c.json({ error: 'forbidden' }, 403);
      const revisionId = z.uuid().safeParse(c.req.param('revisionId'));
      if (!revisionId.success) return c.json({ error: 'revision_not_found' }, 404);

      const action = await readDecision(c.req.raw);
      if (!action) return c.json({ error: 'invalid_decision' }, 400);
      const { runId, reviewVersion, ...input } = action;
      try {
        const revision = await registry.getRevision(revisionId.data);
        if (!revision || revision.runId !== runId) return c.json({ error: 'revision_not_found' }, 404);
        const review = await registry.getReview(revision.id);
        if (revision.status !== 'review' || review?.version !== reviewVersion) {
          return c.json({ error: 'review_version_conflict' }, 409);
        }
        if (!canReconcileReview(await nativeState(storage, runId), revision.id)) {
          return c.json({ error: 'workflow_reconciliation_required' }, 409);
        }
        const pipeline = pipelines.get(revision.pipelineId);
        if (!pipeline?.enabled || !matchesPipeline(revision, pipeline)) {
          return c.json({ error: 'pipeline_unavailable' }, 409);
        }
        if (input.action === 'correct' && !correctValues(pipeline, review.values, review.issues, input.corrections)) {
          return c.json({ error: 'correction_path_not_allowed' }, 400);
        }
        const decisionId = await registry.stageDecision(
          { revisionId: revision.id, runId, version: reviewVersion },
          operator.id,
          input,
        );
        if (!decisionId) return c.json({ error: 'review_version_conflict' }, 409);

        // The staged input survives interruptions here. A later discovery pass will join the same version.
        await reconcileReview({
          storage,
          registry,
          revision,
          extractDocument: workflows[DOCUMENT_WORKFLOW_ID],
        }).catch(() => {});
        return c.json({ decisionId, revisionId: revision.id, runId }, 202);
      } catch {
        return c.json({ error: 'storage_unavailable' }, 503);
      }
    },
  });

  const scan = registerApiRoute('/document-scans', {
    method: 'POST',
    async handler(c) {
      const operator = await authenticate(c.req.raw);
      if (!operator) return c.json({ error: 'operator_required' }, 401);
      if (platform && !platform.permits(operator, 'scan', c.req.raw)) return c.json({ error: 'forbidden' }, 403);
      try {
        const run = await workflows[SCAN_WORKFLOW_ID].createRun();
        await run.startAsync({ inputData: {} });
        return c.json({ runId: run.runId }, 202);
      } catch {
        return c.json({ error: 'storage_unavailable' }, 503);
      }
    },
  });

  return {
    host,
    auth: platform ?? auth,
    middleware,
    apiRoutes: [getReview, decide, scan],
    mcp: { enabled: false },
    build: { apiReqLogs: false },
  };
}

function isPlatformAuthRoute(path: string, method: string) {
  if (method === 'GET')
    return ['/api/auth/capabilities', '/api/auth/me', '/api/auth/sso/login', '/api/auth/sso/callback'].includes(path);
  return method === 'POST' && ['/api/auth/logout', '/api/auth/refresh'].includes(path);
}

function localOperators(configuration: string | undefined): TrustedOperatorResolver {
  const users: { id: string; digest: Buffer }[] = [];
  if (configuration?.trim()) {
    try {
      const mapping = z.record(operatorId, z.string().regex(tokenFormat)).parse(JSON.parse(configuration));
      const seen = new Set<string>();
      for (const [id, token] of Object.entries(mapping)) {
        const digest = sha256(token);
        const identity = digest.toString('hex');
        if (seen.has(identity)) throw new Error();
        seen.add(identity);
        users.push({ id, digest });
      }
    } catch {
      throw new Error(
        'DOCUMENT_OPERATOR_TOKENS requires an operator-to-token JSON object with distinct bearer tokens.',
      );
    }
  }
  return async (_request, token) => {
    if (!tokenFormat.test(token)) return null;
    const digest = sha256(token);
    let operator: { id: string } | null = null;
    for (const user of users) {
      if (timingSafeEqual(user.digest, digest)) operator = { id: user.id };
    }
    return operator;
  };
}

function sha256(value: string) {
  return createHash('sha256').update(value).digest();
}

async function readDecision(request: Request): Promise<z.infer<typeof submission> | undefined> {
  if (request.headers.get('Content-Type')?.toLowerCase().split(';', 1)[0]?.trim() !== 'application/json') return;
  const body = request.body?.getReader();
  if (!body) return;
  const maximumBytes = 64 * 1024;
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await body.read();
      if (done) break;
      size += value.byteLength;
      if (size > maximumBytes) {
        await body.cancel();
        return;
      }
      chunks.push(value);
    }
    const result = submission.safeParse(
      JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks))),
    );
    return result.success ? result.data : undefined;
  } catch {
    return undefined;
  } finally {
    body.releaseLock();
  }
}
