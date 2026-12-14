export const taskTable = 'observability_pretriage';
export const handoffTable = 'observability_handoffs';
export const queueTables = [taskTable, handoffTable];
export const bindingTable = 'observability_card_bindings';
export const issueActionTable = 'observability_issue_actions';
export const queueIndexTable = 'observability_queue_index';
export const legacyIndexTableCount = queueTables.length + 1;
export const indexTables = [...queueTables, bindingTable, issueActionTable];
export const issueActionIndexVersion = 3;
export type QueueIndex = {
  mode: 'compatibility' | 'reconciling' | 'indexed';
  version?: 2 | typeof issueActionIndexVersion;
  legacyReadersIndexed?: boolean;
  table: number;
  cursor?: string;
  complete: boolean;
  checked: number;
  repaired: number;
};
