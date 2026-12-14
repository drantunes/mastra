import { sentryOrigins } from './sentry-origins.ts';
import { hasConcreteSentryMetricScope, readSentryEvidence } from './sentry-evidence.ts';
import { createHmac } from 'node:crypto';
import { z } from 'zod';
import { sentryAlertPopulationSchema, signalSchema, safeSignal, ProviderReadError } from '../contracts.ts';
import type { ProviderAdapter, Signal, IssueRequest, IssueState } from '../contracts.ts';
import { equal } from './utils/signatures.ts';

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
const metricAlertSchema = z.object({
  id: short,
  title: z.string().min(1).max(2000),
  projects: z.array(short).min(1).max(100),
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
const eventSchema = z.object({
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
const sentryEnvelope = z.object({
  installation: z.object({ uuid: short }),
  action: z.string().min(1).max(100),
  data: z.object({
    issue: issueSchema.optional(),
    event: eventSchema.optional(),
    error: eventSchema.optional(),
    metric_alert: metricAlertSchema.optional(),
  }),
});

// The documented legacy webhook and current monitor serializer carry these rule fields.
// A new field could affect grouping or population and needs to be understood before reading evidence.
const metricRuleFields = new Set([
  'aggregate',
  'comparison_delta',
  'created_by',
  'dataset',
  'date_created',
  'date_modified',
  'description',
  'detection_type',
  'environment',
  'errors',
  'event_types',
  'extrapolation_mode',
  'id',
  'include_all_projects',
  'latest_incident',
  'name',
  'organization_id',
  'original_alert_rule_id',
  'owner',
  'projects',
  'query',
  'query_type',
  'resolution',
  'resolve_threshold',
  'seasonality',
  'sensitivity',
  'snooze',
  'snooze_created_by',
  'snooze_for_everyone',
  'status',
  'threshold_period',
  'threshold_type',
  'time_window',
  'total_this_week',
  'triggers',
  'weekly_avg',
]);

function metricPopulation(metric: z.infer<typeof metricAlertSchema>) {
  const rule = metric.alert_rule;
  if (
    !Array.isArray(rule.projects) ||
    rule.projects.length !== 1 ||
    short.safeParse(rule.projects[0]).data !== metric.projects[0] ||
    !hasConcreteSentryMetricScope(metric.projects[0], rule.environment) ||
    (metric.environment !== undefined && metric.environment !== rule.environment) ||
    (rule.include_all_projects !== undefined && rule.include_all_projects !== false) ||
    rule.comparison_delta != null ||
    (rule.extrapolation_mode !== undefined && rule.extrapolation_mode !== 'unknown') ||
    Object.keys(rule).some(key => !metricRuleFields.has(key))
  )
    return;
  const types = rule.event_types;
  if (
    rule.dataset === 'events' &&
    rule.aggregate === 'count()' &&
    rule.query === 'level:error' &&
    (rule.query_type === undefined || rule.query_type === 0)
  ) {
    // Sentry's Events subscription defaults to event.type:error when types are omitted.
    if (types === undefined || (Array.isArray(types) && types.length === 1 && types[0] === 'error'))
      return { kind: 'error-count', eventTypes: 'error-only' } as const;
    if (Array.isArray(types) && types.length === 2 && types.includes('error') && types.includes('default'))
      return { kind: 'error-count', eventTypes: 'default-and-error' } as const;
  }
  if (
    rule.dataset === 'events_analytics_platform' &&
    rule.aggregate === 'p95(span.duration)' &&
    (rule.query_type === undefined || rule.query_type === 1) &&
    Array.isArray(types) &&
    types.length === 1 &&
    types[0] === 'trace_item_span' &&
    typeof rule.query === 'string'
  ) {
    const spanOperation = /^span\.op:(?:"([A-Za-z0-9_.-]{1,80})"|([A-Za-z0-9_.-]{1,80}))$/.exec(rule.query);
    return sentryAlertPopulationSchema.safeParse({
      kind: 'span-duration-p95',
      spanOperation: spanOperation?.[1] ?? spanOperation?.[2],
    }).data;
  }
}

const pollIssueSchema = issueSchema.extend({
  status: z.enum(['unresolved', 'resolved', 'ignored', 'reprocessing']).default('unresolved'),
});
export const sentryProvider: ProviderAdapter = {
  id: 'sentry',
  pollingOrigins: sentryOrigins,
  readEvidence: readSentryEvidence,
  capabilities: { webhook: true, polling: true, evidence: true, resolve: true, archive: true },
  readIssue: readSentryIssue,
  async updateIssue(request, mutation) {
    const url = new URL(
      `/api/0/projects/${encodeURIComponent(request.organization)}/${encodeURIComponent(request.project)}/issues/`,
      request.origin,
    );
    url.searchParams.set('id', request.issueId);
    const response = await issueRequest(url, request, {
      method: 'PUT',
      body: JSON.stringify({
        status: mutation.status,
        ...(mutation.status === 'ignored'
          ? mutation.archivePolicy?.kind === 'duration'
            ? {
                substatus: 'archived_until_condition_met',
                statusDetails: { ignoreDuration: mutation.archivePolicy.minutes },
              }
            : { substatus: 'archived_forever' }
          : {}),
      }),
    });
    await response.body?.cancel();
  },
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
    const { issue, metric_alert: metric } = parsed.data;
    const event = resource === 'error' ? (parsed.data.error ?? parsed.data.event) : parsed.data.event;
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
          threshold: metric.alert_rule.triggers.find(trigger => trigger.label === parsed.action)?.alert_threshold,
          windowStart: new Date(Date.parse(observedAt) - metric.alert_rule.time_window * 60000).toISOString(),
          windowEnd: observedAt,
          sentryAlertPopulation: metricPopulation(metric),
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
          ...(event.contexts?.trace?.trace_id
            ? [{ kind: 'trace', id: event.contexts.trace.trace_id.toLowerCase() }]
            : []),
        ],
      });
    } else if (['issue', 'event', 'error'].includes(resource || '') && issue) {
      const projectId = typeof issue.project === 'object' ? issue.project.id : issue.project;
      if ((event?.issue_id && event.issue_id !== issue.id) || (event?.project && event.project !== projectId))
        throw new Error('Event does not belong to the reported issue');
      const tags = Object.fromEntries(event?.tags || []);
      const observedAt =
        event?.datetime || (event?.timestamp ? new Date(Number(event.timestamp) * 1000).toISOString() : issue.lastSeen);
      if (!observedAt) throw new Error('Missing event ordering');
      signal = signalSchema.parse({
        incidentId: issue.id,
        occurrenceId:
          event?.event_id ||
          `${issue.id}:${observedAt}:${issue.count || 1}:${parsed.action === 'resolved' ? 'resolved' : ['ignored', 'archived'].includes(parsed.action) ? 'ignored' : issue.status}`,
        countMode: event ? 'event' : 'snapshot',
        count: issue.count || 1,
        issueCount: issue.lastSeen && Date.parse(issue.lastSeen) === Date.parse(observedAt) ? issue.count : undefined,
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
        references: [
          { kind: 'issue', id: issue.id },
          ...(event ? [{ kind: 'event', id: event.event_id }] : []),
          ...(event?.contexts?.trace?.trace_id
            ? [{ kind: 'trace', id: event.contexts.trace.trace_id.toLowerCase() }]
            : []),
        ],
      });
    } else throw new Error('Unsupported Sentry payload');
    return { installation: parsed.installation.uuid, signal: safeSignal(signal) };
  },
  async poll(request) {
    if (!sentryOrigins.includes(request.origin)) throw new ProviderReadError('denied');
    // Rebuild every request from server configuration. Provider links never choose
    // an outbound credential destination, path, project, environment or query.
    const url = new URL(`/api/0/organizations/${encodeURIComponent(request.organization)}/issues/`, request.origin);
    for (const project of request.projects) url.searchParams.append('project', project);
    const environments = [...new Set(request.environments)].sort();
    // Sentry does not always include environment on issue rows. Scope each
    // request to one environment and retain that scope in the page cursor.
    const partitioned = environments.length > 1;
    const partition = partitioned && request.cursor ? /^env:([0-9]+):(.*)$/.exec(request.cursor) : null;
    const index = partition ? Number(partition[1]) : 0;
    const environment = environments[index];
    if (!environment || (partitioned && request.cursor && !partition)) throw new ProviderReadError('expired');
    const providerCursor = partitioned ? partition?.[2] : request.cursor;
    url.searchParams.set('environment', environment);
    url.searchParams.set('query', '');
    url.searchParams.set('start', request.start);
    url.searchParams.set('end', request.end);
    url.searchParams.set('sort', 'date');
    url.searchParams.set('limit', String(request.limit));
    if (providerCursor) url.searchParams.set('cursor', providerCursor);
    const response = await fetch(url, {
      headers: { Authorization: `Bearer ${request.token}`, Accept: 'application/json' },
      redirect: 'error',
      signal: request.signal,
    });
    if (!response.ok) await response.body?.cancel().catch(() => {});
    if (response.status === 429) {
      const retry = response.headers.get('retry-after');
      const deadline =
        retry && /^\d+(?:\.\d+)?$/.test(retry) ? Date.now() + Number(retry) * 1000 : Date.parse(retry || '');
      const reset = Number(response.headers.get('x-sentry-rate-limit-reset')) * 1000;
      throw new ProviderReadError(
        'throttled',
        Math.max(
          Date.now() + 1000,
          Number.isFinite(deadline) ? deadline : Date.now() + 60000,
          Number.isFinite(reset) ? reset : 0,
        ),
      );
    }
    if ([400, 410].includes(response.status) && providerCursor) throw new ProviderReadError('expired');
    if ([401, 403].includes(response.status)) throw new ProviderReadError('denied');
    if (!response.ok) throw new ProviderReadError('unavailable');
    if (Number(response.headers.get('content-length')) > 1048576) {
      await response.body?.cancel();
      throw new ProviderReadError('invalid');
    }
    const reader = response.body?.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    if (!reader) throw new ProviderReadError('invalid');
    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > 1048576) {
          await reader.cancel();
          throw new ProviderReadError('invalid');
        }
        chunks.push(value);
      }
    } finally {
      reader.releaseLock();
    }
    const issues = z
      .array(pollIssueSchema)
      .max(request.limit)
      .parse(JSON.parse(Buffer.concat(chunks).toString('utf8')));
    const signals = issues.flatMap<Signal>(issue => {
      const projectId = typeof issue.project === 'object' ? issue.project.id : issue.project;
      if (!request.projects.includes(projectId) || (issue.environment && issue.environment !== environment))
        throw new ProviderReadError('denied');
      // Reprocessing has no authoritative open or terminal disposition.
      if (issue.status === 'reprocessing') return [];
      const normalized = sentryProvider.normalizeWebhook(
        {
          installation: { uuid: 'poll' },
          action: issue.status === 'resolved' ? 'resolved' : issue.status === 'ignored' ? 'ignored' : 'updated',
          data: { issue: { ...issue, environment } },
        },
        new Headers({ 'sentry-hook-resource': 'issue' }),
      ).signal;
      // The list count covers only the polling window and environments.
      return [{ ...normalized, issueCount: undefined }];
    });
    const link = response.headers.get('link') || '';
    if (link.length > 8192) throw new ProviderReadError('invalid');
    const next = link.split(/,(?=\s*<)/).find(part => /rel="next"/.test(part) && /results="true"/.test(part));
    let nextCursor: string | undefined;
    if (next) {
      const href = /^\s*<([^>]+)>/.exec(next)?.[1];
      nextCursor =
        /;\s*cursor="([^"]+)"/.exec(next)?.[1] ||
        (href ? new URL(href, request.origin).searchParams.get('cursor') || undefined : undefined);
      if (!nextCursor || nextCursor === providerCursor) throw new ProviderReadError('invalid');
    }
    if (partitioned && nextCursor) nextCursor = `env:${index}:${nextCursor}`;
    else if (partitioned && index + 1 < environments.length) nextCursor = `env:${index + 1}:`;
    if (nextCursor && nextCursor.length > 500) throw new ProviderReadError('invalid');
    // Reserve time to commit the valid page even when an optional detail stalls.
    const countBudget = Math.min(2000, Math.floor(((request.deadline ?? Date.now() + 4000) - Date.now()) / 2));
    let quotaRetryAt: number | undefined;
    if (request.captureIssueCounts && countBudget > 0) {
      const countDeadline = AbortSignal.timeout(countBudget);
      const countSignal = AbortSignal.any([request.signal, countDeadline]);
      for (let offset = 0; offset < signals.length && !countSignal.aborted && !quotaRetryAt; offset += 4) {
        await Promise.all(
          signals.slice(offset, offset + 4).map(async signal => {
            let global: IssueState;
            try {
              global = await readSentryIssue({
                origin: request.origin,
                organization: request.organization,
                token: request.token,
                project: signal.project,
                issueId: signal.incidentId,
                signal: countSignal,
              });
            } catch (error) {
              request.signal.throwIfAborted();
              if (error instanceof ProviderReadError && error.status === 'throttled')
                quotaRetryAt = Math.max(quotaRetryAt ?? 0, error.retryAt ?? Date.now() + 60000);
              return;
            }
            if (Date.parse(global.lastSeen) === Date.parse(signal.observedAt) && global.count >= signal.count)
              signal.issueCount = global.count;
          }),
        );
      }
    }
    request.signal.throwIfAborted();
    return { signals, nextCursor, quotaRetryAt };
  },
  async getEvidence() {
    return {
      status: 'unavailable',
      reason:
        'Use observability_evidence in an active incident-bound Factory session; connection-wide evidence reads are disallowed.',
    };
  },
};

async function readSentryIssue(request: IssueRequest): Promise<IssueState> {
  const url = new URL(
    `/api/0/organizations/${encodeURIComponent(request.organization)}/issues/${encodeURIComponent(request.issueId)}/`,
    request.origin,
  );
  const response = await issueRequest(url, request);
  const value = await issueJSON(response);
  const parsed = issueSchema.extend({ status: z.enum(['unresolved', 'resolved', 'ignored']) }).safeParse(value);
  if (!parsed.success) throw new ProviderReadError('invalid');
  const issue = parsed.data;
  const projectId = typeof issue.project === 'object' ? issue.project.id : issue.project;
  if (issue.id !== request.issueId || projectId !== request.project || !issue.lastSeen || !issue.count)
    throw new ProviderReadError('invalid');
  return {
    status: issue.status === 'unresolved' ? 'open' : issue.status,
    lastSeen: issue.lastSeen,
    count: issue.count,
    substatus: value.substatus,
    ignoreDuration: value.statusDetails?.ignoreDuration,
  };
}

async function issueRequest(url: URL, request: IssueRequest, init: RequestInit = {}) {
  if (
    !sentryOrigins.includes(request.origin) ||
    !/^[A-Za-z0-9_-]+$/.test(request.organization) ||
    !/^[A-Za-z0-9_-]+$/.test(request.project) ||
    !/^[A-Za-z0-9_-]+$/.test(request.issueId)
  )
    throw new ProviderReadError('invalid');
  const response = await fetch(url, {
    ...init,
    headers: {
      Authorization: `Bearer ${request.token}`,
      Accept: 'application/json',
      'Content-Type': 'application/json',
    },
    redirect: 'error',
    signal: request.signal,
  });
  if (!response.ok) await response.body?.cancel().catch(() => {});
  if (response.status === 429) {
    const raw = response.headers.get('retry-after') || '';
    const until = /^\d+(?:\.\d+)?$/.test(raw) ? Date.now() + Number(raw) * 1000 : Date.parse(raw);
    throw new ProviderReadError(
      'throttled',
      Math.max(Date.now() + 1000, Number.isFinite(until) ? until : Date.now() + 60000),
    );
  }
  if ([401, 403, 404].includes(response.status)) throw new ProviderReadError('denied');
  if (!response.ok) throw new ProviderReadError('unavailable');
  return response;
}

async function issueJSON(response: Response): Promise<any> {
  const reader = response.body?.getReader();
  if (!reader) throw new ProviderReadError('invalid');
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > 1048576) {
        await reader.cancel();
        throw new ProviderReadError('invalid');
      }
      chunks.push(value);
    }
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new ProviderReadError('invalid');
  } finally {
    reader.releaseLock();
  }
}
