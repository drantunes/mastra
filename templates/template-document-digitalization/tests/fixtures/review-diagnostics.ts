import { randomBytes } from 'node:crypto';
import { noopLogger } from '@mastra/core/logger';
import {
  NoOpObservability,
  type AnySpan,
  type ChildSpanOptions,
  type ChildEventOptions,
  type ObservabilityInstance,
  type Span,
  type SpanType,
  type StartSpanOptions,
} from '@mastra/core/observability';

export function recordDiagnostics() {
  const logs: string[] = [];
  const spans: string[] = [];
  const recordLog = (message: string, ...fields: unknown[]) => {
    logs.push(serialize([message, ...fields]));
  };
  const logger = {
    ...noopLogger,
    debug: recordLog,
    info: recordLog,
    warn: recordLog,
    error: recordLog,
    trackException: (error: Error, metadata?: Record<string, unknown>) => logs.push(serialize([error, metadata])),
  };
  const instance: ObservabilityInstance = {
    getConfig: () => ({ name: 'review-tests', serviceName: 'review-tests' }),
    getExporters: () => [],
    getSpanOutputProcessors: () => [],
    getLogger: () => logger,
    getBridge: () => undefined,
    startSpan: options => start(options),
    rebuildSpan: snapshot => start(snapshot),
    flush: async () => {},
    shutdown: async () => {},
    __setLogger: () => {},
  };

  function start<T extends SpanType>(
    options: Pick<StartSpanOptions<T>, 'name' | 'type'> & object,
    parent?: AnySpan,
  ): Span<T> {
    const record = (value: unknown) => {
      spans.push(serialize(value));
    };
    record(options);
    return {
      ...options,
      id: randomBytes(8).toString('hex'),
      traceId: parent?.traceId ?? randomBytes(16).toString('hex'),
      parent,
      observabilityInstance: instance,
      startTime: new Date(),
      isEvent: false,
      isInternal: false,
      isRootSpan: !parent,
      isValid: true,
      externalTraceId: undefined,
      end: record,
      endTree: record,
      error: record,
      update: record,
      createChildSpan: (child: ChildSpanOptions<SpanType>) => start(child),
      createEventSpan: (event: ChildEventOptions<SpanType>) => start(event),
      getParentSpanId: () => parent?.id,
      findParent: () => undefined,
      exportSpan: () => undefined,
      snapshot: () => undefined,
      executeInContext: <R>(fn: () => Promise<R>) => fn(),
      executeInContextSync: <R>(fn: () => R) => fn(),
    } as unknown as Span<T>;
  }

  class RecordingObservability extends NoOpObservability {
    override getSelectedInstance() {
      return instance;
    }
    override getDefaultInstance() {
      return instance;
    }
  }

  return { logger, logs, observability: new RecordingObservability(), spans };
}

function serialize(value: unknown) {
  const seen = new WeakSet<object>();
  return (
    JSON.stringify(value, (_key, current) => {
      if (current && typeof current === 'object') {
        if (seen.has(current)) return undefined;
        seen.add(current);
        if (current instanceof Error) return { message: current.message, stack: current.stack };
      }
      return current;
    }) ?? ''
  );
}
