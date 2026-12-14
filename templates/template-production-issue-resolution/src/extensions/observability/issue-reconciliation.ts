import type { FactoryStorageOps } from '@mastra/core/storage';
import { tables } from '../../core/contracts/intake-collection-contracts.ts';
import type { Incident, Row } from '../../core/contracts/intake-storage-contracts.ts';
import type { FinalDisposition, IssueAction } from '../../core/contracts/reconciliation-contracts.ts';
import type { IntakeStorage } from './storage.ts';
import { issueActionsIndexed } from './storage/queue-index.ts';

export async function disposition(store: IntakeStorage, id: string) {
  return (await store.storage.ops.findOne<Row<FinalDisposition>>(tables.dispositions, { id }))?.data;
}

export function actionCurrent(incident: Incident | undefined, action: IssueAction) {
  return Boolean(
    incident &&
    !incident.reconcile &&
    incident.version === action.version &&
    incident.signal.references.some(ref => ref.kind === 'issue' && ref.id === action.issueId),
  );
}

export async function incidentIssueActions(ops: FactoryStorageOps, connection: string, incidentId: string) {
  const indexed = await issueActionsIndexed(ops, connection);
  const rows = await ops.findMany<Row<IssueAction>>(tables.issueActions, {
    connection,
    ...(indexed ? { incident: incidentId } : {}),
  });
  return rows.filter(row => row.data.incidentId === incidentId);
}

export function exactIssueCount(action: IssueAction, provider: string) {
  return (
    action.writeBaselineIssueCount ??
    action.baseline.issueCount ??
    (provider === 'sentry' ? undefined : action.baseline.count)
  );
}

export async function observeIssueActions(
  ops: FactoryStorageOps,
  connection: string,
  incidentId: string,
  provider: string,
  signal: Incident['signal'],
  statusOnly: boolean,
  newOccurrence: boolean,
  incident: Incident | undefined,
) {
  const rows = await incidentIssueActions(ops, connection, incidentId);
  let confirmation = false;
  let recurrence = false;
  for (const row of rows) {
    const action = row.data;
    if (['retired', 'blocked'].includes(action.status)) continue;
    const baseline = action.baseline;
    const baselineCount = exactIssueCount(action, provider);
    const issueCount = signal.issueCount ?? (provider === 'sentry' ? undefined : signal.count);
    const expectedCount = baselineCount ?? baseline.eventCountLowerBound ?? baseline.count;
    const order = Date.parse(signal.observedAt) - Date.parse(baseline.observedAt);
    const later = order > 0 || (baselineCount !== undefined && issueCount !== undefined && issueCount > baselineCount);
    const requestedStatus =
      signal.status === action.requested && statusOnly && action.attempts > 0 && actionCurrent(incident, action);
    // Poll and webhook snapshots can name the same observation using different scoped counts.
    const sameSnapshot =
      action.status === 'pending' &&
      !action.writeStartedAt &&
      statusOnly &&
      signal.countMode === 'snapshot' &&
      (baseline.countMode === 'snapshot' || baseline.eventCountLowerBound !== undefined) &&
      (issueCount === undefined ||
        (baselineCount === undefined && !baseline.eventCountLowerBound) ||
        issueCount === expectedCount);
    if (
      (signal.status === 'open' &&
        (later || (order === 0 && !sameSnapshot && signal.occurrenceId !== baseline.occurrenceId && newOccurrence))) ||
      (requestedStatus && action.status === 'pending' && action.writeBaselineIssueCount !== undefined && later)
    ) {
      action.status = 'retired';
      recurrence = true;
      action.reason = 'Later recurrence or ambiguous reopening; fresh decision required';
    } else if (
      requestedStatus &&
      issueCount !== undefined &&
      (action.writeBaselineIssueCount === undefined && baseline.eventCountLowerBound === undefined
        ? issueCount <= expectedCount
        : issueCount === expectedCount && issueCount >= (baseline.eventCountLowerBound ?? 0)) &&
      order >= 0
    ) {
      // Status webhooks do not prove archive conditions. Keep pending archival
      // eligible for policy-aware provider readback without changing its version.
      confirmation = true;
      if (action.status === 'confirmed') continue;
      if (action.requested === 'ignored')
        action.reason = 'Provider webhook received; archive policy verification pending';
      else {
        action.status = 'confirmed';
        action.reason = 'Provider webhook acknowledged existing action';
      }
    } else continue;
    action.history.push({ at: new Date().toISOString(), outcome: action.reason });
    await ops.updateMany(tables.issueActions, { id: row.id }, { data: action });
  }
  return { confirmation, recurrence };
}

/** Durable per-issue reconciliation, serialized with intake and newer decisions. */
