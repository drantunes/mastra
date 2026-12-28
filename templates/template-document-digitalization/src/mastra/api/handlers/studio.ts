import type { z } from 'zod';
import { jsonPointer } from '../../../core/json.ts';
import type { DocumentRuntime, ReviewService } from '../../services/review-service.ts';
import { extractStepId, nativeState } from '../../workflows/document-state.ts';
import { reviewForm } from '../../workflows/extract-document.ts';
import { DOCUMENT_WORKFLOW_ID } from '../../workflows/index.ts';
import { readJson, workflowStreamResponse } from '../http.ts';
import { type reviewLink, type ReviewSubmission, studioResume, submission } from '../schemas.ts';

type ReviewLink = NonNullable<ReturnType<typeof reviewLink>>;

export type StudioRequest = {
  request: Request;
  link: ReviewLink;
  operatorId: string;
  requestedId: string;
};

export function createStudioHandlers({ registry, storage, workflows }: DocumentRuntime, reviews: ReviewService) {
  const workflow = workflows[DOCUMENT_WORKFLOW_ID];

  // Studio calls create-run before observing or resuming. Never create a run here.
  async function lookup({ requestedId, link }: StudioRequest) {
    const run = await workflow.getWorkflowRunById(link.runId, { fields: [] });
    if (!run) return Response.json({ error: 'run_not_found' }, { status: 404 });
    return Response.json({ runId: requestedId });
  }

  async function formDecision(
    form: z.infer<typeof reviewForm>,
    link: ReviewLink,
    revisionId: string,
  ): Promise<ReviewSubmission | Response | undefined> {
    const field = form.field?.trim();
    const value = form.confirmedValue;
    if (form.decision !== 'Confirm or correct') {
      if (field || value?.trim()) return;
      return { ...link, action: form.decision === 'Reject document' ? 'reject' : 'acknowledge' };
    }

    const review = await registry.getReview(revisionId);
    const paths = new Set(review?.issues.map(issue => issue.path));
    let path = field;
    if (field && !field.startsWith('/')) path = jsonPointer([field]);
    if (!field && paths.size === 1) path = [...paths][0];
    if (!path || !paths.has(path) || !value?.trim()) {
      return Response.json(
        {
          error: 'invalid_correction',
          message: 'Enter the confirmed value and specify the field if several are flagged.',
        },
        { status: 400 },
      );
    }
    return submission.safeParse({ ...link, action: 'correct', corrections: [{ path, value }] }).data;
  }

  async function resume({ request, link, operatorId }: StudioRequest) {
    const body = studioResume.safeParse(await readJson(request)).data;
    if (!body || Object.hasOwn(body.resumeData, 'runId'))
      return Response.json({ error: 'invalid_resume' }, { status: 400 });
    const { runId } = link;
    const form = reviewForm.safeParse(body.resumeData).data;
    // Preserve the original versioned request format on canonical API URLs.
    const explicit =
      !form && !link.reviewVersion ? submission.safeParse({ ...body.resumeData, runId }).data : undefined;
    if (!form && !explicit) return Response.json({ error: 'invalid_decision' }, { status: 400 });
    const state = await nativeState(storage, runId);
    if (
      state.status !== 'review-deferred' ||
      state.suspension.reason !== 'review_required' ||
      state.suspension.reviewVersion !== (explicit?.reviewVersion ?? link.reviewVersion)
    )
      return Response.json(
        { error: 'review_version_conflict', message: 'Open the latest suspended run in Recent runs.' },
        { status: 409 },
      );
    const action = form ? await formDecision(form, link, state.suspension.revisionId) : explicit;
    if (action instanceof Response) return action;
    if (!action)
      return Response.json(
        { error: 'invalid_decision', message: 'Clear both correction fields for this decision.' },
        { status: 400 },
      );
    const staged = await reviews.stage(state.suspension.revisionId, operatorId, action);
    if ('error' in staged) return Response.json({ error: staged.error }, { status: staged.status });
    // Only the opaque reference can enter native snapshots, tracing and replay.
    const run = await workflow.createRun({ runId });
    const { fullStream } = run.resumeStream({ step: extractStepId, resumeData: { decisionId: staged.decisionId } });
    return workflowStreamResponse(fullStream.getReader());
  }

  return { lookup, resume };
}
