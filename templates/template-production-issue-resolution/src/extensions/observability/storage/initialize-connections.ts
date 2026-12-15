import { UniqueViolationError } from '@mastra/core/storage';
import { intakeCollections, tables } from '../../../core/contracts/intake-collection-contracts.ts';
import type { Guard, Incident, Occurrence, Row } from '../../../core/contracts/intake-storage-contracts.ts';
import type { Connection } from '../../../core/contracts/observability-config-contracts.ts';
import type { QueueIndex } from '../../../core/contracts/queue-index-contracts.ts';
import { configurationIdentity } from '../../../helpers/observability-identity.ts';
import type { IntakeStorage } from '../storage.ts';
import { reevaluateIncident } from './incident-scheduling.ts';
import { initializePoll } from './polling-state.ts';
import { initialQueueIndex, previouslyAutoIndexed } from './queue-index.ts';

export async function initializeConnections(store: IntakeStorage, connections: Connection[]): Promise<void> {
  await store.storage.ensureCollections(intakeCollections);
  // Backfill the occurrence projection in bounded batches. Null rows remain
  // readable while an older replica is still writing them.
  let occurrenceCursor: string | undefined;
  for (;;) {
    const next = await store.storage.withTransaction(async ops => {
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
    if (!(await store.storage.ops.findOne(tables.guards, { id: connection.id }))) {
      try {
        await store.storage.ops.insertOne(tables.guards, {
          id: connection.id,
          connection: connection.id,
          data: {
            orgId: connection.orgId,
            installation: connection.installation,
            provider: connection.provider,
            configuration: configurationIdentity(connection),
            configurationRevision: connection.configurationRevision ?? 0,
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
    const guard = await store.storage.ops.findOne<Row<Guard>>(tables.guards, { id: connection.id });
    if (guard?.data.orgId !== connection.orgId)
      throw new Error('Connection organization cannot change while durable records exist. Use a new connection ID.');
    await store.transaction(connection.id, async (ops, guard) => {
      const configuration = configurationIdentity(connection);
      const revision = connection.configurationRevision ?? 0;
      const activeRevision = guard.configurationRevision ?? 0;
      if (revision < activeRevision || (revision === activeRevision && guard.configuration !== configuration))
        throw new Error(
          'Stale or conflicting connection configuration for ' +
            connection.id +
            '. Active revision ' +
            activeRevision +
            '. Use a higher configurationRevision or CONNECTION.CONFIGURATION_REVISION for a new configuration.',
        );
      guard.configurationRevision = revision;
      const checkpoint = await ops.findOne<Row<QueueIndex>>(tables.queueIndex, { id: connection.id });
      if (!checkpoint) {
        await ops.insertOne(tables.queueIndex, {
          id: connection.id,
          connection: connection.id,
          data: initialQueueIndex(),
        });
      } else if (previouslyAutoIndexed(checkpoint.data)) {
        await ops.updateMany(tables.queueIndex, { id: connection.id }, { data: initialQueueIndex() });
      }
      // The active configuration fences workers from an older replica. A
      // connection's provider/installation identity stays pinned across reloads.
      await initializePoll(ops, connection, createdGuard || guard.configuration !== configuration);
      guard.configuration = configuration;
      await ops.updateMany(tables.guards, { id: connection.id }, { data: guard });
      for (const row of await ops.findMany<Row<Incident>>(tables.incidents, { connection: connection.id })) {
        await reevaluateIncident(ops, connection, guard, row.data);
        await ops.updateMany(tables.incidents, { id: row.id }, { data: row.data });
      }
    });
  }
}
