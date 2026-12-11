type Worker = 'pretriage' | 'handoff';
type Failure = {
  worker: Worker;
  connection: string;
  operation: 'claim' | 'persist';
  attempts: number;
  retryAt: number;
};

// Local health remains inspectable when storage itself fails. Durable task and
// handoff leases continue to coordinate other replicas.
export class WorkerHealth {
  private readonly failures = new Map<string, Failure>();

  forConnection(connection: string) {
    return [...this.failures.values()].filter(entry => entry.connection === connection);
  }

  async process<T>(
    worker: Worker,
    connection: string,
    claim: () => Promise<T | undefined>,
    perform: (task: T) => Promise<void>,
  ) {
    const key = worker + ':' + connection;
    const previous = this.failures.get(key);
    if (previous && previous.retryAt > Date.now()) return;
    let operation: Failure['operation'] = 'claim';
    try {
      const task = await claim();
      operation = 'persist';
      if (task !== undefined) await perform(task);
      this.failures.delete(key);
    } catch {
      const attempts = (previous?.attempts ?? 0) + 1;
      this.failures.set(key, {
        worker,
        connection,
        operation,
        attempts,
        retryAt: Date.now() + Math.min(1000 * 2 ** Math.min(attempts - 1, 6), 60000),
      });
    }
  }
}
