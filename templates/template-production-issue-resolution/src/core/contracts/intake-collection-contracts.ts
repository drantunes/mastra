import type { CollectionSchema } from '@mastra/core/storage';
import {
  bindingTable,
  handoffTable,
  issueActionTable,
  queueIndexTable,
  queueTables,
  taskTable,
} from './queue-index-contracts.ts';

export const tables = {
  guards: 'observability_connections',
  receipts: 'observability_receipts',
  occurrences: 'observability_occurrences',
  incidents: 'observability_incidents',
  tasks: taskTable,
  handoffs: handoffTable,
  polls: 'observability_polls',
  quotas: 'observability_quotas',
  investigations: 'observability_investigations',
  investigationHistory: 'observability_investigation_history',
  bindings: bindingTable,
  approvals: 'observability_build_approvals',
  buildIntents: 'observability_build_intents',
  dispositions: 'observability_dispositions',
  issueActions: issueActionTable,
  queueIndex: queueIndexTable,
};
export const pollProgressTable = 'observability_poll_progress';
export const intakeCollections: CollectionSchema[] = [...Object.values(tables), pollProgressTable].map(name => ({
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
