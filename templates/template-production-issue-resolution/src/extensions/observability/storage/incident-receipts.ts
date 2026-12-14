import type { FactoryStorageOps } from '@mastra/core/storage';
import { tables } from '../../../core/contracts/intake-collection-contracts.ts';
import type {
  CardBinding,
  Guard,
  Handoff,
  Incident,
  ObservedTerminalEntry,
  Row,
} from '../../../core/contracts/intake-storage-contracts.ts';
import type { Connection } from '../../../core/contracts/observability-config-contracts.ts';
import type { Signal } from '../../../core/contracts/signal-contracts.ts';
import { configurationIdentity, identity } from '../../../helpers/observability-identity.ts';
import { safeSignal } from '../../../helpers/safe-signal.ts';
import { observeIssueActions } from '../issue-reconciliation.ts';
import type { IntakeStorage } from '../storage.ts';
import {
  eventEvidence,
  facts,
  isLaterSentryOccurrence,
  occurrenceReference,
  scopedIncidentId,
} from './incident-evidence.ts';
import { reevaluateIncident, scheduleTriage } from './incident-scheduling.ts';
import { updateOccurrenceCounts } from './occurrence-counts.ts';

export async function receive(
  store: IntakeStorage,
  connection: Connection,
  provider: string,
  delivery: string,
  signal: Signal,
): Promise<{ duplicate: boolean; incidentId: string }> {
  // Durable duplicate receipts can be acknowledged without waiting behind a
  // page transaction, preserving the webhook sender's short response budget.
  const receiptId = identity(connection.orgId, connection.installation, connection.id, provider, delivery);
  const receipt = await store.storage.ops.findOne<Row<{ incidentId: string }>>(tables.receipts, { id: receiptId });
  if (receipt) return { duplicate: true, incidentId: receipt.data.incidentId };
  const terminalEntry = await readTerminalEntry(store, connection, provider, signal);
  return store.transaction(connection.id, (ops, guard) =>
    receiveInTransaction(store, ops, guard, connection, provider, delivery, signal, terminalEntry),
  );
}

export async function readTerminalEntry(
  store: IntakeStorage,
  connection: Connection,
  provider: string,
  signal: Signal,
): Promise<ObservedTerminalEntry | undefined> {
  if (!store.terminalCardEntry || provider !== 'sentry' || signal.status !== 'open') return;
  const id = scopedIncidentId(connection, provider, safeSignal(signal));
  const previous = await store.incident(id);
  if (!previous || !isLaterSentryOccurrence(previous, signal, true)) return;
  const binding = await store.cardBinding(id);
  if (!binding?.cardId) return;
  // The native card read shares the connection pool. Read it before the
  // receipt transaction. Recheck its entry before invalidating an incident.
  const enteredAt = await store.terminalCardEntry(binding);
  if (enteredAt && Date.parse(signal.observedAt) > Date.parse(enteredAt))
    return { cardId: binding.cardId, enteredAt, incidentVersion: previous.version };
}

export async function receiveInTransaction(
  store: IntakeStorage,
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
  const previousFacts = comparable && facts(enrichedSnapshot ? { ...comparable, release: signal.release } : comparable);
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
      (await store.terminalCardEntry?.(binding, ops)) === terminalEntry.enteredAt;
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
  await updateOccurrenceCounts(ops, incident, previous, signal, newEvent);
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
  await reevaluateIncident(
    ops,
    connection,
    guard,
    incident,
    meaningful || ambiguous || actionObservation.recurrence || terminalRecurrence,
    actionObservation.confirmation,
  );
  await scheduleTriage(ops, connection, guard, incident);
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
