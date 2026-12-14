/**
 * Find the Linux memory counters used to diagnose resource limits
 * in the isolated sandbox created by Mastra Factory.
 */
import { existsSync, readFileSync } from 'node:fs';
import { posix as path } from 'node:path';

export function readCounter(filename: string) {
  try {
    return readFileSync(filename, 'utf8').trim();
  } catch {
    return '';
  }
}
const decodeMountPath = (value: string) =>
  value.replace(/\\([0-7]{3})/g, (_, code) => String.fromCharCode(parseInt(code, 8)));
// Resolve the process hierarchy relative to the mount root. A delegated
// cgroup namespace can expose a subtree at /sys/fs/cgroup.
export function memoryHierarchy(read = readCounter, exists: (path: string) => boolean = existsSync) {
  const memberships = read('/proc/self/cgroup')
    .split('\n')
    .map(line => /^([^:]*):([^:]*):(.*)$/.exec(line));
  for (const line of read('/proc/self/mountinfo').split('\n')) {
    const [left, right] = line.split(' - ');
    const [type, , options] = (right || '').split(' ');
    const version = type === 'cgroup2' ? 2 : type === 'cgroup' && options?.split(',').includes('memory') ? 1 : 0;
    if (!version) continue;
    const [, , , source, target] = left.split(' ');
    const group = memberships.find(
      match => match && (version === 2 ? match[1] === '0' : match[2].split(',').includes('memory')),
    )?.[3];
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
    const marker = version === 2 ? 'memory.max' : 'memory.limit_in_bytes';
    if (directories.some(directory => exists(path.join(directory, marker)))) return { version, directories };
  }
  return { version: 2, directories: ['/sys/fs/cgroup'] };
}
// A test runner can survive a child being killed. Some isolated VMs expose
// the kernel counter but do not mount the memory cgroup controller.
export function sampleOomKills(read = readCounter, exists: (path: string) => boolean = existsSync) {
  const count = (text: string) => text.match(/^oom_kill\s+(\d+)$/m)?.[1];
  const { version, directories } = memoryHierarchy(read, exists);
  const counterFile = version === 2 ? 'memory.events' : 'memory.oom_control';
  let cg;
  for (const directory of directories) {
    cg = count(read(path.join(directory, counterFile)));
    if (cg !== undefined) break;
  }
  const vm = count(read('/proc/vmstat'));
  const kib = read('/proc/meminfo').match(/^MemTotal:\s+(\d+) kB$/m)?.[1];
  return [cg ?? '-', vm ?? '-', kib ?? '-'].join(' ');
}
