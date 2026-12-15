import { z } from 'zod';
import type {
  Evidence,
  EvidenceKind,
  IncidentEvidenceRequest,
  MetricPeriod,
  ProviderEvidence,
} from '../../../core/contracts/evidence-contracts.ts';
import { isSentryOrigin } from '../../../core/contracts/sentry-contracts.ts';
import { metricSchema } from '../../../core/contracts/signal-contracts.ts';
import { redact } from '../../../helpers/redact-sensitive-text.ts';

// Credential destinations are an operator allowlist, never provider links.
async function readJson(
  url: URL,
  token: string,
  signal: AbortSignal,
): Promise<{ status: number; value?: unknown; link?: string | null }> {
  const response = await fetch(url, {
    headers: { authorization: `Bearer ${token}` },
    signal,
    redirect: 'error',
  });
  if (!response.ok) {
    await response.body?.cancel();
    return { status: response.status };
  }
  if (Number(response.headers.get('content-length') || 0) > 262144) {
    await response.body?.cancel();
    throw new Error('Evidence exceeds limit');
  }
  const reader = response.body?.getReader();
  if (!reader) return { status: 200 };
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > 262144) {
        await reader.cancel();
        throw new Error('Evidence exceeds limit');
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return { status: 200, value: JSON.parse(Buffer.concat(chunks).toString('utf8')), link: response.headers.get('link') };
}

function object(value: unknown): Record<string, any> {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, any>) : {};
}

function quote(value: string) {
  return `"${value.replace(/[\\"\r\n]/g, '')}"`;
}

function readStatus(code: number): Evidence['status'] {
  if (code === 401 || code === 403) return 'denied';
  if (code === 404 || code === 410) return 'expired';
  return code === 400 ? 'unsupported' : 'unavailable';
}

export function hasConcreteSentryMetricScope(project: string, environment: string | null | undefined) {
  // A leading sign or dollar sigil would allow Sentry's all-project selectors.
  return (
    typeof project === 'string' &&
    /^[A-Za-z0-9][A-Za-z0-9_-]{0,199}$/.test(project) &&
    typeof environment === 'string' &&
    /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/.test(environment) &&
    !/^(?:unknown|none)$/i.test(environment) &&
    redact(environment) === environment
  );
}
const sentrySettingsRequired = 'Configure server-side Sentry read settings and credentials.';
const errorCountQueries = {
  'error-only': '(event.type:error) AND (level:error)',
  'default-and-error': '(event.type:default OR event.type:error) AND (level:error)',
};

function hasNextPage(link?: string | null) {
  return link
    ?.split(/,(?=\s*<)/)
    .some(link => /;\s*rel="next"(?:\s*;|\s*$)/.test(link) && /;\s*results="true"(?:\s*;|\s*$)/.test(link));
}

function validMetricValue(field: string, value: unknown): value is number {
  return (
    typeof value === 'number' &&
    Number.isFinite(value) &&
    value >= 0 &&
    (field !== 'count()' || Number.isSafeInteger(value))
  );
}

async function readMetricPeriod(url: URL, token: string, signal: AbortSignal, field: string): Promise<MetricPeriod> {
  let response;
  try {
    response = await readJson(url, token, signal);
  } catch {
    return { status: 'unavailable', limitation: 'could not be read' };
  }
  if (response.status !== 200) {
    const status = readStatus(response.status);
    return { status, limitation: `provider returned ${status}` };
  }
  const nextPage = hasNextPage(response.link);
  if (nextPage)
    return { status: 'empty', limitation: 'provider returned more than one row for the selected aggregate' };
  const rows = object(response.value).data;
  if (Array.isArray(rows) && rows.length === 0) return { status: 'empty', limitation: 'measurement is missing' };
  const row = Array.isArray(rows) && rows.length === 1 ? object(rows[0]) : {};
  if (Object.keys(row).length !== 1 || !Object.hasOwn(row, field))
    return { status: 'empty', limitation: 'expected one ungrouped row with the selected aggregate' };
  const value = row[field];
  if (value === null) return { status: 'empty', limitation: 'measurement is missing' };
  if (!validMetricValue(field, value))
    return { status: 'empty', limitation: 'selected aggregate has an invalid value' };
  return { value };
}

async function readSentryAlertMetrics({
  incident,
  settings,
  signal,
}: Omit<IncidentEvidenceRequest, 'kind'>): Promise<ProviderEvidence> {
  const { project, environment, observedAt } = incident.signal;
  const metric = metricSchema.safeParse(incident.signal.metric).data;
  const population = metric?.sentryAlertPopulation;
  const unproven: ProviderEvidence = {
    status: 'unsupported',
    uncertainty: 'The retained rule does not establish a supported, scoped Sentry alert population.',
    findings: [],
  };
  if (!metric || !population || !hasConcreteSentryMetricScope(project, environment)) return unproven;
  const count = population.kind === 'error-count';
  const field = count ? 'count()' : 'p95(span.duration)';
  const start = Date.parse(metric.windowStart);
  const end = Date.parse(metric.windowEnd);
  const duration = end - start;
  if (metric.measure !== field || end !== Date.parse(observedAt) || !(duration > 0 && duration <= 86400000))
    return unproven;
  if (
    !settings?.token ||
    !isSentryOrigin(settings.origin) ||
    !/^[A-Za-z0-9][A-Za-z0-9_-]{0,199}$/.test(settings.organization)
  )
    return { status: 'unavailable', uncertainty: sentrySettingsRequired, findings: [] };

  const url = new URL(`/api/0/organizations/${encodeURIComponent(settings.organization)}/events/`, settings.origin);
  const query = new URLSearchParams({
    project,
    environment,
    dataset: count ? 'errors' : 'spans',
    field,
    query: count ? errorCountQueries[population.eventTypes] : `span.op:${population.spanOperation}`,
    per_page: '2',
    allowAggregateConditions: 'false',
  });
  const findings: string[] = [];
  const limitations: string[] = [];
  let failed: Evidence['status'] | undefined;
  for (const [label, periodStart, periodEnd] of [
    ['Current', start, end],
    ['Baseline', start - duration, start],
  ] as const) {
    query.set('start', new Date(periodStart).toISOString());
    query.set('end', new Date(periodEnd).toISOString());
    url.search = query.toString();
    const period = await readMetricPeriod(url, settings.token, signal, field);
    if ('value' in period) findings.push(`${label.toLowerCase()} window ${field}: ${period.value}`);
    else {
      limitations.push(`${label} window ${period.limitation}.`);
      if (period.status !== 'empty') failed ??= period.status;
    }
  }
  return {
    status: failed ?? (findings.length ? 'available' : 'empty'),
    uncertainty: limitations.length
      ? `${limitations.join(' ')} No measured comparison.`
      : `Comparable aggregates across both periods: ${field}. Account for sampling.`,
    findings,
  };
}

function metricValues(response: Awaited<ReturnType<typeof readJson>>) {
  const rows = object(response.value).data;
  if (!Array.isArray(rows) || rows.length !== 1 || hasNextPage(response.link)) return [];
  const row = object(rows[0]);
  const fields = ['count()', 'p95(span.duration)'];
  if (Object.keys(row).some(key => !fields.includes(key))) return [];
  return fields.flatMap(field => {
    const measure = row[field];
    const value = typeof measure === 'string' && measure.trim() ? Number(measure) : measure;
    return validMetricValue(field, value) ? [{ field, value }] : [];
  });
}

const deployTimestamp = z.iso.datetime({ offset: true });

function selected(value: unknown, kind: EvidenceKind): string[] {
  const data = object(value);
  const rows = Array.isArray(value) ? value : Array.isArray(data.data) ? data.data : [value];
  const findings: string[] = [];
  for (const raw of rows.slice(0, 10)) {
    const row = object(raw);
    // Only selected diagnostic fields cross the transcript boundary. Headers,
    // user/request objects, raw logs and complete stacks are never serialized.
    for (const key of [
      'id',
      'eventID',
      'title',
      'type',
      'status',
      'count',
      'userCount',
      'firstSeen',
      'lastSeen',
      'dateCreated',
      'version',
      'environment',
      'release',
      'timestamp',
      'transaction',
      'duration',
      'span.duration',
      'count()',
      'p95(span.duration)',
      'message',
    ]) {
      if ((typeof row[key] === 'string' || typeof row[key] === 'number') && !(kind === 'logs' && key === 'message'))
        findings.push(`${key}: ${redact(String(row[key])).slice(0, 300)}`);
    }
    if (kind === 'deploys') {
      for (const key of ['dateStarted', 'dateFinished']) {
        const timestamp = deployTimestamp.safeParse(row[key]);
        if (timestamp.success) findings.push(`${key}: ${timestamp.data}`);
      }
    }
    if (kind === 'logs') findings.push('A matching scoped log observation is present; raw log text withheld.');
    if (kind === 'stack') {
      for (const entry of Array.isArray(row.entries) ? row.entries.slice(0, 10) : []) {
        if (entry.type !== 'exception') continue;
        for (const exception of Array.isArray(entry.data?.values) ? entry.data.values.slice(0, 3) : []) {
          findings.push(`exception: ${redact(String(exception.type || 'unknown')).slice(0, 100)}`);
          for (const frame of (exception.stacktrace?.frames || [])
            .filter((frame: any) => frame.inApp === true || frame.in_app === true)
            .slice(-5)) {
            const file = String(frame.filename || 'unknown').replace(/[?#].*$/, '');
            findings.push(
              `application frame: ${redact(file).slice(0, 150)}:${Number(frame.lineNo || frame.lineno) || '?'} ${redact(String(frame.function || '')).slice(0, 100)}`,
            );
          }
        }
      }
    }
  }
  return findings.slice(0, 30);
}

function incidentWindow({ signal, lastSeen }: IncidentEvidenceRequest['incident']) {
  const end = signal.metric?.windowEnd || lastSeen;
  const start = new Date(
    Math.max(Date.parse(signal.metric?.windowStart || end) - (signal.metric ? 0 : 900000), Date.parse(end) - 86400000),
  ).toISOString();
  return { start, end };
}

export async function readSentryEvidence({
  kind,
  incident,
  settings,
  signal,
}: IncidentEvidenceRequest): Promise<ProviderEvidence> {
  const result = (status: Evidence['status'], uncertainty: string, findings: string[] = []): ProviderEvidence => ({
    status,
    uncertainty,
    findings,
  });
  const ref = (type: string) => incident.signal.references.find(reference => reference.kind === type)?.id;
  if (kind === 'metrics' && ref('alert')) return readSentryAlertMetrics({ incident, settings, signal });
  if (!settings?.token || !isSentryOrigin(settings.origin)) return result('unavailable', sentrySettingsRequired);
  const issue = ref('issue');
  const event = ref('event');
  const release = incident.signal.release || ref('release');
  const trace = ref('trace');
  const scope = `/api/0/organizations/${encodeURIComponent(settings.organization)}`;
  let path: string;
  let query: URLSearchParams | undefined;
  if (kind === 'issue' || kind === 'events' || kind === 'stack') {
    if (!issue || (kind === 'stack' && !event)) return result('empty', 'No bound issue/event reference was retained.');
    path = `${scope}/issues/${encodeURIComponent(issue)}/${kind === 'issue' ? '' : kind === 'stack' ? `events/${encodeURIComponent(event!)}/` : 'events/'}`;
    query = new URLSearchParams({
      project: incident.signal.project,
      environment: incident.signal.environment,
      per_page: '10',
      ...(kind === 'events' ? incidentWindow(incident) : {}),
    });
  } else if (kind === 'release' || kind === 'deploys') {
    if (!release) return result('empty', 'No release reference was retained.');
    path = `${scope}/releases/${encodeURIComponent(release)}/`;
  } else {
    if ((kind === 'trace' || kind === 'logs') && !trace)
      return result('empty', 'No trace reference was retained; broad searches are disallowed.');
    path = `${scope}/events/`;
    query = new URLSearchParams({
      project: incident.signal.project,
      environment: incident.signal.environment,
      dataset: kind === 'logs' ? 'logs' : 'spans',
      ...incidentWindow(incident),
      per_page: '10',
      query: `environment:${quote(incident.signal.environment)}${trace ? ` trace:${quote(trace)}` : ''}${release ? ` release:${quote(release)}` : ''}`,
    });
    if (kind === 'metrics') {
      query.append('field', 'count()');
      query.append('field', 'p95(span.duration)');
    } else {
      query.append('field', 'id');
      query.append('field', 'timestamp');
      query.append('field', 'trace');
    }
  }
  try {
    const url = new URL(path, settings.origin);
    if (query) url.search = query.toString();
    let response = await readJson(url, settings.token, signal);
    if (response.status === 401 || response.status === 403) return result('denied', 'Provider denied this capability.');
    if (response.status === 404 || response.status === 410)
      return result('expired', 'Provider evidence is missing or outside retention.');
    if (response.status === 400)
      return result('unsupported', 'Provider does not support this scoped dataset or query.');
    if (response.status !== 200)
      return result('unavailable', 'Provider unavailable or rate limited; no unrestricted fallback.');
    const data = object(response.value);
    if (
      (kind === 'issue' && String(object(data.project).id) !== incident.signal.project) ||
      (kind === 'stack' && String(data.projectID) !== incident.signal.project)
    )
      return result('denied', 'Provider returned unrelated project evidence.');
    if (kind === 'release' || kind === 'deploys') {
      if (
        !Array.isArray(data.projects) ||
        !data.projects.some(project => String(object(project).id) === incident.signal.project)
      )
        return result('denied', 'Release project membership could not be established.');
      if (kind === 'deploys') {
        const url = new URL(`${path}deploys/`, settings.origin);
        url.searchParams.set('project', incident.signal.project);
        response = await readJson(url, settings.token, signal);
        if (response.status !== 200) return result(readStatus(response.status), 'Deploy evidence unavailable.');
        response.value = (Array.isArray(response.value) ? response.value : []).filter(
          row => object(row).environment === incident.signal.environment,
        );
      }
    }
    if (kind === 'stack') {
      const environment =
        data.environment ||
        (Array.isArray(data.tags) ? data.tags.find((tag: any) => tag.key === 'environment')?.value : undefined);
      if (environment !== incident.signal.environment)
        return result('denied', 'Event environment did not match the retained incident.');
    }
    if (kind === 'events' && query) {
      const start = Date.parse(query.get('start')!);
      const end = Date.parse(query.get('end')!);
      response.value = (Array.isArray(response.value) ? response.value : []).filter(row => {
        const value = object(row);
        const environment =
          value.environment ||
          (Array.isArray(value.tags) ? value.tags.find((tag: any) => tag.key === 'environment')?.value : undefined);
        const timestamp = value.dateCreated ?? value.timestamp;
        const at = typeof timestamp === 'string' ? Date.parse(timestamp) : NaN;
        return (
          (!value.projectID || String(value.projectID) === incident.signal.project) &&
          environment === incident.signal.environment &&
          at >= start &&
          at <= end
        );
      });
    }
    if (kind === 'logs' || kind === 'trace') {
      const rows = Array.isArray(data.data) ? data.data : [];
      // Require a matching trace identity even if a provider ignores its query.
      response.value = rows.filter((row: any) => String(row.trace || row['trace.id'] || row.trace_id || '') === trace);
    }
    if (kind === 'metrics' && query) {
      const end = Date.parse(query.get('end')!);
      const start = Date.parse(query.get('start')!);
      const baseline = new URLSearchParams(query);
      baseline.set('start', new Date(start - (end - start)).toISOString());
      baseline.set('end', new Date(start).toISOString());
      const url = new URL(path, settings.origin);
      url.search = baseline.toString();
      const current = metricValues(response);
      const findings = current.map(item => 'current window ' + item.field + ': ' + item.value);
      let prior;
      try {
        prior = await readJson(url, settings.token, signal);
      } catch {
        return result('unavailable', 'Baseline read failed. No measured comparison.', findings);
      }
      if (prior.status !== 200)
        return result(readStatus(prior.status), 'Baseline read failed. No measured comparison.', findings);
      const previous = metricValues(prior);
      findings.push(...previous.map(item => 'baseline window ' + item.field + ': ' + item.value));
      const matching = [
        ...new Set(current.filter(item => previous.some(other => other.field === item.field)).map(item => item.field)),
      ];
      return result(
        findings.length ? 'available' : 'empty',
        matching.length
          ? 'Comparable aggregates across both periods: ' + matching.join(', ') + '. Account for sampling.'
          : 'No matching observations across the two periods. No measured comparison.',
        findings,
      );
    }
    const findings = selected(response.value, kind);
    return result(
      findings.length ? 'available' : 'empty',
      'Evidence is bounded to retained references and time windows; missing observations do not prove absence.',
      findings,
    );
  } catch {
    return result('unavailable', 'Bounded provider read failed; no raw payload retained.');
  }
}
