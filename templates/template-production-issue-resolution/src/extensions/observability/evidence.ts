import type { Connection } from '../../core/observability.ts';
import { redact, type ProviderAdapter } from './contracts.ts';
import type { Incident } from './storage.ts';

export const evidenceKinds = [
  'summary',
  'issue',
  'events',
  'stack',
  'release',
  'deploys',
  'trace',
  'logs',
  'metrics',
] as const;
export type EvidenceKind = (typeof evidenceKinds)[number];
export type Evidence = {
  status: 'available' | 'unsupported' | 'unavailable' | 'denied' | 'expired' | 'empty';
  citation: string;
  findings: string[];
  uncertainty: string;
};
export type IncidentEvidenceRequest = {
  kind: Exclude<EvidenceKind, 'summary'>;
  incident: Pick<Incident, 'signal' | 'lastSeen'>;
  settings?: { origin: string; organization: string; token?: string };
  signal: AbortSignal;
};
export type ProviderEvidence = Omit<Evidence, 'citation'>;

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
