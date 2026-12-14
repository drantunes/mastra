import type { Agent } from '@mastra/core/agent';
import type { ObservabilityConfiguration } from '../../../core/contracts/observability-config-contracts.ts';
import { decisionSchema } from '../../../core/contracts/signal-contracts.ts';
import { redact } from '../../../helpers/redact-sensitive-text.ts';
import { safeSignal } from '../../../helpers/safe-signal.ts';
import type { IntakeStorage } from '../storage.ts';
import { ScheduledWorker } from './scheduled-worker.ts';

/** Classify eligible incidents and release unfinished claims when the worker stops. */
export class PretriageWorker extends ScheduledWorker {
  readonly name = 'observability-pretriage';

  constructor(
    private readonly store: IntakeStorage,
    private readonly config: ObservabilityConfiguration,
    private readonly agent: Agent,
  ) {
    super(config.pretriage.intervalMs);
  }

  protected async tick(stopped: AbortSignal) {
    const settings = this.config.pretriage;
    for (const connection of this.config.connections) {
      if (stopped.aborted) return;
      await this.store.workerHealth.process(
        'pretriage',
        connection.id,
        () => this.store.claim(connection, settings.leaseMs, settings.maxAttempts),
        async claimed => {
          const { task, incident } = claimed;
          if (stopped.aborted) return this.store.releaseTask(connection, task);
          const controller = new AbortController();
          const signal = AbortSignal.any([controller.signal, stopped]);
          const timeout = setTimeout(() => controller.abort(), settings.timeoutMs);
          let onAbort: () => void = () => {};
          const aborted = new Promise<never>((_, reject) => {
            onAbort = () => reject(signal.reason);
            signal.addEventListener('abort', onAbort, { once: true });
          });
          let decision;
          try {
            const result = await Promise.race([
              this.agent.generate(
                JSON.stringify({
                  facts: safeSignal(incident.signal),
                  application: incident.application,
                  occurrenceHistory: {
                    count: incident.count,
                    firstSeen: incident.firstSeen,
                    lastSeen: incident.lastSeen,
                  },
                }),
                {
                  structuredOutput: { schema: decisionSchema },
                  maxSteps: 1,
                  modelSettings: { maxRetries: 0 },
                  abortSignal: signal,
                },
              ),
              aborted,
            ]);
            const parsed = decisionSchema.parse(result.object);
            decision = decisionSchema.parse({
              ...parsed,
              symptom: redact(parsed.symptom),
              impact: redact(parsed.impact),
              reason: redact(parsed.reason),
              supportingFacts: parsed.supportingFacts.map(redact),
            });
          } catch {
            // The task's durable retry policy handles invalid or unavailable model results.
          } finally {
            signal.removeEventListener('abort', onAbort);
            if (signal.aborted) decision = undefined;
            clearTimeout(timeout);
          }
          if (stopped.aborted) await this.store.releaseTask(connection, task);
          else await this.store.finish(connection, task, decision, settings.retryMs, settings.maxAttempts);
        },
      );
    }
  }
}
