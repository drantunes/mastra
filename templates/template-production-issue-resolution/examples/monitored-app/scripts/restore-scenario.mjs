import { execFileSync } from 'node:child_process';
import { lstatSync, readFileSync, realpathSync, renameSync, writeFileSync, unlinkSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ownRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
export const scenarioFiles = Object.freeze({
  error: 'src/scenarios/error.mjs',
  latency: 'src/scenarios/latency.mjs',
  'external-dependency': 'src/scenarios/external-dependency.mjs',
});

/**
 * Restore one versioned scenario file in an explicitly designated standalone checkout.
 * @param {{scenario: string, baseline: string, cwd?: string}} options
 */
export function restoreScenario({ scenario, baseline, cwd = ownRoot }) {
  if (!Object.hasOwn(scenarioFiles, scenario)) throw new Error('Choose error, latency or external-dependency.');
  if (!baseline || baseline.startsWith('-')) throw new Error('Provide a versioned --baseline ref.');
  const root = realpathSync(cwd);
  const git = (...args) =>
    execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  if (realpathSync(git('rev-parse', '--show-toplevel')) !== root)
    throw new Error('Replay requires the standalone app at the Git checkout root.');
  if (git('config', '--local', '--get', 'demo.monitoredApp') !== 'true')
    throw new Error('Designate this isolated checkout with git config demo.monitoredApp true.');
  const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  if (pkg.name !== 'monitored-shopping-list') throw new Error('This checkout is not the standalone monitored app.');
  const relative = scenarioFiles[scenario];
  const parts = relative.split('/');
  let entry = root;
  for (const part of parts) {
    entry = join(entry, part);
    if (lstatSync(entry).isSymbolicLink()) throw new Error('Scenario paths must not contain symbolic links.');
  }
  const head = git('rev-parse', '--verify', 'HEAD^{commit}');
  const baselineRevision = git('rev-parse', '--verify', `${baseline}^{commit}`);
  for (const revision of [head, baselineRevision]) {
    const tree = git('ls-tree', revision, '--', relative);
    if (!tree.startsWith('100644 blob ') || tree.split('\n').length !== 1)
      throw new Error('Scenario must be one ordinary versioned file in both revisions.');
  }
  const baselineSource = execFileSync('git', ['show', `${baselineRevision}:${relative}`], { cwd: root });
  const region = source => {
    const startMarker = `  // demo-fault:${scenario}:start`;
    const endMarker = `  // demo-fault:${scenario}:end`;
    const lines = [...source.matchAll(/([^\r\n]*)(\r?\n|$)/g)];
    const starts = lines.flatMap((line, index) => (line[1] === startMarker ? [index] : []));
    const ends = lines.flatMap((line, index) => (line[1] === endMarker ? [index] : []));
    if (starts.length !== 1 || ends.length !== 1 || starts[0] >= ends[0])
      throw new Error('Fault region markers are missing or ambiguous.');
    return {
      start: lines[starts[0]].index,
      end: lines[ends[0]].index + endMarker.length,
      eol: lines[starts[0]][2],
      text: lines
        .slice(starts[0], ends[0] + 1)
        .map(line => line[1])
        .join('\n'),
    };
  };
  const baselineRegion = region(baselineSource.toString('utf8'));
  if (
    !baselineRegion.text.includes('Intentional demo') ||
    !baselineRegion.text.includes('Sentry') ||
    !baselineRegion.text.includes('Mastra Factory')
  ) {
    throw new Error('Baseline does not contain the annotated scenario contract.');
  }
  const currentSource = readFileSync(entry);
  const currentText = currentSource.toString('utf8');
  const currentRegion = region(currentText);
  const headRegion = region(execFileSync('git', ['show', `${head}:${relative}`], { cwd: root, encoding: 'utf8' }));
  const stagedRegion = region(execFileSync('git', ['show', `:${relative}`], { cwd: root, encoding: 'utf8' }));
  if (stagedRegion.text !== headRegion.text)
    throw new Error('Commit the selected scenario repair first; its fault region has staged changes.');
  if (currentRegion.text === baselineRegion.text)
    return { changed: false, scenario, fixedRevision: head, baselineRevision, file: relative };
  if (currentRegion.text !== headRegion.text)
    throw new Error('Commit the selected scenario repair first; its fault region has uncommitted changes.');
  if (!currentSource.equals(Buffer.from(currentText))) throw new Error('Scenario source must be valid UTF-8.');
  const restoredSource =
    currentText.slice(0, currentRegion.start) +
    baselineRegion.text.replaceAll('\n', currentRegion.eol) +
    currentText.slice(currentRegion.end);
  const fixedRef = `refs/demo/fixes/${head}`;
  git('update-ref', fixedRef, head);
  const temporary = `${entry}.restore-${process.pid}`;
  try {
    writeFileSync(temporary, restoredSource, { flag: 'wx', mode: 0o644 });
    renameSync(temporary, entry);
  } finally {
    try {
      unlinkSync(temporary);
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }
  return { changed: true, scenario, fixedRevision: head, fixedRef, baselineRevision, file: relative };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [scenario, flag, baseline, ...extra] = process.argv.slice(2);
  try {
    if (flag !== '--baseline' || !baseline || extra.length)
      throw new Error('Usage: npm run scenario:restore -- <scenario> --baseline <ref>');
    console.log(JSON.stringify(restoreScenario({ scenario, baseline }), null, 2));
  } catch (error) {
    console.error(error instanceof Error ? error.message : 'Restore failed.');
    process.exitCode = 1;
  }
}
