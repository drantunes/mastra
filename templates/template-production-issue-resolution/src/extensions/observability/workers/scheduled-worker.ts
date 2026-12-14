import { MastraWorker } from '@mastra/core/worker';

/** Schedule the next turn after the last one settles. A restart waits for the old lease holder to stop. */
export abstract class ScheduledWorker extends MastraWorker {
  private controller?: AbortController;
  private timer?: ReturnType<typeof setTimeout>;
  private inFlight?: Promise<void>;
  private stopping?: Promise<void>;
  private restartRequested = false;

  constructor(
    private readonly intervalMs: number,
    private readonly firstDelayMs = 0,
  ) {
    super();
  }

  protected abstract tick(signal: AbortSignal): Promise<void>;

  get isRunning() {
    return Boolean(this.controller);
  }

  async start(): Promise<void> {
    if (this.stopping) {
      this.restartRequested = true;
      await this.stopping;
      if (this.restartRequested) return this.start();
      return;
    }

    if (this.controller) return;
    this.controller = new AbortController();
    this.schedule(this.controller.signal, this.firstDelayMs);
  }

  private schedule(signal: AbortSignal, delay: number) {
    this.timer = setTimeout(() => {
      this.inFlight = this.tick(signal)
        .catch(() => {
          // A later turn can recover expired leases. Provider payloads must stay out of logs.
        })
        .finally(() => {
          this.inFlight = undefined;
          if (!signal.aborted) this.schedule(signal, this.intervalMs);
        });
    }, delay);
    this.timer.unref();
  }

  stop(): Promise<void> {
    this.restartRequested = false;
    if (this.stopping) return this.stopping;
    clearTimeout(this.timer);
    const active = this.controller;
    this.controller = undefined;
    this.stopping = Promise.resolve(this.inFlight).finally(() => {
      this.stopping = undefined;
    });
    active?.abort();
    return this.stopping;
  }
}
