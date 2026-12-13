import { Mastra } from '@mastra/core';
import { createNodeServer } from '@mastra/deployer/server';
import { MastraFactory } from '@mastra/factory';
import { factoryConfiguration, serverAddress } from '../../src/configs/factory.ts';
import { configuredGithub } from '../../src/configs/source-control.ts';
import { createFactoryStorage, selectStorageConfiguration } from '../../src/core/storage.ts';

// Existing deployments can supply the two public Factory options in code.
const storage = createFactoryStorage(selectStorageConfiguration());
const github = configuredGithub(process.env);
if (!github) throw new Error('The explicit hosted fixture requires a dedicated GitHub App');
const factory = new MastraFactory({
  ...factoryConfiguration(storage, process.env),
  integrations: [github],
  publicUrl: process.env.EXPLICIT_FACTORY_ORIGIN,
  stateSecret: 'explicit-hosted-state-secret',
});
const prepared = await factory.prepare();
const mastra = new Mastra({
  ...prepared,
  server: { ...prepared.server, ...serverAddress(process.env) },
});
await factory.finalize();
await createNodeServer(mastra);
