import { registerPipelines } from '../config/registry.ts';
import type { DocumentConfiguration } from '../core/contracts.ts';
import { openDatabase } from './storage/database.ts';
import { migrateRegistry } from './storage/migrations.ts';
import { SqlDocumentRegistry } from './storage/registry.ts';
import type { RegistryDatabase } from './storage/sql.ts';
import { createDocumentWorkflows } from './workflows/index.ts';

export async function initializeRuntime(
  configuration: DocumentConfiguration | ((database: RegistryDatabase) => DocumentConfiguration),
  {
    env = process.env,
    cron = env.DOCUMENT_SCAN_CRON?.trim() || '*/15 * * * *',
    now,
  }: { env?: NodeJS.ProcessEnv; cron?: string; now?: () => number } = {},
) {
  // Validate static profiles before opening a database. Sheets profiles require the registry connection.
  const configuredPipelines = typeof configuration === 'function' ? configuration : registerPipelines(configuration);
  const database = openDatabase(env);
  try {
    const pipelines =
      typeof configuredPipelines === 'function'
        ? registerPipelines(configuredPipelines(database.registry))
        : configuredPipelines;
    const registry = new SqlDocumentRegistry(database.registry);
    const workflows = createDocumentWorkflows({ pipelines, registry, storage: database.storage, cron, now });
    try {
      await migrateRegistry(database.registry);
      await database.storage.init();
    } catch {
      throw new Error(
        `Could not initialize document storage with provider "${database.provider}". Check database access and migration history.`,
      );
    }
    return { pipelines, database, registry, workflows };
  } catch (error) {
    await database.close().catch(() => {});
    throw error;
  }
}
