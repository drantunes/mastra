import { randomUUID } from 'node:crypto';
import { tables } from '../../../core/contracts/intake-collection-contracts.ts';
import type { Handoff, Incident, Row, Task } from '../../../core/contracts/intake-storage-contracts.ts';
import type { Connection } from '../../../core/contracts/observability-config-contracts.ts';
import type { Decision } from '../../../core/contracts/signal-contracts.ts';
import { configurationIdentity } from '../../../helpers/observability-identity.ts';
import type { IntakeStorage } from '../storage.ts';
import { reevaluateIncident } from './incident-scheduling.ts';
import { candidates } from './queue-migration.ts';

export async function claim(
  store: IntakeStorage,
  connection: Connection,
  leaseMs: number,
  maxAttempts: number,
): Promise<{ task: Task; incident: Incident } | undefined> {
  return store.transaction(connection.id, async (ops, guard) => {
    if (guard.paused || !connection.enabled || guard.configuration !== configurationIdentity(connection)) return;
    const rows = await candidates<Task>(ops, tables.tasks, connection.id);
    for (const row of rows) {
      const task = row.data;
      if (!['pending', 'running'].includes(task.status) || task.due > Date.now() || task.leaseUntil > Date.now())
        continue;
      const incident = (await ops.findOne<Row<Incident>>(tables.incidents, { id: task.incidentId }))?.data;
      if (incident) {
        await reevaluateIncident(ops, connection, guard, incident);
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

export async function releaseTask(store: IntakeStorage, connection: Connection, task: Task): Promise<void> {
  await store.transaction(connection.id, async ops => {
    const current = (await ops.findOne<Row<Task>>(tables.tasks, { id: task.id }))?.data;
    if (!current || current.token !== task.token || current.status !== 'running') return;
    current.status = 'pending';
    current.token = undefined;
    current.leaseUntil = 0;
    current.attempts--;
    await ops.updateMany(tables.tasks, { id: task.id }, { data: current });
  });
}

export async function finish(
  store: IntakeStorage,
  connection: Connection,
  task: Task,
  brief?: Decision,
  retryMs = 5000,
  maxAttempts = 3,
): Promise<void> {
  await store.transaction(connection.id, async (ops, guard) => {
    if (guard.paused || guard.configuration !== configurationIdentity(connection)) return;
    const current = (await ops.findOne<Row<Task>>(tables.tasks, { id: task.id }))?.data;
    if (!current || current.token !== task.token || current.status !== 'running' || current.leaseUntil <= Date.now())
      return;
    const incident = (await ops.findOne<Row<Incident>>(tables.incidents, { id: task.incidentId }))?.data;
    if (incident) {
      await reevaluateIncident(ops, connection, guard, incident);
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
