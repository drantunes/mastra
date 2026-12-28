import { registerApiRoute } from '@mastra/core/server';
import type { DocumentRuntime, ReviewService } from '../services/review-service.ts';
import type { DocumentAuth } from './auth.ts';
import { createReviewHandlers } from './handlers/reviews.ts';
import { createScanHandler } from './handlers/scans.ts';
import { requirePermission } from './middleware/access.ts';

export function createDocumentRoutes(
  auth: DocumentAuth,
  reviews: ReviewService,
  workflows: DocumentRuntime['workflows'],
) {
  const handlers = createReviewHandlers(reviews);
  return [
    registerApiRoute('/document-reviews/:revisionId', {
      method: 'GET',
      middleware: requirePermission(auth, 'read'),
      handler: handlers.get,
    }),
    registerApiRoute('/document-reviews/:revisionId/decision', {
      method: 'POST',
      middleware: requirePermission(auth, 'review'),
      handler: handlers.decide,
    }),
    registerApiRoute('/document-scans', {
      method: 'POST',
      middleware: requirePermission(auth, 'scan'),
      handler: createScanHandler(workflows),
    }),
  ];
}
