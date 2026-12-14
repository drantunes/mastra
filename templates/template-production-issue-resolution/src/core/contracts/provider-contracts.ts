import type { IncidentEvidenceRequest, ProviderEvidence } from './evidence-contracts.ts';
import type { Signal } from './signal-contracts.ts';

export type EvidenceResult = { status: 'unsupported' | 'unavailable' | 'denied' | 'expired' | 'empty'; reason: string };
export type PollRequest = {
  deadline?: number;
  origin: string;
  organization: string;
  token: string;
  projects: string[];
  environments: string[];
  start: string;
  end: string;
  captureIssueCounts?: boolean;
  cursor?: string;
  limit: number;
  signal: AbortSignal;
};
export type PollPage = { signals: Signal[]; nextCursor?: string; retainedFrom?: string; quotaRetryAt?: number };
export class ProviderReadError extends Error {
  readonly status: 'denied' | 'unavailable' | 'throttled' | 'invalid' | 'expired';
  readonly retryAt?: number;
  constructor(status: ProviderReadError['status'], retryAt?: number) {
    super(`Provider read ${status}`);
    this.status = status;
    this.retryAt = retryAt;
  }
}

export type IssueRequest = {
  origin: string;
  organization: string;
  project: string;
  issueId: string;
  token: string;
  signal: AbortSignal;
};
export type IssueState = {
  status: 'open' | 'resolved' | 'ignored';
  lastSeen: string;
  count: number;
  substatus?: string;
  ignoreDuration?: number;
};
export type IssueMutation = {
  status: 'resolved' | 'ignored';
  archivePolicy?: { kind: 'forever' } | { kind: 'duration'; minutes: number };
};
export interface ProviderAdapter {
  readonly id: string;
  readonly capabilities: {
    webhook: boolean;
    polling: boolean;
    evidence: boolean;
    resolve?: boolean;
    archive?: boolean;
  };
  readonly pollingOrigins?: readonly string[];
  readEvidence?(request: IncidentEvidenceRequest): Promise<ProviderEvidence>;
  readIssue?(request: IssueRequest): Promise<IssueState>;
  updateIssue?(request: IssueRequest, mutation: IssueMutation): Promise<void>;
  poll?(request: PollRequest): Promise<PollPage>;
  healthCheck(): Promise<{ status: 'configured' }>;
  verifyWebhook(bytes: Buffer, headers: Headers, secret: string, now: number): string;
  normalizeWebhook(payload: unknown, headers: Headers): { installation: string; signal: Signal };
  getEvidence(reference?: { kind: string; id: string }): Promise<EvidenceResult>;
}
