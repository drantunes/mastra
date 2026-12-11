import * as Sentry from '@sentry/nextjs';
import { performance } from 'node:perf_hooks';

export function initializeTelemetry() {
  if (Sentry.getClient()) return;
  Sentry.init({
    dsn: process.env.SENTRY_DSN || undefined,
    enabled: Boolean(process.env.SENTRY_DSN),
    environment: process.env.SENTRY_ENVIRONMENT || 'development',
    release: process.env.SENTRY_RELEASE || 'shopping-list@local',
    tracesSampleRate: 1,
    // Explicit instrumentation records only bounded demo facts, never grocery names,
    // request headers, operator tokens or database connection details.
    defaultIntegrations: false,
    beforeSend(event) {
      delete event.request;
      delete event.user;
      delete event.breadcrumbs;
      return event;
    },
  });
}

/** @type {import('./scenarios.mjs').Telemetry} */
export const telemetry = {
  async observe(context, operation) {
    initializeTelemetry();
    return Sentry.withScope(async scope => {
      scope.setTags({
        scenario: context.scenario,
        service: process.env.SENTRY_SERVICE || 'shopping-list',
        request_id: context.requestId,
      });
      scope.setContext('demo', { workload: context.workload, requestId: context.requestId });
      scope.setTransactionName(`demo.${context.scenario}`);
      return Sentry.startSpan(
        {
          name: `demo.${context.scenario}`,
          op: 'demo.scenario',
          forceTransaction: true,
          attributes: {
            'demo.workload': context.workload,
            'demo.request_id': context.requestId,
            'demo.service': process.env.SENTRY_SERVICE || 'shopping-list',
            'demo.scenario': context.scenario,
          },
        },
        async span => {
          const started = performance.now();
          let eventId;
          let status = 'ok';
          let result;
          try {
            result = await operation();
          } catch (error) {
            status = context.scenario === 'external-dependency' ? 'dependency-unavailable' : 'application-error';
            eventId = Sentry.captureException(error, { fingerprint: ['monitored-shopping-list', context.scenario] });
            span.setStatus({ code: 2, message: status });
          }
          const durationMs = performance.now() - started;
          span.setAttribute('demo.duration_ms', durationMs);
          if (context.scenario === 'latency' && status === 'ok') {
            eventId = Sentry.captureMessage('Shopping summary latency observation', {
              level: 'warning',
              fingerprint: ['monitored-shopping-list', context.scenario],
              contexts: {
                measurement: {
                  durationMs,
                  workload: context.workload,
                  metric: 'demo.duration_ms',
                  unit: 'millisecond',
                },
              },
            });
          }
          const { traceId, spanId } = span.spanContext();
          return { eventId, traceId, spanId, status, durationMs, result };
        },
      );
    }).finally(async () => {
      await Sentry.flush(1500);
    });
  },
};
