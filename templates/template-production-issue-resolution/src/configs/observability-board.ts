import type { MastraFactory, StoredBoardInput, StoredBoardScope } from '@mastra/factory';

export const observabilityBoard: StoredBoardInput = {
  key: 'observability',
  name: 'Production issues',
  phases: [
    { key: 'received', name: 'Received', kind: 'resting', nextPhases: ['investigating', 'closed'] },
    {
      key: 'investigating',
      name: 'Investigating',
      kind: 'working',
      runner: { context: 'triage', skill: 'factory-triage' },
      nextPhases: ['review', 'closed'],
    },
    { key: 'review', name: 'Human review', kind: 'resting', nextPhases: ['investigating', 'closed'] },
    { key: 'closed', name: 'Closed', kind: 'terminal' },
  ],
};

export async function registerObservabilityBoard(factory: MastraFactory, scope?: StoredBoardScope): Promise<void> {
  if (scope) await factory.upsertBoard(observabilityBoard, { projects: [scope] });
}
