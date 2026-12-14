export type Worker = 'pretriage' | 'handoff' | 'approval-recovery' | 'polling';
export type Failure = {
  worker: Worker;
  connection: string;
  operation: 'claim' | 'persist';
  attempts: number;
  retryAt: number;
};
