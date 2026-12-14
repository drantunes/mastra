import { WorkerHealth } from './worker-health.ts';
import { createHash, randomUUID } from 'node:crypto';
import { setTimeout } from 'node:timers/promises';
import { UniqueViolationError } from '@mastra/core/storage';
import type { CollectionSchema, FactoryStorage, FactoryStorageOps } from '@mastra/core/storage';
import { githubRepository } from '../../core/observability.ts';
import type { Application, Connection } from '../../core/observability.ts';
import { observeIssueActions } from './reconciliation.ts';
import { safeSignal, type Decision, type Signal } from './contracts.ts';
import {
  bindingTable,
  claimPageSize,
  indexColumns,
  indexTables,
  issueActionCheckpointComplete,
  issueActionIndexVersion,
  issueActionTable,
  legacyIndexTableCount,
  maintainingOps,
  queueIndexTable,
  queueReadersIndexed,
  queueTables,
  type QueueIndex,
} from './queue-index.ts';

export const tables = {
  guards: 'observability_connections',
  receipts: 'observability_receipts',
  occurrences: 'observability_occurrences',
  incidents: 'observability_incidents',
  tasks: 'observability_pretriage',
  handoffs: 'observability_handoffs',
  polls: 'observability_polls',
  quotas: 'observability_quotas',
  investigations: 'observability_investigations',
  investigationHistory: 'observability_investigation_history',
  bindings: 'observability_card_bindings',
  approvals: 'observability_build_approvals',
  buildIntents: 'observability_build_intents',
  dispositions: 'observability_dispositions',
  issueActions: issueActionTable,
  queueIndex: queueIndexTable,
};
const pollProgressTable = 'observability_poll_progress';
const schemas: CollectionSchema[] = [...Object.values(tables), pollProgressTable].map(name => ({
  name,
  columns: {
    id: { type: 'text', primaryKey: true },
    connection: { type: 'text' },
    ...([tables.occurrences, tables.tasks, tables.issueActions].includes(name)
      ? { incident: { type: 'text' as const, nullable: true } }
      : {}),
    ...(queueTables.includes(name) || name === tables.issueActions
      ? {
          runnable: { type: 'boolean' as const, default: false },
          readyAt: { type: 'bigint' as const, default: 0 },
        }
      : {}),
    ...(name === tables.occurrences
      ? { mode: { type: 'text' as const, nullable: true }, observedAtMs: { type: 'bigint' as const, nullable: true } }
      : {}),
    ...(name === bindingTable ? { cardId: { type: 'text' as const, nullable: true } } : {}),
    ...(name === tables.buildIntents
      ? {
          incident: { type: 'text' as const },
          version: { type: 'bigint' as const },
          transitionId: { type: 'text' as const, nullable: true },
          recoveryPending: { type: 'boolean' as const, default: false },
          recoveryPendingAt: { type: 'bigint' as const, nullable: true },
          recoveryAttempts: { type: 'bigint' as const, default: 0 },
          recoveryNextAt: { type: 'bigint' as const, default: 0 },
        }
      : {}),
    data: { type: 'json' },
  },
  indexes: [
    { name: `${name}_connection`, columns: ['connection'] },
    { name: `${name}_connection_page`, columns: ['connection', 'id'] },
    ...(queueTables.includes(name) || name === tables.issueActions
      ? [{ name: `${name}_ready`, columns: ['connection', 'runnable', 'readyAt', 'id'] }]
      : []),
    ...(name === tables.occurrences
      ? [
          { name: `${name}_mode_incident`, columns: ['mode', 'incident', 'id'] },
          { name: `${name}_snapshot_overlap`, columns: ['incident', 'mode', 'observedAtMs', 'id'] },
          { name: `${name}_legacy_observed_at`, columns: ['observedAtMs', 'id'] },
        ]
      : []),
    ...(name === bindingTable ? [{ name: `${name}_card`, columns: ['cardId', 'id'] }] : []),
    ...(name === tables.issueActions
      ? [{ name: `${name}_connection_incident`, columns: ['connection', 'incident'] }]
      : []),
    ...(name === tables.buildIntents
      ? [
          { name: `${name}_incident_version`, columns: ['incident', 'version', 'id'] },
          { name: `${name}_recovery_pending`, columns: ['connection', 'recoveryPending', 'recoveryNextAt', 'id'] },
          { name: `${name}_transition`, columns: ['connection', 'transitionId'] },
        ]
      : []),
    ...([tables.occurrences, tables.tasks].includes(name) ? [{ name: `${name}_incident`, columns: ['incident'] }] : []),
  ],
}));
export function identity(...parts: string[]): string {
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex');
}
export type Incident = {
  id: string;
  connection: string;
  provider: string;
  signal: Signal;
  version: number;
  fingerprint: string;
  latestOccurrence?: Pick<Signal, 'project' | 'service' | 'environment' | 'release' | 'observedAt' | 'references'>;
  ingressRevision?: number;
  distinctEvents: number;
  issueObservation?: { observedAt: string; count: number };
  terminalRecurrence?: TerminalCardEntry;
  snapshotCount: number;
  count: number;
  firstSeen: string;
  lastSeen: string;
  eligibility: string;
  reconcile: boolean;
  application?: Application;
  scope?: { orgId: string; installation: string };
  destination?: string;
  evaluation?: string;
  snapshotThrough?: string;
  snapshotFrom?: string;
  decision?: { version: number; brief: Decision };
  history: { version: number; disposition: string; reason: string }[];
  lastScheduledAt?: number;
  triageHeldByPause?: boolean;
};
export type Task = {
  id: string;
  incidentId: string;
  version: number;
  status: 'pending' | 'running' | 'complete' | 'obsolete' | 'exhausted' | 'pause_held';
  attempts: number;
  due: number;
  leaseUntil: number;
  token?: string;
  reason?: string;
};
export type Handoff = {
  incidentId: string;
  version: number;
  status: 'pending' | 'running' | 'complete' | 'held' | 'pause_held';
  application: Application;
  brief: Decision;
  source: { provider: string; connection: string; project: string; incidentId: string };
  count: number;
  references: Signal['references'];
  token?: string;
  leaseUntil?: number;
  due?: number;
  attempts?: number;
  workItemId?: string;
  reason?: string;
  investigationStarted?: boolean;
};
export type ReviewVerification = {
  attemptId: string;
  version: number;
  workItemId: string;
  bindingId: string;
  commit: string;
  commands: NonNullable<Application['verificationCommands']>;
  verifiedAt: string;
};
export type Investigation = {
  incidentId: string;
  workItemId: string;
  version: number;
  bindingId: string;
  classification:
    | 'confirmed_defect'
    | 'performance_regression'
    | 'external_dependency'
    | 'infrastructure'
    | 'expected_behavior'
    | 'duplicate'
    | 'insufficient_evidence';
  findings: string;
  uncertainty: string;
  citations: string[];
  recordedAt: string;
  evidence?: { bindingId: string; citations: string[]; statuses: string[] };
  capabilityStatuses?: Record<string, string>;
  issue?: { status: 'intent' | 'ambiguous' | 'rejected' | 'complete'; marker: string; url?: string; number?: number };
  comparisonTarget?: string;
  comparisonBase?: string;
  verification?: { bindingId: string; commit: string; commands: string[] };
  reviewVerificationAttemptId?: string;
  reviewVerification?: ReviewVerification;
  reviewApproval?: { bindingId: string; commit: string; verificationAttemptId?: string };
  reviewVerdict?: {
    token: string;
    leaseUntil: number;
    bindingId: string;
    commit: string;
    verificationAttemptId?: string;
  };
  reviewPublication?: {
    token: string;
    leaseUntil: number;
    bindingId: string;
    verificationAttemptId: string;
    commit: string;
    branch: string;
    base: string;
  };
  changeRequest?: {
    url: string;
    commit: string;
    closed?: true;
    reviewBindingId?: string;
    verificationAttemptId?: string;
  };
};
type Row<T> = Record<string, unknown> & { id: string; connection: string; data: T };
type LegacyBuildApproval = { cardId: string; userId: string; transitionId: string; version: number };
type BuildIntent = { cardId: string; userId: string; ingressId: string; version: number };
type RecordedBuildIntent = BuildIntent & {
  transitionId: string;
  expectedRevision: number;
  transitionPending?: boolean;
  transitionPendingAt?: number;
};
export type PollState = {
  nextDue: number;
  retryAt: number;
  attempts: number;
  leaseUntil: number;
  owner?: string;
  token?: string;
  cursor?: string;
  windowStart?: string;
  windowEnd?: string;
  watermark?: string;
  catchUpThrough?: string;
  lastRetentionGap?: { start: string; end: string; reason: 'provider_retention' };
  pages: number;
  backlog: boolean;
  health: 'configured' | 'healthy' | 'throttled' | 'denied' | 'unavailable' | 'invalid' | 'expired';
  claimRevision?: number;
  quota?: string;
  quotaRetryAt?: number;
  paused?: boolean;
};
export type PollClaim = { connection: Connection; state: PollState; quota: string };
type PollCompatibility = { scope: string; cursorKey: string; retryKey: string; interval: number };
type PollProgress = PollState & Partial<PollCompatibility>;
type Quota = { retryAt: number; revision: number };
type Guard = {
  orgId: string;
  installation: string;
  provider: string;
  configuration: string;
  paused: boolean;
  budgetStart: number;
  used: number;
  revision: number;
};
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object')
    return `{${Object.entries(value)
      .filter(([, entry]) => entry !== undefined)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, value]) => `${JSON.stringify(key)}:${canonical(value)}`)
      .join(',')}}`;
  return JSON.stringify(value) ?? 'null';
}
export function configurationIdentity(connection: Connection): string {
  return identity(canonical(connection));
}
export function pollQuotaIdentity(connection: Connection): string {
  const { origin, quotaIdentity } = connection.polling!;
  return identity(connection.provider, origin, 'organization-issues', quotaIdentity || 'shared-caller');
}
function pollCompatibility(connection: Connection): PollCompatibility {
  const { origin, organization, pageSize, tokenEnv, interval } = connection.polling!;
  const projects = connection.projects;
  const environments = connection.policy.environments;
  const selection = (values: string[]) => [...new Set(values)].sort();
  return {
    scope: identity(
      connection.orgId,
      connection.installation,
      connection.provider,
      origin,
      organization,
      canonical(selection(projects)),
      canonical(selection(environments)),
    ),
    // Provider cursors belong to the request shape and credential binding.
    cursorKey: identity(canonical(projects), canonical(environments), String(pageSize), tokenEnv),
    retryKey: identity(pollQuotaIdentity(connection), tokenEnv),
    interval,
  };
}
function releasePollLease(state: PollState): void {
  state.owner = undefined;
  state.token = undefined;
  state.leaseUntil = 0;
  state.claimRevision = undefined;
}
function applicationAuthority(application: Application) {
  const { issueCreationAuthorized, verificationCommands, ...base } = application;
  return {
    ...base,
    ...(issueCreationAuthorized ? { issueCreationAuthorized } : {}),
    ...(verificationCommands?.length ? { verificationCommands } : {}),
  };
}
function destinationIdentity(application: Application): string {
  return identity(canonical(applicationAuthority(application)));
}
export function sameApplication(left: Application, right: Application): boolean {
  const normalize = (value: Application) => ({
    ...applicationAuthority(value),
    repository: githubRepository(value.repository),
  });
  try {
    return canonical(normalize(left)) === canonical(normalize(right));
  } catch {
    return false;
  }
}
export function applicationFor(connection: Connection, signal: Pick<Signal, 'project' | 'service'>) {
  return connection.applications.find(app => app.project === signal.project && app.service === signal.service);
}
function matchesDestination(application: Application, destination: string): boolean {
  const base = applicationAuthority(application);
  const repositories = new Set([application.repository]);
  try {
    const slug = githubRepository(application.repository);
    repositories.add(slug);
    repositories.add(`https://github.com/${slug}`);
    repositories.add(`https://github.com/${slug}.git`);
  } catch {
    /* Intake can retain an unresolved mapping without using credentials. */
  }
  return [...repositories].some(repository =>
    [
      { ...base, repository },
      {
        ...base,
        repository,
        issueCreationAuthorized: application.issueCreationAuthorized ?? false,
        verificationCommands: application.verificationCommands || [],
      },
    ].some(candidate => identity(canonical(candidate)) === destination),
  );
}
function transactionContended(error: unknown): boolean {
  // Retry only explicit transaction-abort/lock codes. A failed rollback or an
  // uncertain connection/commit result must propagate to the provider as 503.
  for (let depth = 0; depth < 5 && typeof error === 'object' && error !== null; depth++) {
    if (error instanceof AggregateError) return false;
    const { code, cause } = error as { code?: unknown; cause?: unknown };
    if (
      code === '40001' ||
      code === '40P01' ||
      (typeof code === 'string' && /^(SQLITE_BUSY|SQLITE_LOCKED)(_|$)/.test(code))
    )
      return true;
    error = cause;
  }
  return false;
}
function occurrenceReference(reference: Signal['references'][number]) {
  return reference.kind === 'trace' || reference.kind === 'event';
}
function eventEvidence(signal: Signal) {
  const references = signal.references.filter(occurrenceReference);
  if (!references.length) return;
  const { project, service, environment, release, observedAt } = signal;
  return { project, service, environment, release, observedAt, references };
}
function facts(signal: Signal): string {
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
function issueObservation(incident: Incident | undefined) {
  return (
    incident?.issueObservation ??
    (incident?.signal.issueCount === undefined
      ? undefined
      : { observedAt: incident.signal.observedAt, count: incident.signal.issueCount })
  );
}

function isLaterSentryOccurrence(previous: Incident, signal: Signal, newEvent: boolean) {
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

function eligibility(connection: Connection, incident: Incident): string {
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

type CardBinding = { cardId: string; application: Application };
type TerminalCardEntry = { cardId: string; enteredAt: string };
type ObservedTerminalEntry = TerminalCardEntry & { incidentVersion: number };

function scopedIncidentId(connection: Connection, provider: string, signal: Signal) {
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

type Occurrence = Row<{ mode: Signal['countMode']; observedAt: string }> & { observedAtMs: number | null };

export class QueueMigrationConflict extends Error {}

export class IntakeStorage {
  readonly workerHealth = new WorkerHealth();
  readonly storage: FactoryStorage;
  private readonly terminalCardEntry?: (binding: CardBinding) => Promise<string | undefined>;
  constructor(storage: FactoryStorage, terminalCardEntry?: (binding: CardBinding) => Promise<string | undefined>) {
    this.storage = storage;
    this.terminalCardEntry = terminalCardEntry;
  }
  private async countUncoveredEvents(ops: FactoryStorageOps, incident: string, through: number, from: number) {
    let count = 0;
    const pageSize = 100;
    // A keyset cursor doubles as the range boundary. The empty ID sorts before
    // every occurrence ID, so each traversal starts just outside the interval.
    const ranges = [
      [through + 1, 'asc'],
      [Math.min(from, through + 1), 'desc'],
    ] as const;
    for (const [boundary, dir] of ranges) {
      if (!Number.isFinite(boundary)) continue;
      let cursor: [number, string] = [boundary, ''];
      for (;;) {
        const page = await ops.findMany<Occurrence>(
          tables.occurrences,
          { incident, mode: 'event' },
          {
            orderBy: [
              ['observedAtMs', dir],
              ['id', dir],
            ],
            cursor: { values: cursor },
            limit: pageSize,
          },
        );
        count += page.length;
        if (page.length < pageSize) break;
        const last = page.at(-1)!;
        cursor = [last.observedAtMs!, last.id];
      }
    }
    // Older replicas can still write rows with neither timestamp projection
    // nor mode. Read only those unprojected candidates in bounded batches.
    let legacyCursor: string | undefined;
    for (;;) {
      const page = await ops.findMany<Occurrence>(
        tables.occurrences,
        { incident, observedAtMs: null, mode: { in: ['event', null] } },
        {
          orderBy: [['id', 'asc']],
          ...(legacyCursor ? { cursor: { values: [legacyCursor] } } : {}),
          limit: pageSize,
        },
      );
      for (const row of page) {
        const at = Date.parse(row.data.observedAt);
        if (row.data.mode === 'event' && (at > through || at < from)) count++;
      }
      if (page.length < pageSize) return count;
      legacyCursor = page.at(-1)!.id;
    }
  }
  async init(connections: Connection[]): Promise<void> {
    await this.storage.ensureCollections(schemas);
    // Backfill the occurrence projection in bounded batches. Null rows remain
    // readable while an older replica is still writing them.
    let occurrenceCursor: string | undefined;
    for (;;) {
      const next = await this.storage.withTransaction(async ops => {
        const legacy = await ops.findMany<Occurrence>(
          tables.occurrences,
          { observedAtMs: null },
          {
            orderBy: [['id', 'asc']],
            limit: 100,
            ...(occurrenceCursor ? { cursor: { values: [occurrenceCursor] } } : {}),
          },
        );
        for (const row of legacy) {
          const { mode, observedAt } = row.data;
          const observedAtMs = Date.parse(observedAt);
          if ((mode === 'event' || mode === 'snapshot') && Number.isFinite(observedAtMs))
            await ops.updateMany(tables.occurrences, { id: row.id, observedAtMs: null }, { mode, observedAtMs });
        }
        return legacy.length === 100 ? legacy.at(-1)!.id : undefined;
      });
      if (next === undefined) break;
      occurrenceCursor = next;
    }
    for (const connection of connections) {
      // Initialize once; an operator pause and budget survive configuration reload/restart.
      let createdGuard = false;
      if (!(await this.storage.ops.findOne(tables.guards, { id: connection.id }))) {
        try {
          await this.storage.ops.insertOne(tables.guards, {
            id: connection.id,
            connection: connection.id,
            data: {
              orgId: connection.orgId,
              installation: connection.installation,
              provider: connection.provider,
              configuration: configurationIdentity(connection),
              paused: false,
              budgetStart: 0,
              used: 0,
              revision: 0,
            },
          });
          createdGuard = true;
        } catch (error) {
          if (!(error instanceof UniqueViolationError)) throw error;
        }
      }
      const guard = await this.storage.ops.findOne<Row<Guard>>(tables.guards, { id: connection.id });
      if (guard?.data.orgId !== connection.orgId)
        throw new Error('Connection organization cannot change while durable records exist. Use a new connection ID.');
      await this.transaction(connection.id, async (ops, guard) => {
        if (!(await ops.findOne(tables.queueIndex, { id: connection.id })))
          await ops.insertOne(tables.queueIndex, {
            id: connection.id,
            connection: connection.id,
            data: {
              mode: 'compatibility',
              version: issueActionIndexVersion,
              table: 0,
              complete: false,
              checked: 0,
              repaired: 0,
            },
          });
        // The active configuration fences workers from an older replica. A
        // connection's provider/installation identity stays pinned across reloads.
        const configuration = configurationIdentity(connection);
        await this.initializePoll(ops, connection, createdGuard || guard.configuration !== configuration);
        guard.configuration = configuration;
        await ops.updateMany(tables.guards, { id: connection.id }, { data: guard });
        for (const row of await ops.findMany<Row<Incident>>(tables.incidents, { connection: connection.id })) {
          await this.reevaluateIncident(ops, connection, guard, row.data);
          await ops.updateMany(tables.incidents, { id: row.id }, { data: row.data });
        }
      });
    }
  }
  private async initializePoll(ops: FactoryStorageOps, connection: Connection, changed: boolean) {
    const id = connection.id;
    const active = (await ops.findOne<Row<PollProgress>>(tables.polls, { id }))?.data;
    if (connection.mode === 'webhook') {
      if (active && changed) {
        releasePollLease(active);
        await ops.updateMany(tables.polls, { id }, { data: active });
      }
      return;
    }
    const keys = pollCompatibility(connection);
    if (
      !changed &&
      active?.scope === keys.scope &&
      active.cursorKey === keys.cursorKey &&
      active.retryKey === keys.retryKey &&
      active.interval === keys.interval
    )
      return;
    let progress = active;
    if (active?.scope !== keys.scope && (!active || active.scope || changed)) {
      if (active?.scope) {
        releasePollLease(active);
        await ops.upsertOne(pollProgressTable, ['id'], {
          id: identity(id, active.scope),
          connection: id,
          data: active,
        });
      }
      const archiveId = identity(id, keys.scope);
      progress = (await ops.findOne<Row<PollProgress>>(pollProgressTable, { id: archiveId }))?.data;
      if (progress) await ops.deleteMany(pollProgressTable, { id: archiveId });
    }
    progress ??= {
      nextDue: 0,
      retryAt: 0,
      attempts: 0,
      leaseUntil: 0,
      pages: 0,
      backlog: false,
      health: 'configured',
    };
    if (changed) releasePollLease(progress);
    if (
      progress.interval !== undefined &&
      progress.interval !== keys.interval &&
      progress.nextDue > 0 &&
      !progress.backlog &&
      !progress.windowEnd
    ) {
      // An idle deadline is the last completion time plus the saved interval.
      progress.nextDue = Math.max(0, progress.nextDue - progress.interval + keys.interval);
    }
    if (progress.cursor && progress.cursorKey && progress.cursorKey !== keys.cursorKey) {
      progress.cursor = undefined;
      progress.pages = 0;
    }
    if (progress.retryKey && progress.retryKey !== keys.retryKey) {
      progress.retryAt = 0;
      progress.attempts = 0;
      progress.quota = undefined;
      progress.health = 'configured';
    }
    await ops.upsertOne(tables.polls, ['id'], { id, connection: id, data: { ...progress, ...keys } });
  }
  private async reevaluateIncident(
    ops: FactoryStorageOps,
    connection: Connection,
    guard: Guard,
    incident: Incident,
    evidenceChanged = false,
    statusAcknowledgement = false,
  ): Promise<void> {
    const candidate = applicationFor(connection, incident.signal);
    // Preserve the first trusted destination; a later configuration or provider
    // update cannot silently move an existing incident to another repository.
    if (!incident.destination && incident.application) incident.destination = destinationIdentity(incident.application);
    const scopeMatches =
      guard.orgId === connection.orgId &&
      guard.installation === connection.installation &&
      guard.provider === connection.provider &&
      incident.scope?.orgId === connection.orgId &&
      incident.scope?.installation === connection.installation &&
      incident.provider === connection.provider &&
      connection.projects.includes(incident.signal.project);
    const active = guard.configuration === configurationIdentity(connection);
    if (!incident.destination && candidate && scopeMatches && active)
      incident.destination = destinationIdentity(candidate);
    const destinationMatches = candidate && incident.destination && matchesDestination(candidate, incident.destination);
    if (destinationMatches) incident.destination = destinationIdentity(candidate);
    incident.application = candidate && scopeMatches && active && destinationMatches ? candidate : undefined;
    const evaluation = !active
      ? 'configuration_changed'
      : !scopeMatches
        ? 'scope_changed'
        : candidate && !destinationMatches
          ? 'routing_changed'
          : eligibility(connection, incident);
    // Older versions used "paused" as an evaluation and discarded the claim.
    // Normalize that value without treating the lost reservation as recoverable.
    const previous = incident.evaluation ?? incident.eligibility;
    const changed = evidenceChanged || (!statusAcknowledgement && previous !== 'paused' && previous !== evaluation);
    incident.evaluation = evaluation;
    incident.eligibility = evaluation;
    if (changed) {
      incident.version++;
      delete incident.decision;
    }
    if (changed || evaluation !== 'eligible') {
      await ops.deleteMany(tables.handoffs, { id: incident.id });
      for (const row of await ops.findMany<Row<Task>>(tables.tasks, { incident: incident.id })) {
        if (row.data.incidentId !== incident.id || !['pending', 'running', 'pause_held'].includes(row.data.status))
          continue;
        await ops.updateMany(
          tables.tasks,
          { id: row.id },
          { data: { ...row.data, status: 'obsolete', token: undefined, leaseUntil: 0 } },
        );
      }
    }
  }
  async transaction<T>(connection: string, fn: (ops: FactoryStorageOps, guard: Guard) => Promise<T>): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      try {
        return await this.storage.withTransaction(
          async ops => {
            const row = await ops.updateAtomic<Row<Guard>>(tables.guards, { id: connection }, row => ({
              data: { ...row.data, revision: row.data.revision + 1 },
            }));
            if (!row) throw new Error('Connection guard unavailable');
            return fn(maintainingOps(ops), row.data);
          },
          { isolationLevel: 'serializable' },
        );
      } catch (error) {
        if (attempt >= 7 || !transactionContended(error)) throw error;
        // The PostgreSQL adapter's three immediate attempts can all see stale
        // snapshots in one burst. Start a fresh transaction after bounded jitter
        // so independent replicas make progress without process-local locking.
        const backoff = Math.min(10 * 2 ** attempt, 250);
        await setTimeout(backoff / 2 + (Math.random() * backoff) / 2);
      }
    }
  }
  async receive(
    connection: Connection,
    provider: string,
    delivery: string,
    signal: Signal,
  ): Promise<{ duplicate: boolean; incidentId: string }> {
    // Durable duplicate receipts can be acknowledged without waiting behind a
    // page transaction, preserving the webhook sender's short response budget.
    const receiptId = identity(connection.orgId, connection.installation, connection.id, provider, delivery);
    const receipt = await this.storage.ops.findOne<Row<{ incidentId: string }>>(tables.receipts, { id: receiptId });
    if (receipt) return { duplicate: true, incidentId: receipt.data.incidentId };
    const terminalEntry = await this.terminalEntry(connection, provider, signal);
    return this.transaction(connection.id, (ops, guard) =>
      this.receiveInTransaction(ops, guard, connection, provider, delivery, signal, terminalEntry),
    );
  }
  private async terminalEntry(
    connection: Connection,
    provider: string,
    signal: Signal,
  ): Promise<ObservedTerminalEntry | undefined> {
    if (!this.terminalCardEntry || provider !== 'sentry' || signal.status !== 'open') return;
    const id = scopedIncidentId(connection, provider, safeSignal(signal));
    const previous = await this.incident(id);
    if (!previous || !isLaterSentryOccurrence(previous, signal, true)) return;
    const binding = await this.cardBinding(id);
    if (!binding?.cardId) return;
    // The native card read shares the connection pool. Read it before the
    // receipt transaction. Recheck its entry before invalidating an incident.
    const enteredAt = await this.terminalCardEntry(binding);
    if (enteredAt && Date.parse(signal.observedAt) > Date.parse(enteredAt))
      return { cardId: binding.cardId, enteredAt, incidentVersion: previous.version };
  }
  private async receiveInTransaction(
    ops: FactoryStorageOps,
    guard: Guard,
    connection: Connection,
    provider: string,
    delivery: string,
    signal: Signal,
    terminalEntry: ObservedTerminalEntry | undefined,
    authoritativeBeforeRevision?: number,
  ): Promise<{ duplicate: boolean; incidentId: string }> {
    signal = safeSignal(signal);
    const incidentId = scopedIncidentId(connection, provider, signal);
    const receiptId = identity(connection.orgId, connection.installation, connection.id, provider, delivery);
    const occurrenceId = identity(incidentId, signal.countMode, signal.occurrenceId);
    if (guard.configuration !== configurationIdentity(connection)) throw new Error('Connection configuration changed');
    const existingReceipt = await ops.findOne<Row<{ incidentId: string }>>(tables.receipts, { id: receiptId });
    if (existingReceipt && authoritativeBeforeRevision === undefined)
      return { duplicate: true, incidentId: existingReceipt.data.incidentId };
    if (!existingReceipt)
      await ops.insertOne(tables.receipts, {
        id: receiptId,
        connection: connection.id,
        data: { incidentId, receivedAt: new Date().toISOString(), occurrenceId },
      });
    const existingOccurrence = await ops.findOne(tables.occurrences, { id: occurrenceId });
    if (existingOccurrence && authoritativeBeforeRevision === undefined) return { duplicate: true, incidentId };
    const newEvent = !existingOccurrence && signal.countMode === 'event';
    const observedAtMs = Date.parse(signal.observedAt);
    if (!existingOccurrence)
      await ops.insertOne(tables.occurrences, {
        id: occurrenceId,
        connection: connection.id,
        incident: incidentId,
        mode: signal.countMode,
        observedAtMs,
        data: { incidentId, mode: signal.countMode, observedAt: signal.observedAt },
      });
    const previous = (await ops.findOne<Row<Incident>>(tables.incidents, { id: incidentId }))?.data;
    // Older installations included trace IDs in the stored fingerprint. Compare
    // both signals with today's rules to preserve scheduled work on upgrade.
    const comparable = previous?.signal;
    const sameScope = comparable?.environment === signal.environment && comparable.service === signal.service;
    if (
      sameScope &&
      !signal.release &&
      (signal.countMode === 'snapshot' ||
        (provider === 'sentry' &&
          comparable.countMode === 'snapshot' &&
          Date.parse(comparable.observedAt) === Date.parse(signal.observedAt)))
    )
      signal = { ...signal, release: comparable.release };
    const enrichedSnapshot =
      sameScope &&
      comparable.countMode === 'snapshot' &&
      !comparable.release &&
      Date.parse(comparable.observedAt) === Date.parse(signal.observedAt);
    const previousFacts =
      comparable && facts(enrichedSnapshot ? { ...comparable, release: signal.release } : comparable);
    const statusOnly = Boolean(previous && facts({ ...signal, status: previous.signal.status }) === previousFacts);
    const actionObservation = await observeIssueActions(
      ops,
      connection.id,
      incidentId,
      provider,
      signal,
      statusOnly,
      !existingOccurrence,
      previous,
    );
    const stale = previous && Date.parse(signal.observedAt) < Date.parse(previous.signal.observedAt);
    const fingerprint = facts(signal);
    const authoritative =
      authoritativeBeforeRevision !== undefined && (previous?.ingressRevision || 0) <= authoritativeBeforeRevision;
    const ambiguous = Boolean(
      !authoritative &&
      !actionObservation.confirmation &&
      previous &&
      Date.parse(signal.observedAt) === Date.parse(previous.signal.observedAt) &&
      fingerprint !== previousFacts,
    );
    const meaningful =
      !previous || (!stale && !ambiguous && !actionObservation.confirmation && fingerprint !== previousFacts);
    let terminalRecurrence = false;
    if (
      terminalEntry &&
      previous?.version === terminalEntry.incidentVersion &&
      !meaningful &&
      !ambiguous &&
      !actionObservation.confirmation &&
      !actionObservation.recurrence &&
      isLaterSentryOccurrence(previous, signal, newEvent)
    ) {
      const binding = (
        await ops.findOne<Row<CardBinding>>(tables.bindings, {
          id: incidentId,
          connection: connection.id,
        })
      )?.data;
      // Compare with admitted intake evidence. The retired action's readback
      // may already include the incoming occurrence.
      terminalRecurrence =
        binding?.cardId === terminalEntry.cardId &&
        (await this.terminalCardEntry?.(binding)) === terminalEntry.enteredAt;
    }
    const incident: Incident = previous
      ? { ...previous }
      : {
          id: incidentId,
          connection: connection.id,
          provider,
          scope: { orgId: connection.orgId, installation: connection.installation },
          signal,
          version: 0,
          fingerprint,
          distinctEvents: 0,
          snapshotCount: 0,
          count: 0,
          firstSeen: signal.firstSeen || signal.observedAt,
          lastSeen: signal.lastSeen || signal.observedAt,
          eligibility: 'pending',
          reconcile: false,
          history: [],
        };
    if (terminalRecurrence && terminalEntry)
      incident.terminalRecurrence = { cardId: terminalEntry.cardId, enteredAt: terminalEntry.enteredAt };
    else if (meaningful || ambiguous || actionObservation.recurrence) delete incident.terminalRecurrence;
    if (newEvent) incident.distinctEvents = (incident.distinctEvents ?? 0) + 1;
    if (provider === 'sentry') {
      const last = issueObservation(previous);
      // Keep issue detail across representations of the same observation. A
      // scoped list snapshot or event alert cannot replace an issue-wide count.
      const observedAt = Date.parse(signal.observedAt);
      const lastAt = last ? Date.parse(last.observedAt) : -Infinity;
      incident.issueObservation =
        signal.issueCount !== undefined &&
        (observedAt > lastAt || (observedAt === lastAt && signal.issueCount > (last?.count ?? 0)))
          ? { observedAt: signal.observedAt, count: signal.issueCount }
          : last;
    }
    let snapshotChanged = false;
    if (signal.countMode === 'snapshot' && signal.count >= incident.snapshotCount) {
      const through = signal.lastSeen || signal.observedAt;
      if (
        signal.count > incident.snapshotCount ||
        !incident.snapshotThrough ||
        Date.parse(through) > Date.parse(incident.snapshotThrough)
      ) {
        incident.snapshotCount = signal.count;
        incident.snapshotThrough = through;
        incident.snapshotFrom = signal.firstSeen;
        snapshotChanged = true;
      }
    }
    // A cumulative snapshot already covers events in its interval. Distinct
    // later events add to that baseline until a newer snapshot covers them.
    const through = Date.parse(incident.snapshotThrough ?? '');
    const from = Date.parse(incident.snapshotFrom ?? '');
    if (newEvent && (!incident.snapshotThrough || observedAtMs > through || observedAtMs < from)) incident.count++;
    if (snapshotChanged) {
      const uncovered = await this.countUncoveredEvents(ops, incidentId, through, from);
      incident.count = Math.max(incident.count, incident.snapshotCount + uncovered);
    }
    if (Date.parse(signal.firstSeen || signal.observedAt) < Date.parse(incident.firstSeen))
      incident.firstSeen = signal.firstSeen || signal.observedAt;
    if (Date.parse(signal.lastSeen || signal.observedAt) > Date.parse(incident.lastSeen))
      incident.lastSeen = signal.lastSeen || signal.observedAt;
    if (!stale && !ambiguous) {
      incident.signal = signal;
      incident.fingerprint = fingerprint;
    }
    const priorEvidence = previous?.latestOccurrence ?? (previous && eventEvidence(previous.signal));
    const receivedEvidence = eventEvidence(signal);
    // Keep the newest applicable occurrence ahead of late observations from
    // other scopes. If the current release has no event, retain its predecessor
    // as historical evidence without exposing it to current stack lookups.
    const applicable = (event: NonNullable<typeof priorEvidence>) =>
      event.project === incident.signal.project &&
      event.service === incident.signal.service &&
      event.environment === incident.signal.environment &&
      event.release === incident.signal.release;
    const candidates = [priorEvidence, !ambiguous ? receivedEvidence : undefined]
      .filter((event): event is NonNullable<typeof priorEvidence> => Boolean(event))
      .reverse()
      .sort((left, right) => Date.parse(right.observedAt) - Date.parse(left.observedAt));
    const latest = candidates.find(applicable) ?? candidates[0];
    if (latest) {
      incident.latestOccurrence = latest;
      if (applicable(latest)) {
        const stable = incident.signal.references.filter(reference => !occurrenceReference(reference));
        incident.signal = { ...incident.signal, references: [...stable, ...latest.references].slice(0, 20) };
      }
    }
    if (ambiguous) incident.reconcile = true;
    else if (
      !stale &&
      previous &&
      (authoritative || Date.parse(signal.observedAt) > Date.parse(previous.signal.observedAt))
    )
      incident.reconcile = false;
    // The incident identity proves scope on a fresh authenticated admission;
    // old rows without this proof remain held during replay and recovery.
    incident.scope ||= { orgId: connection.orgId, installation: connection.installation };
    incident.ingressRevision = guard.revision;
    if (guard.paused) incident.triageHeldByPause = true;
    await this.reevaluateIncident(
      ops,
      connection,
      guard,
      incident,
      meaningful || ambiguous || actionObservation.recurrence || terminalRecurrence,
      actionObservation.confirmation,
    );
    await this.scheduleTriage(ops, connection, guard, incident);
    const pendingHandoff = await ops.findOne<Row<Handoff>>(tables.handoffs, { id: incidentId });
    if (pendingHandoff && pendingHandoff.data.version === incident.version) {
      await ops.updateMany(
        tables.handoffs,
        { id: incidentId },
        {
          data: {
            ...pendingHandoff.data,
            count: incident.count,
            references: incident.signal.references,
            ...(pendingHandoff.data.count !== incident.count ||
            JSON.stringify(pendingHandoff.data.references) !== JSON.stringify(incident.signal.references)
              ? { status: guard.paused ? 'pause_held' : 'pending' }
              : {}),
          },
        },
      );
    }
    await ops.upsertOne(tables.incidents, ['id'], { id: incidentId, connection: connection.id, data: incident });
    return { duplicate: false, incidentId };
  }

  async pollSchedule(connection: Connection, quota?: string): Promise<PollState | undefined> {
    const state = (await this.storage.ops.findOne<Row<PollState>>(tables.polls, { id: connection.id }))?.data;
    if (state) {
      const guard = (await this.storage.ops.findOne<Row<Guard>>(tables.guards, { id: connection.id }))?.data;
      state.paused = guard?.paused || guard?.configuration !== configurationIdentity(connection);
      const quotaId = quota || state.quota || (connection.polling && pollQuotaIdentity(connection));
      if (quotaId)
        state.quotaRetryAt = (await this.storage.ops.findOne<Row<Quota>>(tables.quotas, { id: quotaId }))?.data.retryAt;
    }
    return state;
  }
  async ensurePollQuota(quota: string): Promise<void> {
    try {
      await this.storage.ops.insertOne(tables.quotas, {
        id: quota,
        connection: quota,
        data: { retryAt: 0, revision: 0 },
      });
    } catch (error) {
      if (!(error instanceof UniqueViolationError)) throw error;
    }
  }
  async claimPoll(connection: Connection, owner: string, quota: string): Promise<PollClaim | undefined> {
    return this.transaction(connection.id, async (ops, guard) => {
      if (
        !connection.enabled ||
        connection.mode === 'webhook' ||
        guard.paused ||
        guard.configuration !== configurationIdentity(connection)
      )
        return;
      // This shared row serializes quota checks across connections and replicas.
      const budget = await ops.updateAtomic<Row<Quota>>(tables.quotas, { id: quota }, row => ({
        data: { ...row.data, revision: row.data.revision + 1 },
      }));
      if (!budget) throw new Error('Provider quota unavailable');
      const state = (await ops.findOne<Row<PollState>>(tables.polls, { id: connection.id }))!.data;
      const now = Date.now();
      if (Math.max(state.nextDue, state.retryAt, state.leaseUntil, budget?.data.retryAt || 0) > now) return;
      const settings = connection.polling!;
      if (settings.overlapMs >= settings.lookbackMs) throw new Error('Overlap must be smaller than lookback');
      state.claimRevision = guard.revision;
      state.quota = quota;
      state.owner = owner;
      state.token = randomUUID();
      state.leaseUntil = now + settings.leaseMs;
      if (!state.windowEnd) {
        state.catchUpThrough ??= new Date(now).toISOString();
        const start = state.watermark ? Date.parse(state.watermark) - settings.overlapMs : now - settings.lookbackMs;
        state.windowStart = new Date(start).toISOString();
        state.windowEnd = new Date(
          Math.min(Date.parse(state.catchUpThrough), start + settings.lookbackMs),
        ).toISOString();
        state.pages = 0;
      }
      await ops.updateMany(tables.polls, { id: connection.id }, { data: state });
      return { connection, state, quota };
    });
  }
  private async currentPoll(ops: FactoryStorageOps, guard: Guard, claim: PollClaim): Promise<PollState | undefined> {
    if (guard.paused || guard.configuration !== configurationIdentity(claim.connection)) return;
    const state = (await ops.findOne<Row<PollState>>(tables.polls, { id: claim.connection.id }))?.data;
    if (!state || state.token !== claim.state.token || state.leaseUntil <= Date.now()) return;
    return state;
  }
  async completePoll(
    claim: PollClaim,
    signals: Signal[],
    nextCursor?: string,
    retainedFrom?: string,
    quotaRetryAt?: number,
  ): Promise<boolean> {
    const { connection } = claim;
    if (signals.length > connection.polling!.pageSize || (nextCursor && nextCursor.length > 500))
      throw new Error('Invalid bounded page');
    const observations = await Promise.all(
      signals.map(async value => {
        const signal = safeSignal(value);
        if (!connection.projects.includes(signal.project)) throw new Error('Unauthorized poll project');
        return { signal, terminalEntry: await this.terminalEntry(connection, connection.provider, signal) };
      }),
    );
    return this.transaction(connection.id, async (ops, guard) => {
      const state = await this.currentPoll(ops, guard, claim);
      if (!state) return false;
      if (nextCursor && nextCursor === state.cursor) throw new Error('Invalid bounded page');
      for (const { signal, terminalEntry } of observations) {
        await this.receiveInTransaction(
          ops,
          guard,
          claim.connection,
          claim.connection.provider,
          `poll:${identity(
            signal.project,
            signal.kind,
            signal.incidentId,
            signal.occurrenceId,
            ...(connection.policy.environments.length > 1 ? [signal.environment] : []),
          )}`,
          signal,
          terminalEntry,
          claim.state.claimRevision,
        );
      }
      if (state.leaseUntil <= Date.now()) throw new Error('Poll lease expired before page commit');
      if (retainedFrom) {
        const cutoff = Date.parse(retainedFrom);
        if (!Number.isFinite(cutoff)) throw new Error('Invalid provider retention boundary');
        const start = state.windowStart!;
        const end = new Date(Math.min(cutoff, Date.parse(state.windowEnd!))).toISOString();
        if (end > start) {
          const previous = state.lastRetentionGap;
          state.lastRetentionGap = {
            start: previous && previous.end >= start ? previous.start : start,
            end: previous && previous.end > end ? previous.end : end,
            reason: 'provider_retention',
          };
        }
      }
      if (quotaRetryAt !== undefined) await this.deferPollQuota(ops, claim.quota, quotaRetryAt);
      state.pages++;
      state.cursor = nextCursor;
      state.backlog = Boolean(nextCursor);
      state.attempts = 0;
      state.retryAt = 0;
      state.health = 'healthy';
      releasePollLease(state);
      if (!nextCursor) {
        state.watermark = state.windowEnd;
        state.backlog = Boolean(state.catchUpThrough && state.watermark! < state.catchUpThrough);
        if (!state.backlog) state.catchUpThrough = undefined;
        state.windowStart = undefined;
        state.windowEnd = undefined;
      }
      state.nextDue = state.backlog ? Date.now() : Date.now() + claim.connection.polling!.interval;
      await ops.updateMany(tables.polls, { id: claim.connection.id }, { data: state });
      return true;
    });
  }
  async failPoll(claim: PollClaim, health: PollState['health'], retryAt?: number): Promise<void> {
    await this.transaction(claim.connection.id, async (ops, guard) => {
      const state = await this.currentPoll(ops, guard, claim);
      if (!state) return;
      state.attempts++;
      const backoff = Math.min(1000 * 2 ** Math.min(state.attempts - 1, 12), 3600000);
      state.retryAt = retryAt ?? Date.now() + Math.ceil(backoff / 2 + (Math.random() * backoff) / 2);
      if (health === 'expired') {
        state.cursor = undefined;
        state.pages = 0;
        state.backlog = true;
      }
      state.health = health;
      releasePollLease(state);
      if (health === 'throttled') await this.deferPollQuota(ops, claim.quota, state.retryAt);
      await ops.updateMany(tables.polls, { id: claim.connection.id }, { data: state });
    });
  }
  private async deferPollQuota(ops: FactoryStorageOps, id: string, retryAt: number) {
    const quota = await ops.updateAtomic<Row<Quota>>(tables.quotas, { id }, row => ({
      data: { retryAt: Math.max(retryAt, row.data.retryAt), revision: row.data.revision + 1 },
    }));
    if (!quota) throw new Error('Provider quota unavailable');
  }
  async releasePoll(claim: PollClaim): Promise<void> {
    await this.transaction(claim.connection.id, async (ops, guard) => {
      const state = await this.currentPoll(ops, guard, claim);
      if (!state) return;
      releasePollLease(state);
      await ops.updateMany(tables.polls, { id: claim.connection.id }, { data: state });
    });
  }
  async claim(
    connection: Connection,
    leaseMs: number,
    maxAttempts: number,
  ): Promise<{ task: Task; incident: Incident } | undefined> {
    return this.transaction(connection.id, async (ops, guard) => {
      if (guard.paused || !connection.enabled || guard.configuration !== configurationIdentity(connection)) return;
      const rows = await this.candidates<Task>(ops, tables.tasks, connection.id);
      for (const row of rows) {
        const task = row.data;
        if (!['pending', 'running'].includes(task.status) || task.due > Date.now() || task.leaseUntil > Date.now())
          continue;
        const incident = (await ops.findOne<Row<Incident>>(tables.incidents, { id: task.incidentId }))?.data;
        if (incident) {
          await this.reevaluateIncident(ops, connection, guard, incident);
          await ops.updateMany(tables.incidents, { id: incident.id }, { data: incident });
        }
        if (!incident || incident.version !== task.version || incident.eligibility !== 'eligible') {
          task.status = 'obsolete';
        } else if (task.attempts >= maxAttempts) {
          task.status = 'exhausted';
          task.reason = 'Pre-triage retries exhausted; correct configuration and replay.';
        } else {
          task.status = 'running';
          task.attempts++;
          task.token = randomUUID();
          task.leaseUntil = Date.now() + leaseMs;
          await ops.updateMany(tables.tasks, { id: row.id }, { data: task });
          return { task, incident };
        }
        await ops.updateMany(tables.tasks, { id: row.id }, { data: task });
      }
    });
  }
  async releaseTask(connection: Connection, task: Task): Promise<void> {
    await this.transaction(connection.id, async ops => {
      const current = (await ops.findOne<Row<Task>>(tables.tasks, { id: task.id }))?.data;
      if (!current || current.token !== task.token || current.status !== 'running') return;
      current.status = 'pending';
      current.token = undefined;
      current.leaseUntil = 0;
      current.attempts--;
      await ops.updateMany(tables.tasks, { id: task.id }, { data: current });
    });
  }
  async finish(connection: Connection, task: Task, brief?: Decision, retryMs = 5000, maxAttempts = 3): Promise<void> {
    await this.transaction(connection.id, async (ops, guard) => {
      if (guard.paused || guard.configuration !== configurationIdentity(connection)) return;
      const current = (await ops.findOne<Row<Task>>(tables.tasks, { id: task.id }))?.data;
      if (!current || current.token !== task.token || current.status !== 'running' || current.leaseUntil <= Date.now())
        return;
      const incident = (await ops.findOne<Row<Incident>>(tables.incidents, { id: task.incidentId }))?.data;
      if (incident) {
        await this.reevaluateIncident(ops, connection, guard, incident);
        await ops.updateMany(tables.incidents, { id: incident.id }, { data: incident });
      }
      if (!incident || incident.version !== task.version || incident.eligibility !== 'eligible')
        current.status = 'obsolete';
      else if (!brief) {
        current.status = current.attempts >= maxAttempts ? 'exhausted' : 'pending';
        current.reason = 'Pre-triage failed, timed out or returned an invalid brief.';
        current.due = Date.now() + Math.min(retryMs * 2 ** (current.attempts - 1), 3600000);
      } else {
        current.status = 'complete';
        current.reason = undefined;
        incident.decision = { version: task.version, brief };
        incident.history = [
          ...incident.history,
          { version: task.version, disposition: brief.disposition, reason: brief.reason },
        ].slice(-50);
        if (brief.disposition === 'forward')
          await ops.upsertOne(tables.handoffs, ['id'], {
            id: incident.id,
            connection: connection.id,
            data: {
              incidentId: incident.id,
              version: task.version,
              status: 'pending',
              application: incident.application,
              brief,
              source: {
                provider: incident.provider,
                connection: incident.connection,
                project: incident.signal.project,
                incidentId: incident.signal.incidentId,
              },
              count: incident.count,
              references: incident.signal.references,
              workItemId: (await ops.findOne<Row<Handoff>>(tables.handoffs, { id: incident.id }))?.data.workItemId,
              investigationStarted:
                (await ops.findOne<Row<Handoff>>(tables.handoffs, { id: incident.id }))?.data.version === task.version
                  ? (await ops.findOne<Row<Handoff>>(tables.handoffs, { id: incident.id }))?.data.investigationStarted
                  : false,
            },
          });
        await ops.updateMany(tables.incidents, { id: incident.id }, { data: incident });
      }
      current.leaseUntil = 0;
      await ops.updateMany(tables.tasks, { id: task.id }, { data: current });
    });
  }
  async recordBuildIntent(
    connection: Connection,
    incidentId: string,
    intent: BuildIntent & { expectedRevision: number },
  ) {
    return this.transaction(connection.id, async (ops, guard) => {
      if (guard.paused || guard.configuration !== configurationIdentity(connection)) return;
      const incident = await ops.findOne<Row<Incident>>(tables.incidents, {
        id: incidentId,
        connection: connection.id,
      });
      if (incident?.data.version !== intent.version) return;
      // A stale Factory revision can be retried under the same ingress. Give
      // each submitted version, revision and actor its own native transition ID.
      const id = identity(
        incidentId,
        intent.ingressId,
        String(intent.version),
        String(intent.expectedRevision),
        intent.userId,
      );
      const previous = await ops.findOne<Row<RecordedBuildIntent>>(tables.buildIntents, { id });
      if (previous) return previous.data;
      const data = { ...intent, transitionId: randomUUID(), transitionPending: false };
      await ops.insertOne(tables.buildIntents, {
        id,
        connection: connection.id,
        incident: incidentId,
        version: intent.version,
        transitionId: data.transitionId,
        recoveryPending: false,
        recoveryAttempts: 0,
        recoveryNextAt: 0,
        data,
      });
      return data;
    });
  }
  async *buildIntents(incidentId: string, version: number): AsyncGenerator<BuildIntent | RecordedBuildIntent> {
    let cursor: string | undefined;
    do {
      const rows = await this.storage.ops.findMany<Row<RecordedBuildIntent> & { incident: string }>(
        tables.buildIntents,
        { incident: incidentId, version },
        { orderBy: [['id', 'asc']], limit: 100, ...(cursor ? { cursor: { values: [cursor] } } : {}) },
      );
      for (const row of rows) {
        const {
          transitionPending: _transitionPending,
          transitionPendingAt: _transitionPendingAt,
          ...intent
        } = row.data;
        yield intent;
      }
      cursor = rows.length === 100 ? rows.at(-1)!.id : undefined;
    } while (cursor);
    const legacy = (await this.storage.ops.findOne<Row<LegacyBuildApproval>>(tables.approvals, { id: incidentId }))
      ?.data;
    // Older rows called the ingress identity `transitionId`.
    if (legacy?.version === version)
      yield { cardId: legacy.cardId, userId: legacy.userId, version, ingressId: legacy.transitionId };
  }
  async buildIntentByTransition(
    connection: Connection,
    incidentId: string,
    transitionId: string,
  ): Promise<RecordedBuildIntent | undefined> {
    const row = await this.storage.ops.findOne<Row<RecordedBuildIntent>>(tables.buildIntents, {
      connection: connection.id,
      incident: incidentId,
      transitionId,
    });
    return row && 'transitionId' in row.data && row.data.transitionId === transitionId ? row.data : undefined;
  }
  async *buildIntentsForConnection(connection: Connection): AsyncGenerator<{
    incidentId: string;
    intent: RecordedBuildIntent;
    pendingAt: number;
    attempts: number;
    nextAt: number;
  }> {
    const now = Date.now();
    const rows = await this.storage.ops.findMany<
      Row<RecordedBuildIntent> & {
        incident: string;
        recoveryPendingAt?: number;
        recoveryAttempts?: number;
        recoveryNextAt?: number;
      }
    >(
      tables.buildIntents,
      { connection: connection.id, recoveryPending: true },
      {
        orderBy: [
          ['recoveryNextAt', 'asc'],
          ['id', 'asc'],
        ],
        limit: 25,
      },
    );
    for (const row of rows) {
      const nextAt = Number(row.recoveryNextAt) || 0;
      if (nextAt > now) break;
      if ('transitionId' in row.data && typeof row.incident === 'string')
        yield {
          incidentId: row.incident,
          intent: row.data,
          pendingAt: Number(row.recoveryPendingAt) || 0,
          attempts: Number(row.recoveryAttempts) || 0,
          nextAt,
        };
    }
  }
  async deferBuildIntentRecovery(connection: Connection, incidentId: string, transitionId: string, retryBy = Infinity) {
    return this.transaction(connection.id, async ops => {
      const row = await ops.findOne<Row<RecordedBuildIntent> & { recoveryAttempts?: number }>(tables.buildIntents, {
        connection: connection.id,
        incident: incidentId,
        transitionId,
      });
      if (!row || row.recoveryPending !== true) return;
      const attempts = Math.min((Number(row.recoveryAttempts) || 0) + 1, 30);
      const delayMs = Math.min(1000 * 2 ** Math.min(attempts, 8), 300_000);
      const nextAt = Math.min(Date.now() + delayMs, retryBy);
      const data = {
        ...row.data,
        transitionPending: true,
        transitionPendingAt: row.data.transitionPendingAt ?? Date.now(),
      };
      await ops.updateMany(
        tables.buildIntents,
        { id: row.id },
        {
          data,
          recoveryAttempts: attempts,
          recoveryNextAt: nextAt,
        },
      );
      return { attempts, nextAt };
    });
  }
  async setBuildIntentTransitionPending(
    connection: Connection,
    incidentId: string,
    transitionId: string,
    pending: boolean,
  ) {
    return this.transaction(connection.id, async ops => {
      const row = await ops.findOne<Row<RecordedBuildIntent>>(tables.buildIntents, {
        connection: connection.id,
        incident: incidentId,
        transitionId,
      });
      if (!row) return false;
      const pendingAt = pending
        ? row.data.transitionPending
          ? (row.data.transitionPendingAt ?? Date.now())
          : Date.now()
        : undefined;
      const data = {
        ...row.data,
        transitionPending: pending,
        ...(pendingAt ? { transitionPendingAt: pendingAt } : {}),
      };
      if (!pending) delete data.transitionPendingAt;
      const attempts = pending ? Number(row.recoveryAttempts) || 0 : 0;
      const nextAt = pending ? Number(row.recoveryNextAt) || Date.now() : 0;
      await ops.updateMany(
        tables.buildIntents,
        { id: row.id },
        {
          data,
          recoveryPending: pending,
          recoveryPendingAt: pendingAt ?? null,
          recoveryAttempts: attempts,
          recoveryNextAt: nextAt,
        },
      );
      return true;
    });
  }
  async settleBuildIntentIfCurrent(
    connection: Connection,
    incidentId: string,
    transitionId: string,
    version: number,
    cardId: string,
  ) {
    return this.transaction(connection.id, async (ops, guard) => {
      if (!connection.enabled || guard.paused || guard.configuration !== configurationIdentity(connection))
        return false;
      const incidentRow = await ops.findOne<Row<Incident>>(tables.incidents, {
        id: incidentId,
        connection: connection.id,
      });
      const bindingRow = await ops.findOne<Row<CardBinding>>(tables.bindings, {
        id: incidentId,
        connection: connection.id,
      });
      const reportRow = await ops.findOne<Row<Investigation>>(tables.investigations, {
        id: incidentId,
        connection: connection.id,
      });
      const intentRow = await ops.findOne<Row<RecordedBuildIntent>>(tables.buildIntents, {
        connection: connection.id,
        incident: incidentId,
        transitionId,
      });
      const incident = incidentRow?.data;
      const binding = bindingRow?.data;
      const report = reportRow?.data;
      const currentApplication = incident && applicationFor(connection, incident.signal);
      if (
        !incident ||
        incident.version !== version ||
        !binding ||
        binding.cardId !== cardId ||
        !currentApplication ||
        !sameApplication(currentApplication, binding.application) ||
        !incident.application ||
        !sameApplication(incident.application, binding.application) ||
        !report ||
        report.version !== version ||
        report.workItemId !== cardId ||
        intentRow?.data.version !== version ||
        intentRow.data.cardId !== cardId
      )
        return false;
      const data = { ...intentRow.data, transitionPending: false };
      delete data.transitionPendingAt;
      await ops.updateMany(
        tables.buildIntents,
        { id: intentRow.id },
        {
          data,
          recoveryPending: false,
          recoveryPendingAt: null,
          recoveryAttempts: 0,
          recoveryNextAt: 0,
        },
      );
      return true;
    });
  }
  async connectionActive(connection: Connection): Promise<boolean> {
    const guard = (await this.storage.ops.findOne<Row<Guard>>(tables.guards, { id: connection.id }))?.data;
    return Boolean(
      connection.enabled && guard && !guard.paused && guard.configuration === configurationIdentity(connection),
    );
  }
  async cardIntent(connection: Connection, incidentId: string, application: Application): Promise<string> {
    return this.transaction(connection.id, async (ops, guard) => {
      if (guard.paused || guard.configuration !== configurationIdentity(connection))
        throw new Error('Card intent unavailable');
      const previous = await ops.findOne<Row<{ nonce: string; application: Application }>>(tables.bindings, {
        id: incidentId,
      });
      if (previous) {
        if (!sameApplication(previous.data.application, application)) throw new Error('Card intent target changed');
        return previous.data.nonce;
      }
      const nonce = randomUUID();
      await ops.insertOne(tables.bindings, { id: incidentId, connection: connection.id, data: { nonce, application } });
      return nonce;
    });
  }
  async ownsCard(cardId: string): Promise<boolean> {
    if (await this.storage.ops.findOne(tables.bindings, { cardId })) return true;
    // Mixed-version writers may have produced a JSON-only binding. Compatibility
    // scans are paged and disappear once every connection has switched readers.
    let cursor: string | undefined;
    do {
      const states = await this.storage.ops.findMany<Row<QueueIndex>>(
        tables.queueIndex,
        {},
        {
          orderBy: [['id', 'asc']],
          limit: 100,
          ...(cursor ? { cursor: { values: [cursor] } } : {}),
        },
      );
      for (const state of states) {
        if (queueReadersIndexed(state.data)) continue;
        let after: string | undefined;
        do {
          const rows = await this.storage.ops.findMany<Row<{ cardId?: string }>>(
            tables.bindings,
            { connection: state.connection },
            { orderBy: [['id', 'asc']], limit: 100, ...(after ? { cursor: { values: [after] } } : {}) },
          );
          if (rows.some(row => row.data.cardId === cardId)) return true;
          after = rows.length === 100 ? rows.at(-1)!.id : undefined;
        } while (after);
      }
      cursor = states.length === 100 ? states.at(-1)!.id : undefined;
    } while (cursor);
    // An activation may have backfilled the binding after the initial lookup.
    return Boolean(await this.storage.ops.findOne(tables.bindings, { cardId }));
  }
  async bindCard(connection: Connection, incidentId: string, cardId: string, application: Application): Promise<void> {
    await this.transaction(connection.id, async (ops, guard) => {
      if (guard.paused || guard.configuration !== configurationIdentity(connection))
        throw new Error('Card binding configuration unavailable');
      const previous = await ops.findOne<Row<{ cardId: string; application: Application }>>(tables.bindings, {
        id: incidentId,
      });
      if (
        previous &&
        ((previous.data.cardId && previous.data.cardId !== cardId) ||
          !sameApplication(previous.data.application, application))
      )
        throw new Error('Native card binding cannot change');
      if (!previous) throw new Error('Durable card intent required');
      await ops.updateMany(tables.bindings, { id: incidentId }, { data: { ...previous.data, cardId, application } });
    });
  }
  async cardBinding(incidentId: string): Promise<{ cardId: string; application: Application } | undefined> {
    return (
      await this.storage.ops.findOne<Row<{ cardId: string; application: Application }>>(tables.bindings, {
        id: incidentId,
      })
    )?.data;
  }
  async incident(id: string): Promise<Incident | undefined> {
    return (await this.storage.ops.findOne<Row<Incident>>(tables.incidents, { id }))?.data;
  }
  async handoff(id: string): Promise<Handoff | undefined> {
    return (await this.storage.ops.findOne<Row<Handoff>>(tables.handoffs, { id }))?.data;
  }
  async claimHandoff(connection: Connection, leaseMs = 60000): Promise<Handoff | undefined> {
    return this.transaction(connection.id, async (ops, guard) => {
      if (!connection.enabled || guard.paused || guard.configuration !== configurationIdentity(connection)) return;
      for (const row of await this.candidates<Handoff>(ops, tables.handoffs, connection.id)) {
        const handoff = row.data;
        if (
          (handoff.status !== 'pending' && handoff.status !== 'running') ||
          (handoff.leaseUntil || 0) > Date.now() ||
          (handoff.due || 0) > Date.now()
        )
          continue;
        const incident = (await ops.findOne<Row<Incident>>(tables.incidents, { id: handoff.incidentId }))?.data;
        if (!incident) {
          handoff.status = 'held';
          await ops.updateMany(tables.handoffs, { id: row.id }, { data: handoff });
          continue;
        }
        await this.reevaluateIncident(ops, connection, guard, incident);
        if (
          incident.version !== handoff.version ||
          incident.decision?.version !== incident.version ||
          incident.decision.brief.disposition !== 'forward' ||
          incident.eligibility !== 'eligible' ||
          !incident.application
        ) {
          handoff.status = 'held';
          handoff.token = undefined;
          handoff.leaseUntil = 0;
          await ops.updateMany(tables.handoffs, { id: row.id }, { data: handoff });
          continue;
        }
        handoff.application = incident.application;
        handoff.count = incident.count;
        handoff.references = incident.signal.references;
        handoff.token = randomUUID();
        handoff.leaseUntil = Date.now() + leaseMs;
        handoff.status = 'running';
        handoff.attempts = (handoff.attempts || 0) + 1;
        await ops.updateMany(tables.handoffs, { id: row.id }, { data: handoff });
        return handoff;
      }
    });
  }
  async currentHandoff(connection: Connection, claim: Handoff): Promise<boolean> {
    const handoff = await this.handoff(claim.incidentId);
    const incident = await this.incident(claim.incidentId);
    const guard = (await this.storage.ops.findOne<Row<Guard>>(tables.guards, { id: connection.id }))?.data;
    return Boolean(
      guard &&
      !guard.paused &&
      guard.configuration === configurationIdentity(connection) &&
      handoff &&
      handoff.token === claim.token &&
      (handoff.leaseUntil || 0) > Date.now() &&
      incident?.version === claim.version &&
      incident.decision?.version === claim.version &&
      incident.decision.brief.disposition === 'forward',
    );
  }
  async finishHandoff(
    connection: Connection,
    claim: Handoff,
    result?: { workItemId: string; investigationStarted: boolean },
  ): Promise<void> {
    await this.transaction(connection.id, async (ops, guard) => {
      if (guard.paused || guard.configuration !== configurationIdentity(connection)) return;
      const row = await ops.findOne<Row<Handoff>>(tables.handoffs, { id: claim.incidentId });
      if (
        !row ||
        row.data.token !== claim.token ||
        row.data.version !== claim.version ||
        (row.data.leaseUntil || 0) <= Date.now()
      )
        return;
      const data = row.data;
      data.status =
        result && data.count === claim.count && JSON.stringify(data.references) === JSON.stringify(claim.references)
          ? 'complete'
          : 'pending';
      data.reason = result
        ? undefined
        : 'Native handoff unavailable; check the configured project, compatible board, repository and runtime. Retry is automatic.';
      if (result) Object.assign(data, result);
      data.token = undefined;
      data.leaseUntil = 0;
      data.due = result ? 0 : Date.now() + Math.min(1000 * 2 ** Math.min(data.attempts || 1, 10), 60000);
      await ops.updateMany(tables.handoffs, { id: claim.incidentId }, { data });
    });
  }
  async investigation(id: string): Promise<Investigation | undefined> {
    return (await this.storage.ops.findOne<Row<Investigation>>(tables.investigations, { id }))?.data;
  }
  async updateInvestigation<T>(
    connection: Connection,
    incidentId: string,
    expectedVersion: number | 'incident-lifetime',
    update: (
      current: Investigation | undefined,
    ) => Promise<{ value: Investigation; result: T }> | { value: Investigation; result: T },
  ): Promise<T> {
    return this.transaction(connection.id, async (ops, guard) => {
      if (guard.paused || guard.configuration !== configurationIdentity(connection))
        throw new Error('Investigation configuration unavailable');
      if (expectedVersion !== 'incident-lifetime') {
        const incident = await ops.findOne<Row<Incident>>(tables.incidents, {
          id: incidentId,
          connection: connection.id,
        });
        if (incident?.data.version !== expectedVersion)
          throw new Error('Incident version changed. Read the current evidence and retry.');
      }
      const current = (await ops.findOne<Row<Investigation>>(tables.investigations, { id: incidentId }))?.data;
      const { value, result } = await update(current);
      if (current?.findings && value.version > current.version)
        await ops.upsertOne(tables.investigationHistory, ['id'], {
          id: identity(incidentId, String(current.version)),
          connection: connection.id,
          data: current,
        });
      // External creation belongs to the incident lifetime, not an evidence
      // version. Never forget an uncertain write or regress a known reference.
      if (current?.issue) {
        if (value.issue && value.issue.marker !== current.issue.marker)
          throw new Error('Incident issue intent cannot change');
        if (
          current.issue.status === 'complete' &&
          value.issue?.status === 'complete' &&
          value.issue.url !== current.issue.url
        )
          throw new Error('Confirmed incident issue reference cannot change');
        value.issue = current.issue.status === 'complete' ? current.issue : value.issue || current.issue;
        if (current.issue.status === 'ambiguous' && value.issue.status === 'intent') value.issue.status = 'ambiguous';
      }
      await ops.upsertOne(tables.investigations, ['id'], { id: incidentId, connection: connection.id, data: value });
      return result;
    });
  }
  private async candidates<T>(ops: FactoryStorageOps, table: string, connection: string): Promise<Row<T>[]> {
    const index = (await ops.findOne<Row<QueueIndex>>(tables.queueIndex, { id: connection }))?.data;
    if (!queueReadersIndexed(index)) return ops.findMany<Row<T>>(table, { connection }, { orderBy: [['id', 'asc']] });
    const rows = await ops.findMany<Row<T> & { readyAt: number }>(
      table,
      { connection, runnable: true },
      {
        orderBy: [
          ['readyAt', 'asc'],
          ['id', 'asc'],
        ],
        limit: claimPageSize,
      },
    );
    return rows.filter(row => row.readyAt <= Date.now());
  }
  /** Stop old writers before starting this final sweep. New writers may keep
   * running: each page shares the connection guard and every write projects JSON. */
  async queueMigration(
    connection: string,
    action: 'status' | 'backfill' | 'reconcile' | 'activate' | 'rollback',
    limit = 100,
    writersMaintained = false,
  ) {
    if (!Number.isInteger(limit) || limit < 1 || limit > 250) throw new Error('Invalid migration page size');
    return this.transaction(connection, async ops => {
      const state = (await ops.findOne<Row<QueueIndex>>(tables.queueIndex, { id: connection }))!.data;
      if (action === 'status') return state;
      if (action === 'reconcile' && !writersMaintained)
        throw new QueueMigrationConflict('Confirm all active writers maintain the index');
      if (action === 'rollback' || action === 'reconcile') {
        Object.assign(state, {
          mode: action === 'rollback' ? 'compatibility' : 'reconciling',
          version: issueActionIndexVersion,
          legacyReadersIndexed: action === 'reconcile' && queueReadersIndexed(state),
          table: 0,
          cursor: undefined,
          complete: false,
          checked: 0,
          repaired: 0,
        });
      } else if (action === 'activate') {
        if (!issueActionCheckpointComplete(state) || state.mode === 'compatibility')
          throw new QueueMigrationConflict(
            'Final reconciliation required after retiring old writers before activation',
          );
        if (state.mode === 'indexed') return state;
        state.mode = 'indexed';
        delete state.legacyReadersIndexed;
      } else {
        if (state.version !== issueActionIndexVersion || (state.complete && !issueActionCheckpointComplete(state))) {
          // Earlier checkpoints covered task, handoff and binding projections.
          // Their indexed readers can keep running while new coverage is verified.
          state.legacyReadersIndexed = queueReadersIndexed(state);
          state.mode = 'compatibility';
          state.version = issueActionIndexVersion;
          if (state.table >= legacyIndexTableCount) {
            state.table = legacyIndexTableCount;
            state.cursor = undefined;
          }
          state.complete = false;
        }
        if (state.complete || state.mode === 'indexed') return state;
        const table = indexTables[state.table];
        const rows = await ops.findMany<Row<unknown>>(
          table,
          { connection },
          {
            orderBy: [['id', 'asc']],
            limit,
            ...(state.cursor ? { cursor: { values: [state.cursor] } } : {}),
          },
        );
        for (const row of rows) {
          const fields = indexColumns(table, row.data);
          state.checked++;
          if (Object.entries(fields).some(([key, value]) => row[key] !== value)) {
            state.repaired++;
            await ops.updateMany(table, { id: row.id }, fields);
          }
        }
        state.cursor = rows.at(-1)?.id;
        if (rows.length < limit) {
          state.table++;
          state.cursor = undefined;
          state.complete = state.table === indexTables.length;
        }
      }
      await ops.updateMany(tables.queueIndex, { id: connection }, { data: state });
      return state;
    });
  }
  async summary(connection: string) {
    const ops = this.storage.ops;
    const guard = (await ops.findOne<Row<Guard>>(tables.guards, { id: connection }))?.data;
    return {
      format: 'summary-v2',
      paused: guard?.paused ?? false,
      queueIndex: (await ops.findOne<Row<QueueIndex>>(tables.queueIndex, { id: connection }))?.data,
      collections: Object.keys(tables),
      detail: `/observability/connections/${encodeURIComponent(connection)}/collections/{collection}`,
    };
  }
  async detail(connection: string, collection: string, limit = 50, cursor?: string) {
    if (!Object.hasOwn(tables, collection) || !Number.isInteger(limit) || limit < 1 || limit > 100)
      throw new Error('Invalid diagnostic page');
    if (cursor && (cursor.length > 2000 || !/^[A-Za-z0-9_-]+$/.test(cursor)))
      throw new Error('Invalid diagnostic cursor');
    let position: { connection: string; collection: string; id: string } | undefined;
    if (cursor) {
      try {
        const decoded = JSON.parse(Buffer.from(cursor, 'base64url').toString());
        if (!decoded || typeof decoded !== 'object' || Array.isArray(decoded) || typeof decoded.id !== 'string')
          throw new Error();
        position = decoded;
      } catch {
        throw new Error('Invalid diagnostic cursor');
      }
    }
    if (
      position &&
      (position.connection !== connection || position.collection !== collection || typeof position.id !== 'string')
    )
      throw new Error('Diagnostic cursor scope mismatch');
    const rows = await this.storage.ops.findMany<Row<unknown>>(
      tables[collection as keyof typeof tables],
      { connection },
      {
        orderBy: [['id', 'asc']],
        limit: limit + 1,
        ...(position ? { cursor: { values: [position.id] } } : {}),
      },
    );
    const page = rows.slice(0, limit).map(row => ({ id: row.id, data: row.data }));
    return {
      rows: page,
      nextCursor:
        rows.length > limit
          ? Buffer.from(JSON.stringify({ connection, collection, id: page.at(-1)!.id })).toString('base64url')
          : null,
    };
  }
  /** Deprecated in-process compatibility export. HTTP callers should page one
   * collection; explicitly opting into legacy HTTP format preserves old clients. */
  async snapshot(connection: string) {
    const result: Record<string, unknown[]> = {};
    for (const name of Object.keys(tables)) {
      result[name] = [];
      let cursor: string | undefined;
      do {
        const page = await this.detail(connection, name, 100, cursor);
        result[name].push(...page.rows);
        cursor = page.nextCursor ?? undefined;
      } while (cursor);
    }
    return result;
  }
  async pause(connection: Connection, paused: boolean) {
    await this.transaction(connection.id, async (ops, guard) => {
      if (guard.configuration !== configurationIdentity(connection))
        throw new Error('Connection configuration changed');
      if (guard.paused === paused) return;
      if (paused && connection.mode !== 'webhook') {
        const poll = await ops.findOne<Row<PollState>>(tables.polls, { id: connection.id });
        if (poll) {
          releasePollLease(poll.data);
          await ops.updateMany(tables.polls, { id: connection.id }, { data: poll.data });
        }
      }
      guard.paused = paused;
      await ops.updateMany(tables.guards, { id: connection.id }, { data: guard });
      for (const row of await ops.findMany<Row<Incident>>(tables.incidents, { connection: connection.id })) {
        const incident = row.data;
        if (paused) await this.suspendWork(ops, incident);
        else {
          await this.reevaluateIncident(ops, connection, guard, incident);
          await this.scheduleTriage(ops, connection, guard, incident, 'resume');
          delete incident.triageHeldByPause;
          const handoff = (await ops.findOne<Row<Handoff>>(tables.handoffs, { id: incident.id }))?.data;
          if (handoff?.status === 'pause_held' && handoff.version === incident.decision?.version)
            await ops.updateMany(tables.handoffs, { id: incident.id }, { data: { ...handoff, status: 'pending' } });
          await ops.updateMany(tables.incidents, { id: row.id }, { data: incident });
        }
      }
    });
  }
  private async suspendWork(ops: FactoryStorageOps, incident: Incident) {
    const id = identity(incident.id, String(incident.version));
    const task = (await ops.findOne<Row<Task>>(tables.tasks, { id }))?.data;
    if (task && (task.status === 'pending' || task.status === 'running')) {
      // A live attempt cancelled by the operator has no result to charge.
      if (task.status === 'running' && task.leaseUntil > Date.now()) task.attempts = Math.max(0, task.attempts - 1);
      await ops.updateMany(
        tables.tasks,
        { id },
        { data: { ...task, status: 'pause_held', token: undefined, leaseUntil: 0 } },
      );
    }
    const handoff = (await ops.findOne<Row<Handoff>>(tables.handoffs, { id: incident.id }))?.data;
    if (handoff && (handoff.status === 'pending' || handoff.status === 'running'))
      await ops.updateMany(
        tables.handoffs,
        { id: incident.id },
        { data: { ...handoff, status: 'pause_held', token: undefined, leaseUntil: 0 } },
      );
  }
  private async scheduleTriage(
    ops: FactoryStorageOps,
    connection: Connection,
    guard: Guard,
    incident: Incident,
    source: 'intake' | 'resume' | 'replay' = 'intake',
  ) {
    if (guard.paused || incident.eligibility !== 'eligible' || incident.decision?.version === incident.version) return;
    const id = identity(incident.id, String(incident.version));
    const existing = (await ops.findOne<Row<Task>>(tables.tasks, { id }))?.data;
    const now = Date.now();
    if (existing) {
      if (source === 'resume' && existing.status === 'pause_held')
        await ops.updateMany(tables.tasks, { id }, { data: { ...existing, status: 'pending' } });
      if (source === 'replay' && (existing.status === 'exhausted' || existing.status === 'obsolete')) {
        await ops.updateMany(
          tables.tasks,
          { id },
          { data: { ...existing, status: 'pending', attempts: 0, due: now, leaseUntil: 0, token: undefined } },
        );
      }
      return;
    }
    if (source === 'resume' && !incident.triageHeldByPause) return;
    if (now - guard.budgetStart >= connection.policy.budgetWindowMs) {
      guard.budgetStart = now;
      guard.used = 0;
    }
    if (guard.used >= connection.policy.budget) {
      incident.eligibility = 'budget_exhausted';
      return;
    }
    if (incident.lastScheduledAt && now - incident.lastScheduledAt < connection.policy.cooldownMs) {
      incident.eligibility = 'cooldown';
      return;
    }
    const task: Task = {
      id,
      incidentId: incident.id,
      version: incident.version,
      status: 'pending',
      attempts: 0,
      due: now,
      leaseUntil: 0,
    };
    await ops.insertOne(tables.tasks, { id, connection: connection.id, incident: incident.id, data: task });
    guard.used++;
    incident.lastScheduledAt = now;
    await ops.updateMany(tables.guards, { id: connection.id }, { data: guard });
  }
  async replay(connection: Connection) {
    await this.transaction(connection.id, async (ops, guard) => {
      if (guard.paused || guard.configuration !== configurationIdentity(connection))
        throw new Error('Connection is paused or configuration changed');
      const now = Date.now();
      if (now - guard.budgetStart >= connection.policy.budgetWindowMs) {
        guard.budgetStart = now;
        guard.used = 0;
      }
      for (const row of await ops.findMany<Row<Incident>>(tables.incidents, { connection: connection.id })) {
        const incident = row.data;
        await this.reevaluateIncident(ops, connection, guard, incident);
        await this.scheduleTriage(ops, connection, guard, incident, 'replay');
        await ops.updateMany(tables.incidents, { id: incident.id }, { data: incident });
      }
      await ops.updateMany(tables.guards, { id: connection.id }, { data: guard });
    });
  }
}
