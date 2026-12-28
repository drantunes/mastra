import type { Handler } from '@mastra/core/server';
import { z } from 'zod';
import type { ReviewService } from '../../services/review-service.ts';
import { readJson, storageUnavailable } from '../http.ts';
import { submission } from '../schemas.ts';

export function createReviewHandlers(reviews: ReviewService) {
  const get: Handler = async c => {
    const revisionId = z.uuid().safeParse(c.req.param('revisionId'));
    if (!revisionId.success) return c.json({ error: 'revision_not_found' }, 404);
    try {
      const record = await reviews.readReview(revisionId.data);
      if (!record) return c.json({ error: 'revision_not_found' }, 404);
      if (!record.original) return c.json({ error: 'evidence_not_found' }, 404);
      return c.json(record, 200, { 'Cache-Control': 'no-store' });
    } catch {
      return storageUnavailable();
    }
  };

  const decide: Handler = async c => {
    const revisionId = z.uuid().safeParse(c.req.param('revisionId'));
    if (!revisionId.success) return c.json({ error: 'revision_not_found' }, 404);
    const action = submission.safeParse(await readJson(c.req.raw)).data;
    if (!action) return c.json({ error: 'invalid_decision' }, 400);
    try {
      const result = await reviews.decide(revisionId.data, c.get('documentOperatorId'), action);
      if ('error' in result) return c.json({ error: result.error }, result.status);
      return c.json(result, 202);
    } catch {
      return storageUnavailable();
    }
  };

  return { get, decide };
}
