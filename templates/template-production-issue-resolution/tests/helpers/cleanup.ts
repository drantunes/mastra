import type { TestContext } from 'node:test';

// A failing after hook can skip subsequent hooks. Release every fixture in reverse setup order.
export function cleanupStack(t: TestContext) {
  const callbacks: (() => Promise<void>)[] = [];
  t.after(async () => {
    const errors: unknown[] = [];
    for (const close of callbacks.reverse()) {
      try {
        await close();
      } catch (error) {
        errors.push(error);
      }
    }
    if (errors.length === 1) throw errors[0];
    if (errors.length) throw new AggregateError(errors, 'Fixture cleanup failed');
  });
  return (close: () => Promise<void>) => {
    callbacks.push(close);
  };
}
