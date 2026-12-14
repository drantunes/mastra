import { observabilityConfiguration } from '../../src/configs/observability.ts';
import { loadProjectEnvironment } from '../../src/core/environment.ts';
import { loadObservabilityConfiguration } from '../../src/core/observability.ts';

loadProjectEnvironment();
const { connections } = await loadObservabilityConfiguration(process.env, observabilityConfiguration(process.env));
process.stdout.write(
  JSON.stringify(
    connections.map(({ projects, enabled, policy }) => ({
      projects,
      enabled,
      environments: policy.environments,
      budget: policy.budget,
      allowSelfObservation: policy.allowSelfObservation,
    })),
  ),
);
