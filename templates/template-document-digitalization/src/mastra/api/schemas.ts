import { z } from 'zod';
import { extractStepId } from '../workflows/document-state.ts';

const binding = {
  runId: z.uuid(),
  reviewVersion: z.int().nonnegative(),
};
const correctionPath = z
  .string()
  .max(1024)
  .regex(/^(?:\/(?:[^~/]|~[01])*)+$/);
export const submission = z.discriminatedUnion('action', [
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

export type ReviewSubmission = z.infer<typeof submission>;

// Studio uses the selected link as its only per-run form context. Keep the
// native ID for the first review and pin later links to the version displayed.
// A stale tab must never silently submit against the newest database version.
export function reviewLink(id: string | undefined) {
  const [runId, suffix, ...extra] = id?.split('~') ?? [];
  if (!runId || !z.uuid().safeParse(runId).success || extra.length) return;
  if (suffix !== undefined && !/^[1-9]\d{0,15}$/.test(suffix)) return;
  const reviewVersion = Number(suffix ?? 0);
  if (Number.isSafeInteger(reviewVersion)) return { runId, reviewVersion };
}

export const studioResume = z.strictObject({
  step: z.union([z.literal(extractStepId), z.tuple([z.literal(extractStepId)])]),
  resumeData: z.record(z.string(), z.unknown()),
  // Studio sends these options. Never forward client context, identity or tracing overrides.
  requestContext: z.unknown().optional(),
  tracingOptions: z.unknown().optional(),
  perStep: z.literal(false).optional(),
});
