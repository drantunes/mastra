import { randomUUID } from 'node:crypto';
import { tables } from '../../../core/contracts/intake-collection-contracts.ts';
import type {
  BuildIntent,
  CardBinding,
  Incident,
  LegacyBuildApproval,
  RecordedBuildIntent,
  Row,
} from '../../../core/contracts/intake-storage-contracts.ts';
import type { Investigation } from '../../../core/contracts/investigation-contracts.ts';
import type { Connection } from '../../../core/contracts/observability-config-contracts.ts';
import {
  applicationFor,
  configurationIdentity,
  identity,
  sameApplication,
} from '../../../helpers/observability-identity.ts';
import type { IntakeStorage } from '../storage.ts';

export async function recordBuildIntent(
  store: IntakeStorage,
  connection: Connection,
  incidentId: string,
  intent: BuildIntent & { expectedRevision: number },
) {
  return store.transaction(connection.id, async (ops, guard) => {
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

export async function* buildIntents(
  store: IntakeStorage,
  incidentId: string,
  version: number,
): AsyncGenerator<BuildIntent | RecordedBuildIntent> {
  let cursor: string | undefined;
  do {
    const rows = await store.storage.ops.findMany<Row<RecordedBuildIntent> & { incident: string }>(
      tables.buildIntents,
      { incident: incidentId, version },
      { orderBy: [['id', 'asc']], limit: 100, ...(cursor ? { cursor: { values: [cursor] } } : {}) },
    );
    for (const row of rows) {
      const { transitionPending: _transitionPending, transitionPendingAt: _transitionPendingAt, ...intent } = row.data;
      yield intent;
    }
    cursor = rows.length === 100 ? rows.at(-1)!.id : undefined;
  } while (cursor);
  const legacy = (await store.storage.ops.findOne<Row<LegacyBuildApproval>>(tables.approvals, { id: incidentId }))
    ?.data;
  // Older rows called the ingress identity `transitionId`.
  if (legacy?.version === version)
    yield { cardId: legacy.cardId, userId: legacy.userId, version, ingressId: legacy.transitionId };
}

export async function buildIntentByTransition(
  store: IntakeStorage,
  connection: Connection,
  incidentId: string,
  transitionId: string,
): Promise<RecordedBuildIntent | undefined> {
  const row = await store.storage.ops.findOne<Row<RecordedBuildIntent>>(tables.buildIntents, {
    connection: connection.id,
    incident: incidentId,
    transitionId,
  });
  return row && 'transitionId' in row.data && row.data.transitionId === transitionId ? row.data : undefined;
}

export async function* buildIntentsForConnection(
  store: IntakeStorage,
  connection: Connection,
): AsyncGenerator<{
  incidentId: string;
  intent: RecordedBuildIntent;
  pendingAt: number;
  attempts: number;
  nextAt: number;
}> {
  const now = Date.now();
  const rows = await store.storage.ops.findMany<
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

export async function deferBuildIntentRecovery(
  store: IntakeStorage,
  connection: Connection,
  incidentId: string,
  transitionId: string,
  retryBy = Infinity,
) {
  return store.transaction(connection.id, async ops => {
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

export async function setBuildIntentTransitionPending(
  store: IntakeStorage,
  connection: Connection,
  incidentId: string,
  transitionId: string,
  pending: boolean,
) {
  return store.transaction(connection.id, async ops => {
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

export async function settleBuildIntentIfCurrent(
  store: IntakeStorage,
  connection: Connection,
  incidentId: string,
  transitionId: string,
  version: number,
  cardId: string,
) {
  return store.transaction(connection.id, async (ops, guard) => {
    if (!connection.enabled || guard.paused || guard.configuration !== configurationIdentity(connection)) return false;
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
