/** Interpret operator-owned GitHub mappings without rewriting their persisted shape. */
export function githubRepository(value: string): string {
  let slug = value;
  if (value.startsWith('https://')) {
    let url: URL;
    try {
      url = new URL(value);
    } catch {
      throw new Error('Invalid configured GitHub repository');
    }
    if (
      url.origin !== 'https://github.com' ||
      url.username ||
      url.password ||
      url.port ||
      url.search ||
      url.hash ||
      url.href !== value ||
      /[%\\]/.test(value)
    )
      throw new Error('Invalid configured GitHub repository origin');
    slug = url.pathname
      .slice(1)
      .replace(/\/$/, '')
      .replace(/\.git$/, '');
  }
  if (
    !/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})\/[A-Za-z0-9_.][A-Za-z0-9_.-]{0,99}$/.test(slug) ||
    slug.split('/').some(part => part === '.' || part === '..') ||
    slug.endsWith('.git')
  )
    throw new Error('Invalid configured GitHub repository slug');
  return slug;
}

export function sameGitHubRepository(left: string | undefined, right: string) {
  return left?.toLowerCase() === right.toLowerCase();
}

export function githubResourceNumber(url: unknown, repository: string, resource: 'pull' | 'issues') {
  if (typeof url !== 'string') return;
  const match = /^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/(pull|issues)\/([1-9][0-9]*)$/.exec(url);
  if (match?.[2] === resource && sameGitHubRepository(match[1], repository)) return match[3];
}
