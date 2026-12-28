import { Mastra } from '@mastra/core';
import { MastraFactory } from '@mastra/factory';
import {
  factoryConfiguration,
  hostedGithubAppConfiguration,
  isHostedExecution,
  projectScope,
  serverAddress,
} from '../configs/factory.ts';
import { registerObservabilityBoard } from '../configs/observability-board.ts';
import { observabilityConfiguration } from '../configs/observability.ts';
import { configuredGithub } from '../configs/source-control.ts';
import { loadProjectEnvironment, prepareFactory } from '../core/environment.ts';
import { loadObservabilityConfiguration } from '../core/observability.ts';
import { createFactoryStorage, selectStorageConfiguration } from '../core/storage.ts';
import { ObservabilityIntegration, receiverPath } from '../extensions/observability/integration.ts';
import { observabilityInvestigation, observabilityReview } from '../extensions/observability/skill.ts';

// 1. Load configuration and prepare storage and provider integrations.

loadProjectEnvironment();
const hostedGithubApp = hostedGithubAppConfiguration(process.env);
const scope = projectScope(process.env);
// Validate configuration before opening a database. Errors never include connection values.
const address = serverAddress(process.env);
const selection = selectStorageConfiguration();
const monitoring = await loadObservabilityConfiguration(process.env, observabilityConfiguration(process.env));
const storage = createFactoryStorage(selection);
const github = configuredGithub(process.env);
const observability = new ObservabilityIntegration(monitoring, storage, process.env, undefined, github);
await observability.prepare();

// 2. Create Mastra Factory and register the observability board.

export const factory = new MastraFactory({
  ...factoryConfiguration(storage, process.env, hostedGithubApp),
  integrations: [...(github ? [github] : []), observability],
  skills: [observabilityInvestigation, observabilityReview],
  boardEngine: observability.boardEngine,
});
const prepared = await prepareFactory(factory, selection.provider === 'local' && !isHostedExecution(process.env));
await registerObservabilityBoard(
  factory,
  scope,
  monitoring,
  observability.governance.context?.runtime,
  observability.governance.context?.storage.projects,
);

// 3. Start the Mastra entry point for incident intake and triage.

export const mastra = new Mastra({
  ...prepared,
  storage: prepared.storage,
  workers: prepared.workers,
  workflows: prepared.workflows,
  pubsub: prepared.pubsub,
  server: {
    ...prepared.server,
    ...address,
    // Factory's routes resolve their own tenants. Require the same local boundary
    // first, including routes which Factory normally marks framework-public.
    apiRoutes: prepared.server?.apiRoutes
      ?.flat()
      .map(route =>
        isHostedExecution(process.env)
          ? observability.protectResolution(route)
          : { ...route, requiresAuth: !(route.path === receiverPath && route.method === 'POST') },
      ),
  },
});
await factory.finalize();
console.info(`[production-issues] Factory ready; storage=${selection.provider}; driver=${storage.constructor.name}`);
