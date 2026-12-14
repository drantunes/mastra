import { createHash } from 'node:crypto';
import { githubRepository, type Application } from '../../core/observability.ts';
import { patchContentId, textPage } from './checkout-boundary.ts';
import { redactSensitiveText } from './contracts.ts';
import { githubRequest, scopedRepositoryPath } from './repository.ts';

const sha = /^[a-f0-9]{40}$/i;
export type Run = (command: string, args: string[]) => Promise<string>;
export class BoundCommandError extends Error {
  readonly exitCode?: number | null;
  constructor(exitCode?: number | null) {
    super('Bound command did not pass');
    this.exitCode = exitCode;
  }
}
type Access = () => Promise<string>;
const commitId = (value: unknown) => (typeof value === 'string' && sha.test(value) ? value.toLowerCase() : undefined);

export async function mappedComparisonTarget(app: Application, run: Run, access: Access) {
  const targetRef = 'refs/heads/' + app.branch;
  let target: string | undefined;
  try {
    target = commitId(await run('git', ['show-ref', '--verify', '--hash', 'refs/remotes/origin/' + app.branch]));
  } catch {
    // A single-branch clone may have no remote-tracking ref for the target.
  }
  if (!target) {
    const data = await githubRequest(
      await access(),
      '/repos/' +
        githubRepository(app.repository) +
        '/git/ref/heads/' +
        app.branch.split('/').map(encodeURIComponent).join('/'),
    );
    if (data?.ref !== targetRef || data?.object?.type !== 'commit') throw new Error('Mapped base branch unavailable');
    target = commitId(data.object.sha);
  }
  if (!target) throw new Error('Mapped base commit unavailable');
  return target;
}

async function localMergeBase(reference: string, head: string, run: Run) {
  let ancestors: string[];
  try {
    ancestors = (await run('git', ['merge-base', '--all', reference, head])).trim().split('\n');
  } catch (error) {
    // Git reports no merge base with exit 1. A failed or timed-out command
    // leaves ancestry unknown and lets the published comparison decide.
    if (!(error instanceof BoundCommandError) || error.exitCode !== 1) return undefined;
    ancestors = [];
  }
  if (ancestors.length > 1) throw new Error('Mapped target branch has more than one merge base');
  const base = commitId(ancestors[0]);
  // An endpoint known to be an ancestor is conclusive even in a shallow clone.
  if (base === reference || base === head) return base;
  if ((await run('git', ['rev-parse', '--is-shallow-repository'])) !== 'false') return undefined;
  if (base) return base;
  if (ancestors.length) return undefined;
  try {
    await run('git', ['cat-file', '-e', reference + '^{commit}']);
    await run('git', ['cat-file', '-e', head + '^{commit}']);
  } catch {
    return undefined;
  }
  return null; // Both commits are present in complete, disjoint histories.
}

async function publishedComparison(app: Application, base: string, head: string, access: Access, allowPending = false) {
  let data;
  try {
    data = await githubRequest(
      await access(),
      '/repos/' + githubRepository(app.repository) + '/compare/' + base + '...' + head + '?page=1&per_page=1',
    );
  } catch {
    if (allowPending) return undefined;
    throw new Error('Comparison base history is unavailable in this checkout or the mapped repository');
  }
  const mergeBase = commitId(data?.merge_base_commit?.sha);
  if (commitId(data?.base_commit?.sha) !== base || !mergeBase)
    throw new Error('Published comparison history unavailable');
  return { mergeBase, files: data.files };
}

/** Resolve the divergence from the mapped target, or validate an already pinned base. */
export async function comparisonBase(
  app: Application,
  head: string,
  reference: { commit: string; pinned: boolean },
  run: Run,
  access: Access,
  allowPending: boolean,
) {
  const referenceId = commitId(reference.commit);
  const headId = commitId(head);
  if (!referenceId || !headId) throw new Error('Comparison requires commit identifiers');
  let base = await localMergeBase(referenceId, headId, run);
  if (base === undefined) base = (await publishedComparison(app, referenceId, headId, access, allowPending))?.mergeBase;
  if (base === undefined) return undefined;
  if (reference.pinned && base !== referenceId)
    throw new Error('The work commit does not descend from the pinned comparison base');
  if (base === null) throw new Error('Mapped target and work commit have no common ancestor');
  return base;
}

function visible(app: Application, name: string) {
  const root = scopedRepositoryPath(app, '');
  const prefix = root ? root + '/' : '';
  if (!name.startsWith(prefix) || /[\x00-\x1f\x7f]/.test(name)) return false;
  const relative = name.slice(prefix.length);
  try {
    return Boolean(relative) && scopedRepositoryPath(app, relative) === name;
  } catch {
    return false;
  }
}

/** GitHub's immutable comparison is used when the review clone lacks history.
 * Only scoped, redacted files are exposed; incomplete provider patches fail closed. */
export async function publishedPatch(
  app: Application,
  base: string,
  head: string,
  access: Access,
  operation: 'changes' | 'diff',
  path: string,
  offset: number,
  expectedContentId?: string,
) {
  const baseId = commitId(base);
  const headId = commitId(head);
  if (!baseId || !headId) throw new Error('Comparison requires commit identifiers');
  const comparison = await publishedComparison(app, baseId, headId, access);
  if (!comparison || comparison.mergeBase !== baseId || !Array.isArray(comparison.files))
    throw new Error('Published comparison history unavailable');
  const files = comparison.files;
  // The compare endpoint returns at most 300 files, even when paginating commits.
  if (files.length >= 300) throw new Error('Published comparison reaches the provider file limit');
  const selected = path && scopedRepositoryPath(app, path);
  const parts: string[] = [];
  for (const file of files) {
    const current = typeof file.filename === 'string' && visible(app, file.filename);
    const previous = typeof file.previous_filename === 'string' && visible(app, file.previous_filename);
    if (!current && !previous) continue;
    const name = current ? file.filename : file.previous_filename;
    const inside = (candidate: string) => candidate === selected || candidate.startsWith(selected + '/');
    if (selected && !(current && inside(file.filename)) && !(previous && inside(file.previous_filename))) continue;
    const crossesBoundary = file.previous_filename && (!current || !previous);
    if (operation === 'changes') {
      parts.push((crossesBoundary ? (current ? 'added' : 'removed') : file.status) + '\t' + name);
      continue;
    }
    if (crossesBoundary || typeof file.patch !== 'string')
      throw new Error('Full scoped patch unavailable for this file; inspect its verified contents');
    parts.push('diff --git a/' + (file.previous_filename || name) + ' b/' + name + '\n' + file.patch);
  }
  const text = parts.join('\n');
  let incomplete = false;
  const safe = redactSensitiveText(text, () => {
    incomplete = true;
  });
  const contentId = patchContentId(createHash, safe, incomplete);
  if (offset > 0 && contentId !== expectedContentId) throw new Error('Scoped patch changed; restart at offset zero');
  const { result, ...rest } = textPage(text, safe, offset, contentId);
  return { diff: result, ...rest, ...(incomplete ? { incomplete: true } : {}) };
}
