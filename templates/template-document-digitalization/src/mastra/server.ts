import type { ServerConfigInput } from '@mastra/core/server';
import type { TrustedOperatorResolver } from '../config/operators.ts';
import { createDocumentAuth } from './api/auth.ts';
import { guardStudioAuth, protectNativeRoutes } from './api/middleware/access.ts';
import { createStudioMiddleware } from './api/middleware/studio.ts';
import { createDocumentRoutes } from './api/routes.ts';
import { createReviewService, type DocumentRuntime } from './services/review-service.ts';

type DocumentServerOptions = DocumentRuntime & {
  env?: NodeJS.ProcessEnv;
  hostedIdentity?: TrustedOperatorResolver;
};

export function createDocumentServer(options: DocumentServerOptions): ServerConfigInput {
  const auth = createDocumentAuth(options.env, options.hostedIdentity);
  const reviews = createReviewService(options);
  const studio = createStudioMiddleware(auth, options, reviews);

  return {
    host: auth.host,
    auth: auth.provider,
    middleware: [
      ...(auth.platform ? [guardStudioAuth] : []),
      // Only the two authenticated Studio actions may intercept writes before the read-only guard.
      ...studio.writes,
      protectNativeRoutes(auth),
      ...studio.reads,
    ],
    apiRoutes: createDocumentRoutes(auth, reviews, options.workflows),
    mcp: { enabled: false },
    build: { apiReqLogs: false },
  };
}
