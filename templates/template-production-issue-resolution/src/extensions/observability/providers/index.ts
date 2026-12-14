import type { ProviderAdapter } from '../../../core/contracts/provider-contracts.ts';
import { genericProvider } from './generic.ts';
import { sentryProvider } from './sentry.ts';

export function providerRegistry(
  adapters: ProviderAdapter[] = [sentryProvider, genericProvider],
): Map<string, ProviderAdapter> {
  const registry = new Map<string, ProviderAdapter>();
  for (const adapter of adapters) {
    if (registry.has(adapter.id)) throw new Error('Duplicate provider adapter');
    registry.set(adapter.id, adapter);
  }
  return registry;
}
