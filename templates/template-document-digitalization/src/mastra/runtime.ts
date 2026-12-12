import { documentConfiguration } from '../config/pipelines.ts';
import { registerPipelines } from '../config/registry.ts';
import { openDatabase } from './storage/database.ts';
import { migrateRegistry } from './storage/migrations.ts';
import { SqlDocumentRegistry } from './storage/registry.ts';
import { createDocumentWorkflows } from './workflows/index.ts';

const pipelines = registerPipelines(documentConfiguration);
const database = openDatabase();
const registry = new SqlDocumentRegistry(database.registry);
const workflows = await initializeWorkflows();

async function initializeWorkflows() {
  try {
    return createDocumentWorkflows({ pipelines, registry, storage: database.storage });
  } catch (error) {
    await database.close().catch(() => {});
    throw error;
  }
}

try {
  await migrateRegistry(database.registry);
  await database.storage.init();
} catch {
  await database.close().catch(() => {});
  throw new Error(
    `Could not initialize document storage with provider "${database.provider}". Check database access and migration history.`,
  );
}

export const documentRuntime = {
  pipelines,
  provider: database.provider,
  storage: database.storage,
  registry,
  workflows,
  close: database.close,
};
