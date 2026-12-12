import { constants } from 'node:fs';
import { lstat, mkdir, mkdtemp, open, rename, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { z } from 'zod';
import type { DestinationRecord, DocumentDestination, JsonValue } from '../../core/contracts.ts';
import { DocumentIssue } from '../../core/issues.ts';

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
    return this.findPublished(revisionId, recordBytes(record));
  }

  async deliver(record: DestinationRecord): Promise<string> {
    const revisionId = z.uuid().parse(record.revisionId);
    const contents = recordBytes(record);
    const existing = await this.find(record);
    if (existing) return existing;
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    if (!(await isDirectory(this.directory, 'destination_unavailable'))) {
      throw new DocumentIssue('destination_unavailable');
    }

    const staging = await mkdtemp(join(this.directory, `.${revisionId}.`));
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

async function isDirectory(path: string, code: 'destination_conflict' | 'destination_unavailable') {
  try {
    if ((await lstat(path)).isDirectory()) return true;
  } catch (error) {
    if (hasCode(error, 'ENOENT')) return false;
    throw error;
  }
  throw new DocumentIssue(code);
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

function sortKeys(value: JsonValue): JsonValue {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.keys(value)
        .sort()
        .map(key => [key, sortKeys((value as Record<string, JsonValue>)[key]!)]),
    );
  }
  return value;
}

function hasCode(error: unknown, ...codes: string[]) {
  return error instanceof Error && 'code' in error && typeof error.code === 'string' && codes.includes(error.code);
}
