import { MastraFactory, runFactoryMigrateCommand } from '@mastra/factory';
import { factoryConfiguration } from '../src/configs/factory.ts';
import { loadProjectEnvironment } from '../src/core/environment.ts';
import { createFactoryStorage } from '../src/core/storage.ts';

// Keep migrations separate from server startup, intake and background workers.
loadProjectEnvironment();
const storage = createFactoryStorage();
try {
  const factory = new MastraFactory(factoryConfiguration(storage, process.env));
  process.exitCode = await runFactoryMigrateCommand({ factory, argv: process.argv.slice(2) });
} finally {
  await storage.close();
}
