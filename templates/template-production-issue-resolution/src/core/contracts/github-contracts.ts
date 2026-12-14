import { z } from 'zod';
import { checkoutFileLimit } from './checkout-contracts.ts';

export const pullRequestRef = z.object({ ref: z.string(), repo: z.object({ full_name: z.string() }).nullable() });
export const pullRequestRecord = z.object({
  html_url: z.string(),
  state: z.enum(['open', 'closed']),
  merged: z.boolean().optional(),
  head: pullRequestRef.extend({ sha: z.string() }),
  base: pullRequestRef,
});
export type PullRequestRecord = z.infer<typeof pullRequestRecord>;
export const pullRequestHistory = z.array(pullRequestRecord);
export const gitSha = /^[a-f0-9]{40}$/i;
export const treeEntry = z.object({
  path: z.string(),
  mode: z.string(),
  type: z.string(),
  sha: z.string().regex(gitSha),
});
export type Entry = z.infer<typeof treeEntry>;
export const treeSchema = (tree: string) =>
  z.object({ sha: z.literal(tree), truncated: z.literal(false), tree: z.array(treeEntry) });
export const blobSchema = (blob: string) =>
  z.object({
    sha: z.literal(blob),
    size: z.number().int().nonnegative().max(checkoutFileLimit),
    encoding: z.literal('base64'),
    content: z.string(),
  });

export type Run = (command: string, args: string[]) => Promise<string>;
export type Access = () => Promise<string>;
