import type { Connection } from './observability-config-contracts.ts';

export type PollState = {
  nextDue: number;
  retryAt: number;
  attempts: number;
  leaseUntil: number;
  owner?: string;
  token?: string;
  cursor?: string;
  windowStart?: string;
  windowEnd?: string;
  watermark?: string;
  catchUpThrough?: string;
  lastRetentionGap?: { start: string; end: string; reason: 'provider_retention' };
  pages: number;
  backlog: boolean;
  health: 'configured' | 'healthy' | 'throttled' | 'denied' | 'unavailable' | 'invalid' | 'expired';
  claimRevision?: number;
  quota?: string;
  quotaRetryAt?: number;
  paused?: boolean;
};
export type PollClaim = { connection: Connection; state: PollState; quota: string };
export type PollCompatibility = { scope: string; cursorKey: string; retryKey: string; interval: number };
export type PollProgress = PollState & Partial<PollCompatibility>;
export type Quota = { retryAt: number; revision: number };
