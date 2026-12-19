import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, mkdir, mkdtemp, open, readdir, realpath, rename, rm, rmdir, stat } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { z } from 'zod';
import type { DestinationRecord, DocumentDestination } from '../../core/contracts.ts';
import { DocumentIssue } from '../../core/issues.ts';
import { sortKeys } from '../../core/json.ts';

const filename = 'document.json';

export class LocalJsonDestination implements DocumentDestination {
  readonly id: string;
  private readonly directory: string;

  constructor(id: string, directory: string) {
    this.id = id;
    this.directory = resolve(directory);
  }

  async find(record: DestinationRecord) {
    const revisionId = z.uuid().parse(record.revisionId);
    if (!(await isDirectory(this.directory, 'destination_unavailable'))) return undefined;
    await cleanInterruptedWrites(this.directory, revisionId);
    return this.findPublished(revisionId, recordBytes(record));
  }

  async deliver(record: DestinationRecord): Promise<string> {
    const revisionId = z.uuid().parse(record.revisionId);
    const contents = recordBytes(record);
    const existing = await this.find(record);
    if (existing) return existing;
    await ensureDurableDirectory(this.directory);
    if (!(await isDirectory(this.directory, 'destination_unavailable'))) {
      throw new DocumentIssue('destination_unavailable');
    }

    const staging = await mkdtemp(join(this.directory, `.${revisionId}.${process.pid}.`));
    try {
      const file = await open(join(staging, filename), 'wx', 0o600);
      try {
        await file.writeFile(contents);
        await file.sync();
      } finally {
        await file.close();
      }
      await syncDirectory(staging);

      // Renaming a populated directory publishes the complete file atomically. A concurrent
      // publisher cannot replace any revision directory already containing a file.
      try {
        await rename(staging, join(this.directory, revisionId));
      } catch (error) {
        if (!hasCode(error, 'ENOTEMPTY', 'EEXIST', 'ENOTDIR', 'EISDIR')) throw error;
        const matching = await this.findPublished(revisionId, contents);
        if (matching) return matching;
        throw new DocumentIssue('destination_conflict');
      }
      await syncDirectory(this.directory);
      return `${revisionId}/${filename}`;
    } finally {
      await rm(staging, { recursive: true, force: true });
    }
  }

  private async findPublished(revisionId: string, contents: Buffer) {
    const revisionDirectory = join(this.directory, revisionId);
    if (!(await isDirectory(revisionDirectory, 'destination_conflict'))) return undefined;

    let file;
    try {
      file = await open(
        join(revisionDirectory, filename),
        constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
      );
    } catch (error) {
      if (hasCode(error, 'ENOENT', 'ELOOP')) throw new DocumentIssue('destination_conflict');
      throw error;
    }
    try {
      const metadata = await file.stat();
      if (!metadata.isFile() || metadata.size !== contents.length) throw new DocumentIssue('destination_conflict');
      const actual = await file.readFile();
      if (!actual.equals(contents)) throw new DocumentIssue('destination_conflict');
      // Recovery can reach this path immediately after another process published the rename.
      await file.sync();
      await syncDirectory(revisionDirectory);
      await syncDirectory(this.directory);
      return `${revisionId}/${filename}`;
    } finally {
      await file.close();
    }
  }
}

async function cleanInterruptedWrites(directory: string, revisionId: string) {
  const prefix = `.${revisionId}.`;
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    if (!entry.isDirectory() || !entry.name.startsWith(prefix)) continue;
    const staging = join(directory, entry.name);
    const match = /^(?:([1-9]\d{0,9})\.)?[a-zA-Z0-9]{6}$/.exec(entry.name.slice(prefix.length));
    if (!match) continue;
    if (match[1]) {
      // PID ownership is part of the name from mkdir onwards. Never expire a slow live writer.
      try {
        process.kill(Number(match[1]), 0);
        continue;
      } catch (error) {
        if (!hasCode(error, 'ESRCH')) continue;
      }
    } else {
      // Older versions did not record an owner. Allow an upgrade grace period.
      const info = await lstat(staging).catch(error => {
        if (!hasCode(error, 'ENOENT')) throw error;
      });
      if (!info || Date.now() - info.mtimeMs < 24 * 60 * 60_000) continue;
    }
    await rm(staging, { recursive: true, force: true });
  }
}

async function isDirectory(path: string, code: 'destination_conflict' | 'destination_unavailable') {
  try {
    if ((await lstat(path)).isDirectory()) return true;
  } catch (error) {
    if (hasCode(error, 'ENOENT')) return false;
    throw error;
  }
  throw new DocumentIssue(code);
}

// Publish each directory entry durably before creating children or staging any record.
// A sibling marker closes the gap between mkdir and fsync for other processes.
async function ensureDurableDirectory(path: string): Promise<void> {
  const parent = dirname(path);
  if (parent === path) return;
  const key = createHash('sha256').update(basename(path)).digest('hex');
  const pending = join(parent, `.document-mkdir-${key}`);
  try {
    if (!(await stat(path)).isDirectory()) throw new DocumentIssue('destination_unavailable');
    // A pre-existing directory normally requires only search permission on its parent.
    if (await isDirectory(pending, 'destination_unavailable')) await syncDirectory(await realpath(parent));
    return;
  } catch (error) {
    if (!hasCode(error, 'ENOENT')) throw error;
  }

  await ensureDurableDirectory(parent);
  const createdMarker = await mkdir(pending, { mode: 0o700 }).then(
    () => true,
    error => {
      if (hasCode(error, 'EEXIST')) return false;
      throw error;
    },
  );
  try {
    await mkdir(path, { mode: 0o700 });
  } catch (error) {
    if (!hasCode(error, 'EEXIST') || !(await isDirectory(path, 'destination_unavailable'))) throw error;
  }
  await syncDirectory(await realpath(parent));
  if (createdMarker) await rmdir(pending);
}

async function syncDirectory(path: string) {
  const directory = await open(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    await directory.sync();
  } finally {
    await directory.close();
  }
}

function recordBytes(record: DestinationRecord): Buffer {
  return Buffer.from(JSON.stringify(sortKeys({ ...record, source: { ...record.source } }), null, 2) + '\n');
}

function hasCode(error: unknown, ...codes: string[]) {
  return error instanceof Error && 'code' in error && typeof error.code === 'string' && codes.includes(error.code);
}
