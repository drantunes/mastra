import { BoardWriteError } from '@mastra/factory';
import { toBoardSource } from '@mastra/factory/boards/project-boards';
import type { IntegrationContext } from '@mastra/factory';
import type { MastraFactory, StoredBoardInput, StoredBoardScope } from '@mastra/factory';
import { isFactoryProjectId } from '../core/observability.ts';
import type { ObservabilityConfiguration } from '../core/observability.ts';
import { investigationInstructions } from '../extensions/observability/skill.ts';

export const observabilityBoard: StoredBoardInput = {
  key: 'observability',
  name: 'Production issues',
  description: 'Template-managed production incident investigation, remediation and approval recovery.',
  phases: [
    { key: 'received', name: 'Received', kind: 'resting', nextPhases: ['investigating'] },
    {
      key: 'investigating',
      name: 'Investigating',
      kind: 'working',
      autoStart: true,
      runner: { context: 'triage', skill: 'factory-triage', instructions: investigationInstructions },
      nextPhases: ['awaiting-approval', 'closed', 'archived'],
      outcomes: [
        { key: 'await_approval', label: 'Confirmed defect needs human authorization', to: 'awaiting-approval' },
        { key: 'closed', label: 'Investigation reported', to: 'closed' },
      ],
    },
    {
      key: 'awaiting-approval',
      name: 'Authorize implementation',
      kind: 'resting',
      nextPhases: ['building', 'investigating', 'closed'],
    },
    {
      key: 'approval-superseded',
      name: 'Approval superseded',
      kind: 'resting',
      nextPhases: ['investigating'],
    },
    {
      key: 'building',
      name: 'Building',
      kind: 'working',
      autoStart: true,
      runner: {
        context: 'work',
        skill: 'factory-build',
        instructions:
          'A person authorized the confirmed remediation. Load observability-investigation. Read the stored investigation via observability_evidence. Use observability_checkout to read/write/diff/commit scoped files; general shell and file tools are unavailable. Implement and commit the regression fix; run observability_verify on the final clean commit. Push the verified commit using native source_control_push_branch. Report review after verification. The independent reviewer opens the change request after approval. Do not merge.',
      },
      nextPhases: ['review', 'investigating', 'approval-superseded'],
      outcomes: [{ key: 'review', label: 'Verified change needs human review', to: 'review' }],
    },
    {
      key: 'review',
      name: 'Review verified change',
      kind: 'working',
      autoStart: true,
      runner: {
        context: 'review',
        skill: 'factory-review',
        instructions:
          'Load observability-investigation. Use observability_checkout changes, diff and read on the verified head. Run observability_verify to repeat the configured checks and evaluate the behavioral guarantees against the incident evidence. Record the native factory_record_review_verdict on exactly the tested SHA. On approval use native source_control_create_change_request from that approved head and report human_review. A request for changes returns the authorized work to Building. Reuse the existing open change request for an updated commit. Never merge.',
      },
      tools: ['factory_record_review_verdict'],
      nextPhases: ['human-review', 'building', 'investigating'],
      outcomes: [{ key: 'human_review', label: 'Verified change request needs a person', to: 'human-review' }],
    },
    { key: 'human-review', name: 'Human review', kind: 'resting', nextPhases: ['building', 'closed', 'resolved'] },
    { key: 'closed', name: 'Closed', kind: 'terminal', nextPhases: ['resolved', 'investigating'] },
    { key: 'resolved', name: 'Confirmed resolution', kind: 'terminal', nextPhases: ['investigating'] },
    { key: 'archived', name: 'No remediation required', kind: 'terminal', nextPhases: ['investigating'] },
  ],
};
export async function registerObservabilityBoard(
  factory: MastraFactory,
  scope?: StoredBoardScope,
  config?: ObservabilityConfiguration,
  runtime?: IntegrationContext['runtime'],
  projects?: IntegrationContext['storage']['projects'],
): Promise<void> {
  const targets = new Map<string, { scope: StoredBoardScope; key: string }>();
  if (scope)
    targets.set(JSON.stringify([scope.orgId, scope.factoryProjectId, observabilityBoard.key]), {
      scope,
      key: observabilityBoard.key,
    });
  for (const connection of config?.connections || [])
    for (const application of connection.applications) {
      const scope = { orgId: application.orgId, factoryProjectId: application.factoryProjectId };
      targets.set(JSON.stringify([scope.orgId, scope.factoryProjectId, application.board]), {
        scope,
        key: application.board,
      });
    }
  for (const { scope, key } of targets.values()) {
    // A custom mapped board is operator-owned. Never replace its definition.
    if (key !== observabilityBoard.key || !isFactoryProjectId(scope.factoryProjectId)) continue;
    if (projects && !(await projects.get({ orgId: scope.orgId, id: scope.factoryProjectId }))) continue;
    if (runtime) {
      const board = (await toBoardSource(runtime.boards).load(scope)).get(key);
      if (board && board.description !== observabilityBoard.description) {
        const legacy =
          Object.keys(board.phases).join(',') === 'received,investigating,review,closed' &&
          board.name === observabilityBoard.name;
        if (!legacy) continue;
      }
    }
    try {
      await factory.upsertBoard(observabilityBoard, { projects: [scope] });
    } catch (error) {
      if (!(error instanceof BoardWriteError) || error.code !== 'project_not_found') throw error;
    }
  }
}
