// Resolve the process hierarchy relative to the mount root. A delegated
// cgroup namespace can expose a subtree at /sys/fs/cgroup.
const memoryCgroups = String.raw`
const fs = require('node:fs');
const path = require('node:path').posix;
const read = p => { try { return fs.readFileSync(p, 'utf8').trim(); } catch { return ''; } };
const decodeMountPath = value => value.replace(/\\([0-7]{3})/g, (_, code) => String.fromCharCode(parseInt(code, 8)));
function memoryHierarchy() {
  const memberships = read('/proc/self/cgroup').split('\n').map(line => /^([^:]*):([^:]*):(.*)$/.exec(line));
  for (const line of read('/proc/self/mountinfo').split('\n')) {
    const [left, right] = line.split(' - ');
    const [type, , options] = (right || '').split(' ');
    const version = type === 'cgroup2' ? 2 : type === 'cgroup' && options?.split(',').includes('memory') ? 1 : 0;
    if (!version) continue;
    const [, , , source, target] = left.split(' ');
    const group = memberships.find(match => match &&
      (version === 2 ? match[1] === '0' : match[2].split(',').includes('memory')))?.[3];
    if (!group) continue;
    const root = decodeMountPath(source);
    const mount = decodeMountPath(target);
    const inside = path.relative(root, group);
    if (inside === '..' || inside.startsWith('../')) continue;
    let current = path.join(mount, inside);
    const directories = [];
    while (true) {
      directories.push(current);
      if (current === mount) break;
      current = path.dirname(current);
    }
    return { version, directories };
  }
  return { version: 2, directories: ['/sys/fs/cgroup'] };
}
`;

// A test runner can survive a child being killed. Some isolated VMs expose
// the kernel counter but do not mount the memory cgroup controller.
export const readOomKills =
  memoryCgroups +
  String.raw`
const count = text => text.match(/^oom_kill\s+(\d+)$/m)?.[1];
const { version, directories } = memoryHierarchy();
const cg = count(read(path.join(directories[0], version === 2 ? 'memory.events' : 'memory.oom_control')));
const vm = count(read('/proc/vmstat'));
const kib = read('/proc/meminfo').match(/^MemTotal:\s+(\d+) kB$/m)?.[1];
process.stdout.write([cg ?? '-', vm ?? '-', kib ?? '-'].join(' '));
`;

/** In a small Linux VM the Node test runner and its child builds share one memory limit.
 * Bound their inherited CPU affinity while preserving the operator's command and package hooks.
 */
export const verificationCpu =
  memoryCgroups +
  String.raw`
const os = require('node:os');
if (process.platform === 'linux' && os.availableParallelism() > 1) {
  const { version, directories } = memoryHierarchy();
  const caps = directories.map(directory => Number(read(path.join(directory, version === 2 ? 'memory.max' : 'memory.limit_in_bytes'))));
  const memory = Math.min(os.totalmem(), ...caps.filter(cap => Number.isFinite(cap) && cap > 0));
  const cpu = read('/proc/self/status').match(/^Cpus_allowed_list:\s*(\d+)/m)?.[1];
  if (memory <= 3 * 1024 ** 3 && cpu && fs.existsSync('/usr/bin/taskset')) {
    const result = require('node:child_process').spawnSync('/usr/bin/taskset', ['-c',cpu,'/bin/true']);
    if (result.status === 0) process.stdout.write(cpu);
  }
}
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
    [
      /TypeError: [^\n]{1,160} is not a function/,
      'called value is not a function; inspect runtime exports and the call site',
    ],
    [
      /bindings not loaded yet|loadBindings.*(?:load|wait)|bindings? (?:is|are) not initialized/i,
      'native compiler bindings require asynchronous initialization before synchronous compilation',
    ],
    [
      /ERR_REQUIRE_ESM|require is not defined in ES module|does not provide an export named/i,
      'incompatible CommonJS or ESM imports',
    ],
    [/ReferenceError: [^\n]{1,90} is not defined/, 'referenced value is unavailable in this runtime'],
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
