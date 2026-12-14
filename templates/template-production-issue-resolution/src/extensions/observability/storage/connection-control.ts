import { tables } from '../../../core/contracts/intake-collection-contracts.ts';
import type { Handoff, Incident, Row } from '../../../core/contracts/intake-storage-contracts.ts';
import type { Connection } from '../../../core/contracts/observability-config-contracts.ts';
import type { PollState } from '../../../core/contracts/polling-contracts.ts';
import { configurationIdentity } from '../../../helpers/observability-identity.ts';
import type { IntakeStorage } from '../storage.ts';
import { reevaluateIncident, scheduleTriage, suspendWork } from './incident-scheduling.ts';
import { releasePollLease } from './polling-state.ts';

export async function pause(store: IntakeStorage, connection: Connection, paused: boolean) {
  await store.transaction(connection.id, async (ops, guard) => {
    if (guard.configuration !== configurationIdentity(connection)) throw new Error('Connection configuration changed');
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
      if (paused) await suspendWork(ops, incident);
      else {
        await reevaluateIncident(ops, connection, guard, incident);
        await scheduleTriage(ops, connection, guard, incident, 'resume');
        delete incident.triageHeldByPause;
        const handoff = (await ops.findOne<Row<Handoff>>(tables.handoffs, { id: incident.id }))?.data;
        if (handoff?.status === 'pause_held' && handoff.version === incident.decision?.version)
          await ops.updateMany(tables.handoffs, { id: incident.id }, { data: { ...handoff, status: 'pending' } });
        await ops.updateMany(tables.incidents, { id: row.id }, { data: incident });
      }
    }
  });
}

export async function replay(store: IntakeStorage, connection: Connection) {
  await store.transaction(connection.id, async (ops, guard) => {
    if (guard.paused || guard.configuration !== configurationIdentity(connection))
      throw new Error('Connection is paused or configuration changed');
    const now = Date.now();
    if (now - guard.budgetStart >= connection.policy.budgetWindowMs) {
      guard.budgetStart = now;
      guard.used = 0;
    }
    for (const row of await ops.findMany<Row<Incident>>(tables.incidents, { connection: connection.id })) {
      const incident = row.data;
      await reevaluateIncident(ops, connection, guard, incident);
      await scheduleTriage(ops, connection, guard, incident, 'replay');
      await ops.updateMany(tables.incidents, { id: incident.id }, { data: incident });
    }
    await ops.updateMany(tables.guards, { id: connection.id }, { data: guard });
  });
}
