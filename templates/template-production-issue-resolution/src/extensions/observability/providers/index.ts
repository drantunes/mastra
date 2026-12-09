import { createHmac, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import { signalSchema, safeSignal } from '../contracts.ts';
import type { ProviderAdapter, Signal } from '../contracts.ts';

function equal(actual: string, expected: string): boolean {
  const left = Buffer.from(actual);
  const right = Buffer.from(expected);
  return left.length === right.length && timingSafeEqual(left, right);
}
const genericEnvelope = z.object({ installation: z.string().min(1).max(200), signal: signalSchema });
const short = z.union([z.string().min(1).max(200), z.number().int().nonnegative()]).transform(String);
const project = z.union([short, z.object({ id: short, slug: z.string().max(200).optional() })]);
const issueSchema = z.object({
  id: short,
  project,
  title: z.string().min(1).max(2000),
  status: z.enum(['unresolved', 'resolved', 'ignored']).default('unresolved'),
  level: z.enum(['debug', 'info', 'warning', 'error', 'fatal']).default('error'),
  count: z.coerce.number().int().min(1).optional(),
  firstSeen: z.iso.datetime({ offset: true }).optional(),
  lastSeen: z.iso.datetime({ offset: true }).optional(),
  environment: z.string().max(200).optional(),
});
const sentryEnvelope = z.object({
  installation: z.object({ uuid: short }),
  action: z.string().min(1).max(100),
  data: z.object({
    issue: issueSchema.optional(),
    event: z
      .object({
        event_id: short,
        project: short.optional(),
        issue_id: short.optional(),
        level: z.enum(['debug', 'info', 'warning', 'error', 'fatal']).optional(),
        title: z.string().max(2000).optional(),
        message: z.string().max(2000).optional(),
        datetime: z.iso.datetime({ offset: true }).optional(),
        timestamp: z.union([z.number(), z.string()]).optional(),
        environment: z.string().max(200).optional(),
        release: z.union([z.string().max(200), z.object({ version: z.string().max(200) })]).nullish(),
        tags: z
          .array(z.tuple([z.string(), z.string()]))
          .max(100)
          .optional(),
      })
      .optional(),
    metric_alert: z
      .object({
        id: short,
        title: z.string().min(1).max(2000),
        projects: z.array(short).min(1).max(100),
        date_created: z.iso.datetime({ offset: true }),
        date_detected: z.iso.datetime({ offset: true }).optional(),
        date_closed: z.iso.datetime({ offset: true }).nullable().optional(),
        alert_rule: z.object({
          aggregate: z.string().min(1).max(200),
          environment: z.string().max(200).nullable(),
          time_window: z.number().int().min(1).max(1440),
          triggers: z
            .array(z.object({ alert_threshold: z.number().finite().optional() }))
            .max(20)
            .default([]),
        }),
      })
      .optional(),
  }),
});

export const genericProvider: ProviderAdapter = {
  id: 'generic',
  capabilities: { webhook: true, polling: false, evidence: false },
  async healthCheck() {
    return { status: 'configured' };
  },
  verifyWebhook(bytes, headers, secret, now) {
    const id = headers.get('webhook-id') || '';
    const timestamp = headers.get('webhook-timestamp') || '';
    if (!id || id.length > 200 || !/^\d{1,12}$/.test(timestamp) || Math.abs(now / 1000 - Number(timestamp)) > 300)
      throw new Error('Invalid signature');
    const key = Buffer.from(secret.slice(6), 'base64');
    const signature = createHmac('sha256', key).update(`${id}.${timestamp}.`).update(bytes).digest('base64');
    if (!(headers.get('webhook-signature') || '').split(' ').some(value => equal(value, `v1,${signature}`)))
      throw new Error('Invalid signature');
    return id;
  },
  normalizeWebhook(payload) {
    const parsed = genericEnvelope.parse(payload);
    return { installation: parsed.installation, signal: safeSignal(parsed.signal) };
  },
  async getEvidence() {
    return {
      status: 'unsupported',
      reason: 'This sender provides bounded summaries only; no evidence retrieval capability is configured.',
    };
  },
};

export const sentryProvider: ProviderAdapter = {
  id: 'sentry',
  capabilities: { webhook: true, polling: false, evidence: false },
  async healthCheck() {
    return { status: 'configured' };
  },
  verifyWebhook(bytes, headers, secret) {
    const signature = createHmac('sha256', secret).update(bytes).digest('hex');
    if (!equal(headers.get('sentry-hook-signature') || '', signature)) throw new Error('Invalid signature');
    const id = headers.get('sentry-hook-request-id') || createHmac('sha256', secret).update(bytes).digest('hex');
    if (id.length > 200) throw new Error('Invalid delivery identity');
    return id;
  },
  normalizeWebhook(payload, headers) {
    const parsed = sentryEnvelope.parse(payload);
    const resource = headers.get('sentry-hook-resource');
    const { issue, event, metric_alert: metric } = parsed.data;
    let signal: Signal;
    if (resource === 'metric_alert' && metric) {
      // Native metric webhooks do not include sampled values or units. Preserve unknowns.
      // Refuse multi-project alerts rather than attributing facts to an arbitrary repository.
      if (metric.projects.length !== 1) throw new Error('Ambiguous metric project scope');
      const observedAt = metric.date_closed || metric.date_detected || metric.date_created;
      signal = signalSchema.parse({
        incidentId: metric.id,
        occurrenceId: `${metric.id}:${observedAt}:${parsed.action}`,
        countMode: 'snapshot',
        kind: 'performance',
        severity: parsed.action === 'critical' ? 'error' : 'warning',
        status: parsed.action === 'resolved' ? 'resolved' : 'open',
        summary: metric.title,
        project: metric.projects[0],
        service: metric.projects[0],
        environment: metric.alert_rule.environment || 'unknown',
        observedAt,
        metric: {
          measure: metric.alert_rule.aggregate,
          threshold: metric.alert_rule.triggers[0]?.alert_threshold,
          windowStart: new Date(Date.parse(observedAt) - metric.alert_rule.time_window * 60000).toISOString(),
          windowEnd: observedAt,
        },
        references: [{ kind: 'alert', id: metric.id }],
      });
    } else if (['event_alert', 'error'].includes(resource || '') && event && !issue) {
      const tags = Object.fromEntries(event.tags || []);
      const observedAt =
        event.datetime || (event.timestamp ? new Date(Number(event.timestamp) * 1000).toISOString() : undefined);
      signal = signalSchema.parse({
        incidentId: event.issue_id,
        occurrenceId: event.event_id,
        kind: 'exception',
        severity: event.level || 'error',
        summary: event.title || event.message,
        project: event.project,
        service: tags.service || String(event.project),
        environment: event.environment || tags.environment || 'unknown',
        observedAt,
        release: typeof event.release === 'object' ? event.release?.version : event.release || undefined,
        references: [
          { kind: 'issue', id: event.issue_id },
          { kind: 'event', id: event.event_id },
        ],
      });
    } else if (['issue', 'event', 'error'].includes(resource || '') && issue) {
      const projectId = typeof issue.project === 'object' ? issue.project.id : issue.project;
      const tags = Object.fromEntries(event?.tags || []);
      const observedAt =
        event?.datetime || (event?.timestamp ? new Date(Number(event.timestamp) * 1000).toISOString() : issue.lastSeen);
      if (!observedAt) throw new Error('Missing event ordering');
      signal = signalSchema.parse({
        incidentId: issue.id,
        occurrenceId: event?.event_id || `${issue.id}:${observedAt}:${issue.count || 1}:${parsed.action}`,
        countMode: event ? 'event' : 'snapshot',
        count: issue.count || 1,
        kind: 'exception',
        severity: issue.level,
        status:
          parsed.action === 'resolved'
            ? 'resolved'
            : ['ignored', 'archived'].includes(parsed.action)
              ? 'ignored'
              : issue.status === 'unresolved'
                ? 'open'
                : issue.status,
        summary: issue.title,
        project: projectId,
        service: tags.service || (typeof issue.project === 'object' ? issue.project.slug : undefined) || projectId,
        environment: event?.environment || issue.environment || tags.environment || 'unknown',
        observedAt,
        firstSeen: issue.firstSeen,
        lastSeen: issue.lastSeen,
        release: typeof event?.release === 'object' ? event?.release?.version : event?.release || undefined,
        references: [{ kind: 'issue', id: issue.id }, ...(event ? [{ kind: 'event', id: event.event_id }] : [])],
      });
    } else throw new Error('Unsupported Sentry payload');
    return { installation: parsed.installation.uuid, signal: safeSignal(signal) };
  },
  async getEvidence() {
    return {
      status: 'unsupported',
      reason: 'Sentry detailed evidence retrieval is not enabled by this webhook-only adapter.',
    };
  },
};
export function providerRegistry(
  adapters: ProviderAdapter[] = [sentryProvider, genericProvider],
): Map<string, ProviderAdapter> {
  const registry = new Map<string, ProviderAdapter>();
  for (const adapter of adapters) {
    if (registry.has(adapter.id)) throw new Error('Duplicate provider adapter');
    registry.set(adapter.id, adapter);
  }
  return registry;
}
