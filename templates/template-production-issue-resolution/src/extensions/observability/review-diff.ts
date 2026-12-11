import { githubRepository, type Application } from '../../core/observability.ts';
import { textPage } from './checkout-boundary.ts';
import { redactSensitiveText } from './contracts.ts';
import { githubRequest, scopedRepositoryPath } from './repository.ts';

const sha = /^[a-f0-9]{40}$/i;
type Run = (command: string, args: string[]) => Promise<string>;

/** Keep the incident release when it identifies a commit. Older verified repairs
 * may predate storage of the comparison base. Branch names resolve only once. */
export async function comparisonBase(
  app: Application,
  stored: string | undefined,
  release: string | undefined,
  run: Run,
  access: () => Promise<string>,
) {
  if (stored && sha.test(stored)) return stored.toLowerCase();
  if (release && sha.test(release)) return release.toLowerCase();
  let base: string;
  try {
    base = await run('git', ['rev-parse', '--verify', 'refs/remotes/origin/' + app.branch + '^{commit}']);
  } catch {
    const data = await githubRequest(
      await access(),
      '/repos/' +
        githubRepository(app.repository) +
        '/git/ref/heads/' +
        app.branch.split('/').map(encodeURIComponent).join('/'),
    );
    if (data?.ref !== 'refs/heads/' + app.branch || data?.object?.type !== 'commit')
      throw new Error('Mapped base branch unavailable');
    base = data.object.sha;
  }
  if (!sha.test(base)) throw new Error('Mapped base commit unavailable');
  return base.toLowerCase();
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
  token: string,
  operation: 'changes' | 'diff',
  path: string,
  offset: number,
) {
  if (!sha.test(base) || !sha.test(head)) throw new Error('Comparison requires commit identifiers');
  const data = await githubRequest(
    token,
    '/repos/' + githubRepository(app.repository) + '/compare/' + base + '...' + head + '?page=1&per_page=1',
  );
  if (data.base_commit?.sha !== base || !sha.test(data.merge_base_commit?.sha || '') || !Array.isArray(data.files))
    throw new Error('Published comparison history unavailable');
  // The compare endpoint returns at most 300 files, even when paginating commits.
  if (data.files.length >= 300) throw new Error('Published comparison reaches the provider file limit');
  const selected = path && scopedRepositoryPath(app, path);
  const parts: string[] = [];
  for (const file of data.files) {
    const current = typeof file.filename === 'string' && visible(app, file.filename);
    const previous = typeof file.previous_filename === 'string' && visible(app, file.previous_filename);
    if (!current && !previous) continue;
    const name = current ? file.filename : file.previous_filename;
    if (selected && name !== selected && !name.startsWith(selected + '/')) continue;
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
  const { result, ...rest } = textPage(text, redactSensitiveText(text), offset);
  return { diff: result, ...rest };
}
