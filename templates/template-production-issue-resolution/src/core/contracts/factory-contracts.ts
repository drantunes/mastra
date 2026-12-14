import type { IMastraAuthProvider } from '@mastra/core/server';

export type AuthRequest = Parameters<IMastraAuthProvider['authenticateToken']>[1];

export type StorageProvider = 'local' | 'turso' | 'neon' | 'postgres';
export type StorageConfiguration =
  | { provider: 'local' | 'turso'; url: string; authToken?: string }
  | { provider: 'neon' | 'postgres'; connectionString: string };
