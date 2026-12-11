import { documentConfiguration } from '../../config/pipelines.ts';
import { registerPipelines } from '../../config/registry.ts';
import { openDatabase } from './storage/database.ts';
import { migrateRegistry } from './storage/migrations.ts';
import { SqlDocumentRegistry, type DocumentRegistry } from './storage/registry.ts';

const pipelines = registerPipelines(documentConfiguration);
const database = openDatabase();

try {
  await migrateRegistry(database.registry);
  await database.storage.init();
} catch {
  await database.close().catch(() => {});
  throw new Error(
    `Could not initialize document storage with provider "${database.provider}". Check database access and migration history.`,
  );
}

const registry: DocumentRegistry = new SqlDocumentRegistry(database.registry);

export const documentRuntime = {
  pipelines,
  provider: database.provider,
  storage: database.storage,
  registry,
  close: database.close,
};
