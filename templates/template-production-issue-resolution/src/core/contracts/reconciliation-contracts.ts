import type { Incident } from './intake-storage-contracts.ts';
import type { IssueState } from './provider-contracts.ts';

import type { DispositionInput } from './governance-contracts.ts';

export type DispositionMember = DispositionInput['members'][number];
export type FinalDisposition = {
  id: string;
  ingressId: string;
  orgId: string;
  factoryProjectId: string;
  cardId: string;
  revision: number;
  disposition: 'resolved' | 'no_remediation';
  rationale: string;
  actor: string;
  createdAt: string;
  members: DispositionMember[];
};
export type IssueAction = {
  id: string;
  decisionId: string;
  incidentId: string;
  version: number;
  cardId: string;
  issueId: string;
  project: string;
  requested: 'resolved' | 'ignored';
  baseline: Pick<Incident['signal'], 'observedAt' | 'count' | 'issueCount' | 'occurrenceId'> & {
    countMode?: Incident['signal']['countMode'];
    eventCountLowerBound?: number;
  };
  status: 'pending' | 'confirmed' | 'blocked' | 'retired';
  reason: string;
  observed?: IssueState;
  writeStartedAt?: string;
  writeBaselineIssueCount?: number;
  attempts: number;
  due: number;
  leaseUntil: number;
  token?: string;
  history: { at: string; outcome: string }[];
};
