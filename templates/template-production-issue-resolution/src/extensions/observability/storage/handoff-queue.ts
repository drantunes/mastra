import { randomUUID } from 'node:crypto';
import { tables } from '../../../core/contracts/intake-collection-contracts.ts';
import type { Guard, Handoff, Incident, Row } from '../../../core/contracts/intake-storage-contracts.ts';
import type { Connection } from '../../../core/contracts/observability-config-contracts.ts';
import { configurationIdentity } from '../../../helpers/observability-identity.ts';
import type { IntakeStorage } from '../storage.ts';
import { handoffReferences } from './incident-evidence.ts';
import { reevaluateIncident } from './incident-scheduling.ts';
import { candidates } from './queue-migration.ts';

export async function handoff(store: IntakeStorage, id: string): Promise<Handoff | undefined> {
  return (await store.storage.ops.findOne<Row<Handoff>>(tables.handoffs, { id }))?.data;
}

export async function claimHandoff(
  store: IntakeStorage,
  connection: Connection,
  leaseMs = 60000,
): Promise<Handoff | undefined> {
  return store.transaction(connection.id, async (ops, guard) => {
    if (!connection.enabled || guard.paused || guard.configuration !== configurationIdentity(connection)) return;
    for (const row of await candidates<Handoff>(ops, tables.handoffs, connection.id)) {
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
      await reevaluateIncident(ops, connection, guard, incident);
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
      handoff.references = handoffReferences(incident);
      handoff.token = randomUUID();
      handoff.leaseUntil = Date.now() + leaseMs;
      handoff.status = 'running';
      handoff.attempts = (handoff.attempts || 0) + 1;
      await ops.updateMany(tables.handoffs, { id: row.id }, { data: handoff });
      return handoff;
    }
  });
}

export async function currentHandoff(store: IntakeStorage, connection: Connection, claim: Handoff): Promise<boolean> {
  const handoff = await store.handoff(claim.incidentId);
  const incident = await store.incident(claim.incidentId);
  const guard = (await store.storage.ops.findOne<Row<Guard>>(tables.guards, { id: connection.id }))?.data;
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

export async function finishHandoff(
  store: IntakeStorage,
  connection: Connection,
  claim: Handoff,
  result?: { workItemId: string; investigationStarted: boolean },
): Promise<void> {
  await store.transaction(connection.id, async (ops, guard) => {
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
