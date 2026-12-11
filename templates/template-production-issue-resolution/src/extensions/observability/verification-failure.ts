// A test runner can survive a child being killed. Some isolated VMs expose
// the kernel counter but do not mount the memory cgroup controller.
export const readOomKills = String.raw`
const read = p => { try { return require('node:fs').readFileSync(p, 'utf8'); } catch { return ''; } };
const count = text => text.match(/^oom_kill\s+(\d+)$/m)?.[1];
const cg = count(read('/sys/fs/cgroup/memory.events'));
const vm = count(read('/proc/vmstat'));
const kib = read('/proc/meminfo').match(/^MemTotal:\s+(\d+) kB$/m)?.[1];
process.stdout.write([cg ?? '-', vm ?? '-', kib ?? '-'].join(' '));
`;

export function memoryDiagnostics(before: string, after: string): string[] {
  const parse = (s: string) => /^(\d+|-) (\d+|-) (\d+|-)$/.exec(s.trim());
  const start = parse(before);
  const end = parse(after);
  if (!start || !end) return [];
  const signals: string[] = [];
  for (const [i, source] of [
    [1, 'cgroup'],
    [2, 'kernel'],
  ] as const) {
    if (start[i] === '-' || end[i] === '-') continue;
    const delta = Number(end[i]) - Number(start[i]);
    if (delta >= 0) signals.push(source + ' OOM kills during check=' + delta);
  }
  if (end[3] !== '-') signals.push('kernel memory MiB=' + Math.round(Number(end[3]) / 1024));
  return signals;
}

/** Report fixed diagnostic labels. Test runners can print credentials, source,
 * provider payloads and arbitrary assertion values in both output streams.
 */
export function verificationFailure(
  result: {
    exitCode?: number | null;
    timedOut?: boolean;
    killed?: boolean;
    stdout?: string;
    stderr?: string;
  },
  diagnostics: string[] = [],
) {
  const output = [result.stdout, result.stderr].join('\n');
  const indicators: [RegExp, string][] = [
    [/SIGKILL|Killed process|out of memory|ENOMEM|heap limit/i, 'memory exhaustion or SIGKILL'],
    [/ENOSPC|no space left on device/i, 'disk capacity exhausted'],
    [/MODULE_NOT_FOUND|cannot find (?:module|package)/i, 'module resolution failed'],
    [/EADDRINUSE/, 'port already in use'],
    [/ECONNREFUSED/, 'connection refused'],
    [/ETIMEDOUT|TimeoutError|timed out|did not serve the list/i, 'readiness or request timeout'],
    [/ERR_ASSERTION|AssertionError/, 'assertion failed'],
    [/SQLITE_BUSY|database is locked/i, 'database locked'],
    [/SQLITE_ERROR|LibsqlError/i, 'database error'],
    [/EACCES|permission denied/i, 'permission denied'],
    [/missing scoped sentry|envelope must decode|missing exception/i, 'telemetry assertion failed'],
    [/not a git repository|bad revision|unknown revision|dubious ownership/i, 'git checkout or revision error'],
    [/Next exited|Next did not serve the list/i, 'application startup failed'],
    [/EAGAIN|pthread_create/i, 'process or thread limit'],
    [/TypeError: Cannot read properties of (?:undefined|null)/, 'property access on a missing value'],
    [/SyntaxError:/, 'syntax error'],
    [/SIGTERM/, 'child process received SIGTERM'],
  ];
  const labels = indicators.filter(([pattern]) => pattern.test(output)).map(([, label]) => label);
  const failures = [...output.matchAll(/(?:^|\n)\s*(?:not ok \d+\s*-\s*|✖\s+)([^\n]+)/g)].length;
  const locations = [
    ...output.matchAll(
      /(?:^|[\s(/])((?:tests?|src)\/(?:[A-Za-z0-9_-]{1,45}\/){0,7}[A-Za-z0-9_.-]{1,65}\.(?:[cm]?[jt]sx?)):(\d{1,6})(?::\d{1,5})?/gm,
    ),
  ];
  const frames = [...new Set(locations.map(match => match[1] + ':' + match[2]))].slice(0, 3);
  return [
    'Configured check did not pass',
    'exit=' + result.exitCode,
    'timeout=' + Boolean(result.timedOut),
    'killed=' + Boolean(result.killed),
    'failure markers=' + failures,
    ...diagnostics,
    ...labels,
    ...frames,
  ].join(', ');
}
