import type { FactoryStorage } from '@mastra/core/storage';
import type { FactoryBoardEngine, IntegrationContext } from '@mastra/factory';
import { toBoardSource } from '@mastra/factory/boards/project-boards';
import type { AuditStorage } from '@mastra/factory/storage/domains/audit/base';
import type { Handoff } from '../../../core/contracts/intake-storage-contracts.ts';
import type { Connection } from '../../../core/contracts/observability-config-contracts.ts';
import { applicationFor, identity, sameApplication } from '../../../helpers/observability-identity.ts';
import { actionable } from '../approval-policy.ts';
import type { IntakeStorage } from '../storage.ts';

const approvalDispatchTimeoutMs = 5 * 60_000;

function blockedNote(recovery: { reason: string; approvalVersion: number; incidentVersion?: number }) {
  return (
    '\n\nObservability approval recovery status: BLOCKED\n' +
    recovery.reason +
    '\nApproval version ' +
    recovery.approvalVersion +
    '; current incident version ' +
    (recovery.incidentVersion ?? 'unavailable') +
    '.'
  );
}

/** Reconcile interrupted human approvals against Factory's durable transition receipts. */
export class ApprovalRecovery {
  constructor(
    private readonly store: IntakeStorage,
    private readonly runtime: IntegrationContext['runtime'],
    private readonly engine: () => FactoryBoardEngine | undefined,
    private readonly factoryStorage?: FactoryStorage,
  ) {}

  private async showPendingApprovalRecovery(
    application: Handoff['application'],
    incidentVersion: number | undefined,
    intent: { transitionId: string; version: number },
    attempts: number,
    nextAt: number,
    cardId: string,
    rejection?: string,
  ) {
    if (!this.runtime) return;
    const card = await this.runtime.workItems.getForProject(application.orgId, application.factoryProjectId, cardId);
    if (card?.stages.length !== 1 || card.stages[0] !== 'building') return;
    const audit = this.factoryStorage?.getDomain<AuditStorage>('audit');
    await audit?.recordOnce({
      idempotencyKey: identity('approval-recovery-pending', intent.transitionId, rejection ?? 'pending'),
      orgId: application.orgId,
      factoryProjectId: application.factoryProjectId,
      actorId: 'observability',
      actorType: 'system',
      action: 'factory.work_item.needs_attention',
      targets: [{ type: 'work_item', id: card.id }],
      metadata: {
        reason: 'observability_approval_recovery_pending',
        detail: rejection
          ? 'Factory rejected the supersession move (' +
            rejection +
            '). Check board rules and the current card. Recovery will retry.'
          : 'Factory has not returned a native approval result. Recovery checks will retry automatically.',
        intentId: intent.transitionId,
        approvalVersion: intent.version,
        incidentVersion,
        attempts,
        nextAttemptAt: new Date(nextAt).toISOString(),
      },
    });
  }

  async recover(connection: Connection) {
    const runtime = this.runtime;
    const engine = this.engine();
    if (!runtime || !engine) return;
    for await (const { incidentId, intent, pendingAt } of this.store.buildIntentsForConnection(connection)) {
      if (intent.transitionPending !== true) continue;
      const binding = await this.store.cardBinding(incidentId);
      if (!binding || binding.cardId !== intent.cardId) {
        const retry = await this.store.deferBuildIntentRecovery(connection, incidentId, intent.transitionId);
        if (retry && binding)
          await this.showPendingApprovalRecovery(
            binding.application,
            undefined,
            intent,
            retry.attempts,
            retry.nextAt,
            intent.cardId,
          );
        continue;
      }
      const deferRecovery = async (retryBy?: number, rejection?: string) => {
        const retry = await this.store.deferBuildIntentRecovery(connection, incidentId, intent.transitionId, retryBy);
        if (retry)
          await this.showPendingApprovalRecovery(
            binding.application,
            (await this.store.incident(incidentId))?.version,
            intent,
            retry.attempts,
            retry.nextAt,
            intent.cardId,
            rejection,
          );
      };
      const { orgId, factoryProjectId } = binding.application;
      const readReceipt = () =>
        runtime.workItems.getTransitionResultByIngress(orgId, factoryProjectId, intent.ingressId);
      let original = await readReceipt();
      const now = Date.now();
      const expiresAt = pendingAt ? pendingAt + approvalDispatchTimeoutMs : undefined;
      if (!original && expiresAt !== undefined && now >= expiresAt) {
        // Use the same native ingress as the approval. The rejected commit fences
        // late dispatches, while any acceptance that won the race is replayed.
        const expired = await runtime.workItems.commitTransition({
          orgId,
          factoryProjectId,
          workItemId: intent.cardId,
          expectedRevision: intent.expectedRevision,
          destinationStage: 'building',
          actorId: 'observability',
          ingress: { identity: intent.ingressId, transitionId: intent.transitionId },
          causalChain: [],
          evaluation: {
            outcome: 'rejected',
            code: 'approval_required',
            reason: 'Build approval expired before Factory confirmed the move. Submit a new approval.',
          },
        });
        if (expired.status !== 'missing') {
          // A stale revision can follow a concurrent acceptance. Read the receipt
          // again after observing that the original revision can no longer move.
          original = expired.result.code === 'stale' ? ((await readReceipt()) ?? expired.result) : expired.result;
        }
      }
      if (!original) {
        await deferRecovery(expiresAt !== undefined && expiresAt > now ? expiresAt : undefined);
        continue;
      }
      if (
        original.status !== 'accepted' ||
        original.itemId !== intent.cardId ||
        original.stage !== 'building' ||
        original.transitionId !== intent.transitionId ||
        original.revision !== intent.expectedRevision + 1
      ) {
        await this.store.setBuildIntentTransitionPending(connection, incidentId, intent.transitionId, false);
        continue;
      }
      const card = await runtime.workItems.getForProject(
        binding.application.orgId,
        binding.application.factoryProjectId,
        intent.cardId,
      );
      if (!card) {
        await deferRecovery();
        continue;
      }
      if (card.stages.length !== 1 || card.stages[0] !== 'building') {
        await this.store.setBuildIntentTransitionPending(connection, incidentId, intent.transitionId, false);
        continue;
      }
      if (!card.board) {
        await deferRecovery();
        continue;
      }
      const incident = await this.store.incident(incidentId);
      const currentReport = incident && (await this.store.investigation(incidentId));
      const currentRoute = incident && applicationFor(connection, incident.signal);
      const currentApproval = Boolean(
        connection.enabled &&
        (await this.store.connectionActive(connection)) &&
        incident?.version === intent.version &&
        currentRoute &&
        sameApplication(currentRoute, binding.application) &&
        incident.application &&
        sameApplication(incident.application, binding.application) &&
        currentReport?.version === incident.version &&
        currentReport.workItemId === card.id &&
        actionable(currentReport),
      );
      if (currentApproval) {
        await this.store.settleBuildIntentIfCurrent(
          connection,
          incidentId,
          intent.transitionId,
          intent.version,
          card.id,
        );
        continue;
      }
      const board = (await toBoardSource(runtime.boards).load(binding.application)).get(card.board);
      if (!board?.phases['approval-superseded']) {
        const recoveryReason = {
          status: 'blocked',
          reason:
            'This approval was superseded by newer incident evidence or changed routing. Restore a trusted route, return the card to investigation, and request fresh human approval.',
          approvalVersion: intent.version,
          incidentVersion: incident?.version,
          intentId: intent.transitionId,
        };
        const previous = card.metadata?.observabilityApprovalRecovery as typeof recoveryReason | undefined;
        const description = card.description || '';
        const previousNote = previous?.status === 'blocked' ? blockedNote(previous) : '';
        const noteStart = previousNote ? description.indexOf(previousNote) : -1;
        const nextNote = blockedNote(recoveryReason);
        const blockedDescription =
          noteStart === -1
            ? description + nextNote
            : description.slice(0, noteStart) + nextNote + description.slice(noteStart + previousNote.length);
        if (
          previous?.status !== recoveryReason.status ||
          previous?.intentId !== recoveryReason.intentId ||
          previous?.incidentVersion !== recoveryReason.incidentVersion ||
          description !== blockedDescription
        ) {
          const updated = await runtime.workItems.update({
            orgId: binding.application.orgId,
            id: card.id,
            userId: binding.application.userId,
            expectedRevision: card.revision,
            patch: {
              description: blockedDescription,
              metadata: { ...card.metadata, observabilityApprovalRecovery: recoveryReason },
            },
          });
          if (!updated) continue;
        }
        await this.store.setBuildIntentTransitionPending(connection, incidentId, intent.transitionId, false);
        continue;
      }
      const ingressId = identity('approval-recovery', intent.transitionId, String(card.revision));
      const prior = await runtime.workItems.getTransitionResultByIngress(
        binding.application.orgId,
        binding.application.factoryProjectId,
        ingressId,
      );
      if (prior?.status === 'accepted') {
        await this.store.setBuildIntentTransitionPending(connection, incidentId, intent.transitionId, false);
        continue;
      }
      let result;
      try {
        result = await engine.requestMove({
          orgId: binding.application.orgId,
          factoryProjectId: binding.application.factoryProjectId,
          workItemId: card.id,
          board: card.board,
          stage: 'approval-superseded',
          expectedRevision: card.revision,
          actor: { type: 'system', id: 'observability' },
          ingress: { type: 'rule', identity: ingressId },
          cause: 'Superseded approval is no longer current',
        });
      } catch {
        await deferRecovery();
        continue;
      }
      if (result.status === 'accepted')
        await this.store.setBuildIntentTransitionPending(connection, incidentId, intent.transitionId, false);
      else await deferRecovery(undefined, result.code || result.status);
    }
  }
}
