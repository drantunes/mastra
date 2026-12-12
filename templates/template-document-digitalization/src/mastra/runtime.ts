import { documentConfiguration } from '../config/pipelines.ts';
import { registerPipelines } from '../config/registry.ts';
import type { DocumentConfiguration } from '../core/contracts.ts';
import { openDatabase } from './storage/database.ts';
import { migrateRegistry } from './storage/migrations.ts';
import { SqlDocumentRegistry } from './storage/registry.ts';
import type { RegistryDatabase } from './storage/sql.ts';
import { createDocumentWorkflows } from './workflows/index.ts';

async function initializeRuntime(
  configuration: DocumentConfiguration | ((database: RegistryDatabase) => DocumentConfiguration),
) {
  const configuredPipelines = typeof configuration === 'function' ? configuration : registerPipelines(configuration);
  const database = openDatabase();
  try {
    const pipelines =
      typeof configuredPipelines === 'function'
        ? registerPipelines(configuredPipelines(database.registry))
        : configuredPipelines;
    const registry = new SqlDocumentRegistry(database.registry);
    const workflows = createDocumentWorkflows({ pipelines, registry, storage: database.storage });
    try {
      await migrateRegistry(database.registry);
      await database.storage.init();
    } catch {
      throw new Error(
        `Could not initialize document storage with provider "${database.provider}". Check database access and migration history.`,
      );
    }
    return {
      pipelines,
      provider: database.provider,
      storage: database.storage,
      registry,
      workflows,
      close: database.close,
    };
  } catch (error) {
    await database.close().catch(() => {});
    throw error;
  }
}

export const documentRuntime = await initializeRuntime(documentConfiguration);
