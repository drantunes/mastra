import type { Evidence, EvidenceKind } from '../../core/contracts/evidence-contracts.ts';
import type { Incident } from '../../core/contracts/intake-storage-contracts.ts';
import type { Connection } from '../../core/contracts/observability-config-contracts.ts';
import type { ProviderAdapter } from '../../core/contracts/provider-contracts.ts';
import { redact } from '../../helpers/redact-sensitive-text.ts';

export async function collectEvidence(
  adapter: ProviderAdapter,
  connection: Connection,
  incident: Incident,
  kind: EvidenceKind,
  env: NodeJS.ProcessEnv,
): Promise<Evidence> {
  const citation = `observability:${incident.id}:v${incident.version}:${kind}`;
  if (kind === 'summary')
    return {
      citation,
      status: 'available',
      uncertainty: 'Normalized provider facts are observations, not a verified cause.',
      findings: [
        redact(incident.signal.summary),
        `occurrences: ${incident.count}`,
        `environment: ${incident.signal.environment}`,
        `release: ${incident.signal.release || 'unknown'}`,
      ],
    };
  if (!adapter.capabilities.evidence || !adapter.readEvidence)
    return {
      citation,
      status: 'unsupported',
      uncertainty: 'This provider retains normalized facts only.',
      findings: [],
    };
  const polling = connection.polling;
  try {
    const result = await adapter.readEvidence({
      kind,
      incident: { signal: incident.signal, lastSeen: incident.lastSeen },
      settings: polling && { origin: polling.origin, organization: polling.organization, token: env[polling.tokenEnv] },
      signal: AbortSignal.timeout(15000),
    });
    return {
      citation,
      status: result.status,
      uncertainty: redact(result.uncertainty),
      findings: result.findings.slice(0, 40).map(redact),
    };
  } catch {
    return { citation, status: 'unavailable', uncertainty: 'Bounded provider read failed.', findings: [] };
  }
}
