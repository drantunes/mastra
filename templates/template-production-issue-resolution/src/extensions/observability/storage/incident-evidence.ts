import type { Incident } from '../../../core/contracts/intake-storage-contracts.ts';
import type { Connection } from '../../../core/contracts/observability-config-contracts.ts';
import type { Signal } from '../../../core/contracts/signal-contracts.ts';
import { canonical, identity } from '../../../helpers/observability-identity.ts';

export function occurrenceReference(reference: Signal['references'][number]) {
  return reference.kind === 'trace' || reference.kind === 'event';
}

export function eventEvidence(signal: Signal) {
  const references = signal.references.filter(occurrenceReference);
  if (!references.length) return;
  const { project, service, environment, release, observedAt } = signal;
  return { project, service, environment, release, observedAt, references };
}

export function occurrenceApplies(signal: Signal, event: NonNullable<Incident['latestOccurrence']>) {
  return (
    event.project === signal.project &&
    event.service === signal.service &&
    event.environment === signal.environment &&
    event.release === signal.release
  );
}

// Keep the full stable facts on the incident for fingerprinting and authorization.
// Only the bounded card projection needs to trade older references for the latest event.
export function handoffReferences({ signal, latestOccurrence }: Incident) {
  if (!latestOccurrence || !occurrenceApplies(signal, latestOccurrence)) return signal.references;
  const stable = signal.references.filter(reference => !occurrenceReference(reference));
  const available = 20 - latestOccurrence.references.length;
  if (stable.length > available) stable.sort((a, b) => Number(b.kind === 'issue') - Number(a.kind === 'issue'));
  return [...stable.slice(0, available), ...latestOccurrence.references];
}

export function facts(signal: Signal): string {
  // Occurrence counters/timestamps change without requiring the same symptom to be classified again.
  return identity(
    canonical({
      kind: signal.kind,
      status: signal.status,
      severity: signal.severity,
      summary: signal.summary,
      service: signal.service,
      environment: signal.environment,
      origin: signal.origin,
      release: signal.release,
      metric: signal.metric,
      references: signal.references
        .filter(reference => !occurrenceReference(reference))
        .map(canonical)
        .sort(),
    }),
  );
}

export function issueObservation(incident: Incident | undefined) {
  return (
    incident?.issueObservation ??
    (incident?.signal.issueCount === undefined
      ? undefined
      : { observedAt: incident.signal.observedAt, count: incident.signal.issueCount })
  );
}

export function isLaterSentryOccurrence(previous: Incident, signal: Signal, newEvent: boolean) {
  if (
    signal.status !== 'open' ||
    !signal.references.some(reference => reference.kind === 'issue' && reference.id === signal.incidentId) ||
    (!newEvent && signal.countMode !== 'snapshot')
  )
    return false;
  const observedAt = Date.parse(signal.observedAt);
  // An event's issue envelope can report a lastSeen later than the event.
  // Only the admitted event or snapshot's own timestamp establishes order.
  if (observedAt <= Date.parse(previous.signal.observedAt)) return false;
  const last = issueObservation(previous);
  // If both observations carry an issue-wide count, it must agree with the
  // timestamp order. Scoped list counts cover variable windows.
  return (
    !last ||
    (observedAt > Date.parse(last.observedAt) && (signal.issueCount === undefined || signal.issueCount > last.count))
  );
}

export function eligibility(connection: Connection, incident: Incident): string {
  const { signal, application, count } = incident;
  const policy = connection.policy;
  if (!connection.enabled) return 'disabled';
  if (!application) return 'unmapped';
  if (incident.reconcile) return 'reconciliation_required';
  if (signal.status !== 'open') return 'inactive';
  if (!connection.signals.includes(signal.kind)) return 'signal_filtered';
  if (signal.origin === 'observability-extension' && !policy.allowSelfObservation) return 'self_observation';
  if (!policy.environments.includes(signal.environment)) return 'environment_filtered';
  if (policy.services.length && !policy.services.includes(signal.service)) return 'service_filtered';
  if (!policy.severities.includes(signal.severity)) return 'severity_filtered';
  if (policy.ignore.some(text => signal.summary.includes(text))) return 'ignored';
  if (count < policy.minimumCount) return 'minimum_count';
  if (policy.minimumSamples && (!signal.metric || (signal.metric.sampleCount ?? 0) < policy.minimumSamples))
    return 'minimum_samples';
  if (
    policy.minimumRegressionRatio &&
    (!signal.metric?.baseline ||
      signal.metric.current === undefined ||
      signal.metric.current / signal.metric.baseline < policy.minimumRegressionRatio)
  )
    return 'regression_threshold';
  return 'eligible';
}

export function scopedIncidentId(connection: Connection, provider: string, signal: Signal) {
  return identity(
    connection.orgId,
    connection.installation,
    connection.id,
    provider,
    signal.project,
    signal.kind,
    signal.incidentId,
  );
}
