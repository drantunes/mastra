/**
 * Select one CPU for diagnostic checks when the isolated sandbox
 * created by Mastra Factory has a tight memory limit.
 */
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { availableParallelism, totalmem } from 'node:os';
import { posix as path } from 'node:path';
import { memoryHierarchy, readCounter } from './memory-cgroups.ts';

// On small Linux VMs, select a single permitted CPU so child builds share the memory budget.
if (process.platform === 'linux' && availableParallelism() > 1) {
  const { version, directories } = memoryHierarchy();
  const caps = directories.map(directory =>
    Number(readCounter(path.join(directory, version === 2 ? 'memory.max' : 'memory.limit_in_bytes'))),
  );
  const memory = Math.min(totalmem(), ...caps.filter(cap => Number.isFinite(cap) && cap > 0));
  const cpu = readCounter('/proc/self/status').match(/^Cpus_allowed_list:\s*(\d+)/m)?.[1];
  if (memory <= 3 * 1024 ** 3 && cpu && existsSync('/usr/bin/taskset')) {
    const result = spawnSync('/usr/bin/taskset', ['-c', cpu, '/bin/true']);
    if (result.status === 0) process.stdout.write(cpu);
  }
}
