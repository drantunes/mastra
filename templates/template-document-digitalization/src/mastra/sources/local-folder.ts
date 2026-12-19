import { createHash, randomUUID } from 'node:crypto';
import { constants, type BigIntStats } from 'node:fs';
import { lstat, open, readdir, realpath, type FileHandle } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import type { DocumentSource, FileRevision, PipelineLimits } from '../../core/contracts.ts';
import { DocumentIssue } from '../../core/issues.ts';
import { sniffMime } from './file-signature.ts';

export class LocalFolderSource implements DocumentSource {
  readonly id: string;
  private readonly pageSize: number;
  private readonly root: string;
  private readonly cursors = new Map<
    string,
    {
      files: string[];
      offset: number;
      dev: bigint;
      ino: bigint;
      expiry: NodeJS.Timeout;
    }
  >();

  constructor(id: string, root: string, { pageSize = 100 }: { pageSize?: number } = {}) {
    if (!isAbsolute(root) || !Number.isSafeInteger(pageSize) || pageSize < 1) {
      throw new Error('Local folders require an absolute path and a positive page size.');
    }
    this.id = id;
    this.root = resolve(root);
    this.pageSize = pageSize;
  }

  async listPage(token?: string) {
    const cursor = token === undefined ? undefined : this.cursors.get(token);
    if (token !== undefined) {
      if (!cursor) throw new DocumentIssue('source_unavailable');
      this.cursors.delete(token);
      clearTimeout(cursor.expiry);
    }
    try {
      return await this.withRoot(async (root, path, directory) => {
        const { dev, ino } = directory;
        if (cursor && (cursor.dev !== dev || cursor.ino !== ino)) throw new DocumentIssue('source_changed');
        const files =
          cursor?.files ??
          (await readdir(path, { withFileTypes: true }))
            .filter(entry => entry.isFile() || entry.isSymbolicLink())
            .map(entry => entry.name)
            .sort();
        const offset = cursor?.offset ?? 0;
        const page = files.slice(offset, offset + this.pageSize);
        const revisions: FileRevision[] = [];
        for (const fileId of page) {
          try {
            const info = await lstat(join(path, fileId), { bigint: true });
            revisions.push({ fileId, sourceRevision: revisionOf(directory, info) });
          } catch (error) {
            if (!hasCode(error, 'ENOENT')) throw error;
          }
        }
        await checkRoot(root, directory);
        const next = offset + page.length;
        if (next >= files.length) return { revisions, continuationToken: undefined };
        const continuationToken = randomUUID();
        // Each concurrent scan owns its snapshot. Free abandoned scans after inactivity.
        const expiry = setTimeout(() => this.cursors.delete(continuationToken), 5 * 60_000).unref();
        this.cursors.set(continuationToken, { files, offset: next, dev, ino, expiry });
        return { revisions, continuationToken };
      });
    } catch (error) {
      if (error instanceof DocumentIssue) throw error;
      throw new DocumentIssue('source_unavailable');
    }
  }

  async download(revision: FileRevision, limits: PipelineLimits) {
    if (!isChildName(revision.fileId)) throw new DocumentIssue('source_unsafe');
    try {
      return await this.withRoot(async (root, path, directory) => {
        const childPath = join(path, revision.fileId);
        const before = await lstat(childPath, { bigint: true });
        if (!before.isFile()) throw new DocumentIssue('source_unsafe');
        if (revisionOf(directory, before) !== revision.sourceRevision) throw new DocumentIssue('source_changed');
        if (before.size > BigInt(limits.maxBytes)) throw new DocumentIssue('source_too_large');

        // Nonblocking open also prevents a regular-file-to-FIFO replacement from stalling a run.
        const file = await open(childPath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
        try {
          await verifyRevision(file, directory, revision.sourceRevision);
          const bytes = Buffer.alloc(Number(before.size));
          let total = 0;
          while (total < bytes.length) {
            const { bytesRead } = await file.read(bytes, total, bytes.length - total, total);
            if (bytesRead === 0) throw new DocumentIssue('source_changed');
            total += bytesRead;
          }
          const tail = await file.read(Buffer.alloc(1), 0, 1, total);
          if (tail.bytesRead) throw new DocumentIssue('source_changed');
          await verifyRevision(file, directory, revision.sourceRevision);
          const after = await lstat(childPath, { bigint: true });
          if (revisionOf(directory, after) !== revision.sourceRevision) throw new DocumentIssue('source_changed');
          await checkRoot(root, directory);

          const mimeType = sniffMime(bytes);
          if (!mimeType) throw new DocumentIssue('source_unsupported_mime');
          return { bytes, mimeType };
        } finally {
          await file.close();
        }
      });
    } catch (error) {
      if (error instanceof DocumentIssue) throw error;
      if (hasCode(error, 'ENOENT') || hasCode(error, 'ELOOP')) throw new DocumentIssue('source_changed');
      throw new DocumentIssue('source_unavailable');
    }
  }

  private async withRoot<T>(operation: (root: string, path: string, info: BigIntStats) => Promise<T>): Promise<T> {
    try {
      // The configured directory is server-owned. Resolve it before opening, then verify the
      // open handle and its pathname refer to the same directory for this operation.
      const root = join(await realpath(dirname(this.root)), basename(this.root));
      const handle = await open(root, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
      try {
        const info = await handle.stat({ bigint: true });
        await checkRoot(root, info);
        // Linux can resolve children through the open directory descriptor.
        const path = process.platform === 'linux' ? `/proc/self/fd/${handle.fd}` : root;
        return await operation(root, path, info);
      } finally {
        await handle.close();
      }
    } catch (error) {
      if (error instanceof DocumentIssue) throw error;
      if (hasCode(error, 'ENOENT') || hasCode(error, 'ELOOP')) throw error;
      throw new DocumentIssue('source_unavailable');
    }
  }
}

function isChildName(name: string) {
  return (
    Boolean(name) &&
    name !== '.' &&
    name !== '..' &&
    !name.includes('/') &&
    (process.platform !== 'win32' || !name.includes('\\')) &&
    !name.includes('\0')
  );
}

async function checkRoot(path: string, expected: BigIntStats) {
  const actual = await lstat(path, { bigint: true });
  if (!actual.isDirectory() || actual.dev !== expected.dev || actual.ino !== expected.ino) {
    throw new DocumentIssue('source_changed');
  }
}

async function verifyRevision(file: FileHandle, root: BigIntStats, expected: string) {
  const actual = await file.stat({ bigint: true });
  if (!actual.isFile() || revisionOf(root, actual) !== expected) throw new DocumentIssue('source_changed');
}

function revisionOf(root: BigIntStats, file: BigIntStats) {
  const identity = [root.dev, root.ino, file.dev, file.ino, file.mode, file.size, file.mtimeNs, file.ctimeNs];
  return createHash('sha256').update(identity.join(':')).digest('hex');
}

function hasCode(error: unknown, code: string): boolean {
  return error instanceof Error && 'code' in error && error.code === code;
}
