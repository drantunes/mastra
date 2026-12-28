import type { Middleware, MiddlewareHandler } from '@mastra/core/server';
import type { DocumentRuntime, ReviewService } from '../../services/review-service.ts';
import { extractStepId } from '../../workflows/document-state.ts';
import { DOCUMENT_WORKFLOW_ID } from '../../workflows/index.ts';
import type { DocumentAuth, Permission } from '../auth.ts';
import { createStudioHandlers, type StudioRequest } from '../handlers/studio.ts';
import { storageUnavailable } from '../http.ts';
import { reviewLink } from '../schemas.ts';
import { isStudioRequest } from './access.ts';

const workflowPath = `/api/workflows/${DOCUMENT_WORKFLOW_ID}`;
const runs = workflowPath + '/runs';

export function createStudioMiddleware(auth: DocumentAuth, runtime: DocumentRuntime, reviews: ReviewService) {
  const { registry } = runtime;
  const { lookup, resume } = createStudioHandlers(runtime, reviews);

  function post(
    path: string,
    permissions: Permission[],
    handle: (input: StudioRequest) => Promise<Response>,
  ): Middleware {
    return {
      path,
      async handler(c, next) {
        const url = new URL(c.req.url);
        if (c.req.method !== 'POST' || url.pathname !== path) return next();
        const operator = await auth.authorize(c.req.raw, ...permissions);
        if (operator instanceof Response) return operator;
        const ids = url.searchParams.getAll('runId');
        const link = ids.length === 1 && reviewLink(ids[0]);
        if (!link) return c.json({ error: 'existing_run_required' }, 400);
        try {
          return await handle({ request: c.req.raw, link, operatorId: operator.id, requestedId: ids[0] });
        } catch {
          return storageUnavailable();
        }
      },
    };
  }

  const listRuns: MiddlewareHandler = async (c, next) => {
    if (c.req.method !== 'GET' || !isStudioRequest(c.req.raw)) return next();
    await next();
    if (!c.res.ok || !c.res.headers.get('content-type')?.includes('application/json')) return;
    const page: { runs: { runId: string; snapshot?: { status?: string } }[] } = await c.res.json();
    const suspended = page.runs.filter(run => run.snapshot?.status === 'suspended');
    const versions = await registry.reviewVersions(suspended.map(run => run.runId));
    for (const run of suspended) {
      const version = versions.get(run.runId);
      if (version) run.runId += '~' + version;
    }
    c.res = Response.json(page, { headers: { 'Cache-Control': 'no-store' } });
  };

  const runDetail: MiddlewareHandler = async (c, next) => {
    if (c.req.method !== 'GET') return next();
    const url = new URL(c.req.url);
    const detailLink = reviewLink(url.pathname.slice(runs.length + 1));
    if (!detailLink) return next();
    const operator = await auth.authorize(c.req.raw, 'read');
    if (operator instanceof Response) return operator;
    // Resolve the link through the standard authenticated Mastra detail endpoint.
    if (detailLink.reviewVersion) return c.redirect('./' + detailLink.runId + url.search, 307);
    await next();
    if (!c.res.ok || !c.res.headers.get('content-type')?.includes('application/json')) return;
    // Add evidence only to the authorized detail response, never to persisted workflow state.
    const detail = await c.res.clone().json();
    const payload = detail.steps?.[extractStepId]?.suspendPayload;
    if (payload?.reason !== 'review_required' || detail.status !== 'suspended') return;
    const record = await reviews.readReview(payload.revisionId);
    if (!record?.review || record.runId !== detail.runId || record.review.version !== payload.reviewVersion) return;
    Object.assign(payload, {
      source: record.source,
      original: record.original,
      review: record.review,
      decisions: record.decisions,
    });
    if (isStudioRequest(c.req.raw)) {
      const fields = [...new Set(record.review.issues.map(issue => issue.path.slice(1)))];
      const label =
        fields.length === 1 && fields[0]
          ? 'Review ' + fields[0].replace(/([A-Z])/g, ' $1').toLowerCase()
          : 'Review flagged fields';
      detail.steps[extractStepId].suspendPayload = { [label]: payload };
    }
    c.res = Response.json(detail, { headers: { 'Cache-Control': 'no-store' } });
  };

  return {
    writes: [
      post(workflowPath + '/create-run', ['read'], lookup),
      post(workflowPath + '/resume-stream', ['read', 'review'], resume),
    ],
    reads: [
      { path: runs, handler: listRuns },
      { path: runs + '/:runId', handler: runDetail },
    ],
  };
}
