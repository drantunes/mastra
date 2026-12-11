import type { Connection } from '../../core/observability.ts';
import { redact } from './contracts.ts';
import type { Incident } from './storage.ts';

export const evidenceKinds = [
  'summary',
  'issue',
  'events',
  'stack',
  'release',
  'deploys',
  'trace',
  'logs',
  'metrics',
] as const;
export type EvidenceKind = (typeof evidenceKinds)[number];
export type Evidence = {
  status: 'available' | 'unsupported' | 'unavailable' | 'denied' | 'expired' | 'empty';
  citation: string;
  findings: string[];
  uncertainty: string;
};
// Credential destinations are an operator allowlist, never provider links.
const origins = new Set(['https://sentry.io', 'https://us.sentry.io', 'https://de.sentry.io']);
async function readJson(url: URL, token: string): Promise<{ status: number; value?: unknown }> {
  const response = await fetch(url, {
    headers: { authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(15000),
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
  return { status: 200, value: JSON.parse(Buffer.concat(chunks).toString('utf8')) };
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
function metricValues(value: unknown, period: string) {
  const rows = object(value).data;
  if (!Array.isArray(rows)) return [];
  return rows.slice(0, 10).flatMap(row =>
    ['count()', 'p95(span.duration)'].flatMap(field => {
      const measure = object(row)[field];
      return (typeof measure === 'number' || (typeof measure === 'string' && measure.trim())) &&
        Number.isFinite(Number(measure))
        ? [period + ' window ' + field + ': ' + Number(measure)]
        : [];
    }),
  );
}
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
export async function collectEvidence(
  connection: Connection,
  incident: Incident,
  kind: EvidenceKind,
  env: NodeJS.ProcessEnv,
): Promise<Evidence> {
  const citation = `observability:${incident.id}:v${incident.version}:${kind}`;
  const result = (status: Evidence['status'], uncertainty: string, findings: string[] = []): Evidence => ({
    status,
    citation,
    findings,
    uncertainty,
  });
  if (kind === 'summary')
    return result('available', 'Normalized provider facts are observations, not a verified cause.', [
      redact(incident.signal.summary),
      `occurrences: ${incident.count}`,
      `environment: ${incident.signal.environment}`,
      `release: ${incident.signal.release || 'unknown'}`,
    ]);
  if (connection.provider !== 'sentry') return result('unsupported', 'This provider retains normalized facts only.');
  const settings = connection.polling;
  if (!settings || !origins.has(settings.origin) || !env[settings.tokenEnv])
    return result('unavailable', 'Configure server-side Sentry read settings and credentials.');
  const ref = (type: string) => incident.signal.references.find(reference => reference.kind === type)?.id;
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
    });
  } else if (kind === 'release' || kind === 'deploys') {
    if (!release) return result('empty', 'No release reference was retained.');
    path = `${scope}/releases/${encodeURIComponent(release)}/`;
  } else {
    if ((kind === 'trace' || kind === 'logs') && !trace)
      return result('empty', 'No trace reference was retained; broad searches are disallowed.');
    path = `${scope}/events/`;
    const end = incident.signal.metric?.windowEnd || incident.lastSeen;
    const start = new Date(
      Math.max(
        Date.parse(incident.signal.metric?.windowStart || end) - (incident.signal.metric ? 0 : 900000),
        Date.parse(end) - 86400000,
      ),
    ).toISOString();
    query = new URLSearchParams({
      project: incident.signal.project,
      environment: incident.signal.environment,
      dataset: kind === 'logs' ? 'logs' : 'spans',
      start,
      end,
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
    let response = await readJson(url, env[settings.tokenEnv]!);
    if (response.status === 401 || response.status === 403) return result('denied', 'Provider denied this capability.');
    if (response.status === 404 || response.status === 410)
      return result('expired', 'Provider evidence is missing or outside retention.');
    if (response.status === 400)
      return result('unsupported', 'Provider does not support this scoped dataset or query.');
    if (response.status !== 200)
      return result('unavailable', 'Provider unavailable or rate limited; no unrestricted fallback.');
    const data = object(response.value);
    if (
      (kind === 'issue' || kind === 'stack') &&
      data.project &&
      String(object(data.project).id || data.project) !== incident.signal.project
    )
      return result('denied', 'Provider returned unrelated project evidence.');
    if (kind === 'release' || kind === 'deploys') {
      if (
        !Array.isArray(data.projects) ||
        !data.projects.some(project => String(object(project).id) === incident.signal.project)
      )
        return result('denied', 'Release project membership could not be established.');
      if (kind === 'deploys') {
        response = await readJson(new URL(`${path}deploys/`, settings.origin), env[settings.tokenEnv]!);
        if (response.status !== 200)
          return result(
            response.status === 403 ? 'denied' : response.status === 404 ? 'expired' : 'unavailable',
            'Deploy evidence unavailable.',
          );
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
    if (kind === 'events')
      response.value = (Array.isArray(response.value) ? response.value : []).filter(row => {
        const value = object(row);
        const environment =
          value.environment ||
          (Array.isArray(value.tags) ? value.tags.find((tag: any) => tag.key === 'environment')?.value : undefined);
        return (
          (!value.projectID || String(value.projectID) === incident.signal.project) &&
          environment === incident.signal.environment
        );
      });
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
      const prior = await readJson(url, env[settings.tokenEnv]!);
      const current = metricValues(response.value, 'current');
      const previous = metricValues(prior.value, 'baseline');
      const findings = [...current, ...previous];
      if (prior.status !== 200)
        return result(readStatus(prior.status), 'Baseline read failed. No measured comparison.', findings);
      const metric = incident.signal.metric;
      if (metric?.current !== undefined) findings.push('Normalized current: ' + metric.current);
      if (metric?.baseline !== undefined) findings.push('Normalized baseline: ' + metric.baseline);
      return result(
        findings.length ? 'available' : 'empty',
        current.length && previous.length
          ? 'Compare matching aggregates across the two periods, accounting for sampling.'
          : 'Current or baseline observations are missing. No measured comparison.',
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
