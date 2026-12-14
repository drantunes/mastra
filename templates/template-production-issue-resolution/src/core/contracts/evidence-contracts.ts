import type { Incident } from './intake-storage-contracts.ts';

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

export type MetricPeriod = { value: number } | { limitation: string; status: ProviderEvidence['status'] };
