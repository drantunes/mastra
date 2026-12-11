import type { MessageList } from '@mastra/core/agent';

/** Keep the input batch handed to observational memory in transcript order.
 * Core 1.88 drains its input Set in insertion order. A temporal-gap signal is
 * inserted later than its target but has an earlier transcript timestamp.
 * Adapt only the current incident run. Leave storage validation and IDs intact.
 */
export function preserveInputHistoryOrder(list: MessageList) {
  if (Object.hasOwn(list, 'clear')) return;
  const clear = list.clear;
  Object.defineProperty(list, 'clear', {
    configurable: true,
    value: {
      ...clear,
      input: {
        db: () =>
          clear.input.db().sort((a, b) => {
            const difference = a.createdAt.getTime() - b.createdAt.getTime();
            return difference || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
          }),
      },
    },
  });
}
