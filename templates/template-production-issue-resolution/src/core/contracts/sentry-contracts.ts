import { z } from 'zod';
import { severitySchema } from './signal-contracts.ts';

export const sentryOrigins = ['https://sentry.io', 'https://us.sentry.io', 'https://de.sentry.io'] as const;
export function isSentryOrigin(origin: string) {
  return sentryOrigins.some(region => region === origin);
}

export const sentryIdSchema = z.union([z.string().min(1).max(200), z.number().int().nonnegative()]).transform(String);
const project = z.union([sentryIdSchema, z.object({ id: sentryIdSchema, slug: z.string().max(200).optional() })]);
const issueSchema = z.object({
  id: sentryIdSchema,
  project,
  title: z.string().min(1).max(2000),
  status: z.enum(['unresolved', 'resolved', 'ignored']).default('unresolved'),
  level: severitySchema.default('error'),
  count: z.coerce.number().int().min(1).optional(),
  firstSeen: z.iso.datetime({ offset: true }).optional(),
  lastSeen: z.iso.datetime({ offset: true }).optional(),
  environment: z.string().max(200).optional(),
});
export const metricAlertSchema = z.object({
  id: sentryIdSchema,
  title: z.string().min(1).max(2000),
  projects: z.tuple([sentryIdSchema]),
  date_created: z.iso.datetime({ offset: true }),
  date_detected: z.iso.datetime({ offset: true }).optional(),
  date_closed: z.iso.datetime({ offset: true }).nullable().optional(),
  environment: z.unknown().optional(),
  // Population fields are optional for intake. Only a proven subset is retained.
  alert_rule: z.looseObject({
    aggregate: z.string().min(1).max(200),
    environment: z.string().max(200).nullish(),
    time_window: z.number().int().min(1).max(1440),
    triggers: z
      .array(z.object({ label: z.string().optional(), alert_threshold: z.number().finite().optional() }))
      .max(20)
      .default([]),
  }),
});
export type SentryMetricAlert = z.infer<typeof metricAlertSchema>;
const eventSchema = z.object({
  event_id: sentryIdSchema,
  project: sentryIdSchema.optional(),
  issue_id: sentryIdSchema.optional(),
  level: severitySchema.optional(),
  title: z.string().max(2000).optional(),
  message: z.string().max(2000).optional(),
  datetime: z.iso.datetime({ offset: true }).optional(),
  timestamp: z.union([z.number(), z.string()]).optional(),
  environment: z.string().max(200).optional(),
  release: z.union([z.string().max(200), z.object({ version: z.string().max(200) })]).nullish(),
  contexts: z
    .object({
      trace: z
        .object({
          trace_id: z
            .string()
            .regex(/^[a-fA-F0-9]{32}$/)
            .refine(id => !/^0+$/.test(id))
            .optional()
            .catch(undefined),
        })
        .nullish()
        .catch(undefined),
    })
    .nullish()
    .catch(undefined),
  tags: z
    .array(z.tuple([z.string(), z.string()]))
    .max(100)
    .optional(),
});
export const sentryEnvelope = z.object({
  installation: z.object({ uuid: sentryIdSchema }),
  action: z.string().min(1).max(100),
  data: z.object({
    issue: issueSchema.optional(),
    event: eventSchema.optional(),
    error: eventSchema.optional(),
    metric_alert: metricAlertSchema.optional(),
  }),
});

const pollIssueSchema = issueSchema.extend({
  status: z.enum(['unresolved', 'resolved', 'ignored', 'reprocessing']).default('unresolved'),
});
export const sentryIssueStateSchema = issueSchema.extend({ status: z.enum(['unresolved', 'resolved', 'ignored']) });

export const sentryPollPageSchema = (limit: number) => z.array(pollIssueSchema).max(limit);
