export const backends = process.env.GOVERNANCE_TEST_POSTGRES_URL
  ? (['libsql', 'postgres'] as const)
  : (['libsql'] as const);
