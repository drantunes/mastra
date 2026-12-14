import type { FactoryStorageOps } from '@mastra/core/storage';
import { tables } from '../../../core/contracts/intake-collection-contracts.ts';
import type { Guard, Handoff, Incident, Row, Task } from '../../../core/contracts/intake-storage-contracts.ts';
import type { Connection } from '../../../core/contracts/observability-config-contracts.ts';
import {
  applicationFor,
  configurationIdentity,
  destinationIdentity,
  identity,
  matchesDestination,
} from '../../../helpers/observability-identity.ts';
import { eligibility } from './incident-evidence.ts';

export async function reevaluateIncident(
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

export async function suspendWork(ops: FactoryStorageOps, incident: Incident) {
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

export async function scheduleTriage(
  ops: FactoryStorageOps,
  connection: Connection,
  guard: Guard,
  incident: Incident,
  source: 'intake' | 'resume' | 'replay' = 'intake',
) {
  if (guard.paused) return;
  if (incident.decision?.version === incident.version) {
    delete incident.triageHeldByPause;
    return;
  }
  if (incident.eligibility !== 'eligible') return;
  const id = identity(incident.id, String(incident.version));
  const existing = (await ops.findOne<Row<Task>>(tables.tasks, { id }))?.data;
  const now = Date.now();
  if (existing) {
    if (['pending', 'running', 'pause_held'].includes(existing.status) || source === 'replay')
      delete incident.triageHeldByPause;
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
  delete incident.triageHeldByPause;
  guard.used++;
  incident.lastScheduledAt = now;
  await ops.updateMany(tables.guards, { id: connection.id }, { data: guard });
}
