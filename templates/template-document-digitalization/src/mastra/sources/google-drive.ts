import { constants as bufferConstants } from 'node:buffer';
import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { DocumentSource, FileRevision, PipelineLimits } from '../../core/contracts.ts';
import { DocumentIssue } from '../../core/issues.ts';
import { readBoundedBody } from '../../core/response.ts';
import { GoogleClient, type GoogleClientOptions } from '../google/client.ts';
import { sniffMime } from './file-signature.ts';

const driveId = z.string().regex(/^[A-Za-z0-9_-]{1,256}$/);
const allowedMime = new Set(['application/pdf', 'image/png', 'image/jpeg', 'image/tiff', 'image/gif']);
const checksumFields = { md5: 'md5Checksum', sha1: 'sha1Checksum', sha256: 'sha256Checksum' } as const;
const fields =
  'id,headRevisionId,parents,mimeType,size,trashed,md5Checksum,sha1Checksum,sha256Checksum,capabilities(canDownload)';
const fileSchema = z.object({
  id: driveId,
  headRevisionId: z.string().min(1).max(512).optional(),
  parents: z.array(driveId).optional(),
  mimeType: z.string(),
  size: z
    .string()
    .regex(/^\d{1,20}$/)
    .optional(),
  trashed: z.boolean(),
  capabilities: z.object({ canDownload: z.boolean().optional() }).optional(),
  md5Checksum: z
    .string()
    .regex(/^[0-9a-f]{32}$/i)
    .optional(),
  sha1Checksum: z
    .string()
    .regex(/^[0-9a-f]{40}$/i)
    .optional(),
  sha256Checksum: z
    .string()
    .regex(/^[0-9a-f]{64}$/i)
    .optional(),
});
const folderSchema = z.object({
  id: driveId,
  mimeType: z.literal('application/vnd.google-apps.folder'),
  trashed: z.literal(false),
  driveId: driveId.optional(),
});
const pageSchema = z.object({
  files: z.array(z.unknown()).default([]),
  nextPageToken: z.string().min(1).max(4096).optional(),
  incompleteSearch: z.boolean().optional(),
});
type DriveFile = z.infer<typeof fileSchema>;

export interface GoogleDriveSourceOptions extends GoogleClientOptions {
  readonly folderId: string;
  readonly pageSize?: number;
}

export class GoogleDriveSource implements DocumentSource {
  readonly id: string;
  readonly incrementalScope: string;
  private readonly folderId: string;
  private readonly pageSize: number;
  private readonly google: GoogleClient;

  constructor(id: string, options: GoogleDriveSourceOptions) {
    const { folderId, pageSize = 100 } = options;
    if (!driveId.safeParse(folderId).success || !Number.isInteger(pageSize) || pageSize < 1 || pageSize > 1000) {
      throw new Error('Google Drive requires a folder ID and a page size from 1 to 1000.');
    }
    this.id = id;
    this.folderId = folderId;
    this.incrementalScope = JSON.stringify(['drive', folderId, options.connectionId]);
    this.pageSize = pageSize;
    this.google = new GoogleClient('drive', options);
  }

  private async resolveFolder() {
    const folder = folderSchema.safeParse(
      await this.google.json(`/drive/v3/files/${this.folderId}`, {
        params: new URLSearchParams({ fields: 'id,mimeType,trashed,driveId', supportsAllDrives: 'true' }),
      }),
    );
    if (!folder.success || (this.folderId !== 'root' && folder.data.id !== this.folderId))
      throw new DocumentIssue('source_access_unavailable');
    return folder.data;
  }

  async listPage(continuationToken?: string, limits?: PipelineLimits, modifiedSince?: Date) {
    const folder = await this.resolveFolder();
    const params = new URLSearchParams({
      q:
        `'${folder.id}' in parents and trashed = false` +
        (modifiedSince ? ` and modifiedTime >= '${modifiedSince.toISOString()}'` : ''),
      fields: `nextPageToken,incompleteSearch,files(${fields})`,
      pageSize: String(this.pageSize),
      supportsAllDrives: 'true',
      includeItemsFromAllDrives: 'true',
    });
    if (folder.driveId) {
      params.set('corpora', 'drive');
      params.set('driveId', folder.driveId);
    }
    if (continuationToken) params.set('pageToken', continuationToken);
    const page = pageSchema.safeParse(await this.google.json('/drive/v3/files', { params }));
    if (!page.success) throw new DocumentIssue('source_unavailable');
    if (page.data.incompleteSearch) throw new DocumentIssue('source_retry_pending');

    const revisions: FileRevision[] = [];
    const maxBytes = Math.min(limits?.maxBytes ?? bufferConstants.MAX_LENGTH, bufferConstants.MAX_LENGTH);
    for (const candidate of page.data.files) {
      const file = fileSchema.safeParse(candidate);
      if (!file.success) continue;
      const { id, headRevisionId, trashed, parents, mimeType, size } = file.data;
      if (!trashed && parents?.includes(folder.id) && allowedMime.has(mimeType) && headRevisionId && size) {
        const length = Number(size);
        if (length > 0 && length <= maxBytes) revisions.push({ fileId: id, sourceRevision: headRevisionId });
      }
    }
    return { revisions, continuationToken: page.data.nextPageToken };
  }

  async download(revision: FileRevision, limits: PipelineLimits) {
    if (!driveId.safeParse(revision.fileId).success) throw new DocumentIssue('source_unsafe');
    const path = `/drive/v3/files/${revision.fileId}`;
    const folderId = this.folderId === 'root' ? (await this.resolveFolder()).id : this.folderId;
    const before = await this.metadata(path);
    const length = this.checkRevision(before, revision, limits, folderId);

    const params = new URLSearchParams({ alt: 'media', supportsAllDrives: 'true' });
    const response = await this.google.request(path, { params });
    let bytes;
    try {
      bytes = await readBoundedBody(response, length, 'source_changed');
    } catch (error) {
      if (error instanceof DocumentIssue) throw error;
      throw new DocumentIssue('source_retry_pending');
    }
    if (bytes.byteLength !== length) throw new DocumentIssue('source_changed');

    const after = await this.metadata(path);
    if (this.checkRevision(after, revision, limits, folderId) !== length || after.mimeType !== before.mimeType) {
      throw new DocumentIssue('source_changed');
    }
    for (const [algorithm, field] of Object.entries(checksumFields)) {
      const expected = [before[field], after[field]].filter(checksum => checksum !== undefined);
      if (expected.length) {
        const checksum = createHash(algorithm).update(bytes).digest('hex');
        if (expected.some(value => value.toLowerCase() !== checksum)) throw new DocumentIssue('source_changed');
      }
    }
    if (sniffMime(bytes) !== before.mimeType) throw new DocumentIssue('source_unsupported_mime');
    return { bytes, mimeType: before.mimeType };
  }

  private async metadata(path: string): Promise<DriveFile> {
    const params = new URLSearchParams({ fields, supportsAllDrives: 'true' });
    const file = fileSchema.safeParse(await this.google.json(path, { params }));
    if (!file.success) throw new DocumentIssue('source_unsafe');
    return file.data;
  }

  private checkRevision(file: DriveFile, revision: FileRevision, limits: PipelineLimits, folderId: string): number {
    if (
      file.id !== revision.fileId ||
      file.trashed ||
      !file.parents?.includes(folderId) ||
      file.headRevisionId !== revision.sourceRevision
    ) {
      throw new DocumentIssue('source_changed');
    }
    if (!allowedMime.has(file.mimeType)) throw new DocumentIssue('source_unsupported_mime');
    const length = Number(file.size);
    if (!Number.isSafeInteger(length) || length < 1) throw new DocumentIssue('source_unsafe');
    if (length > limits.maxBytes || length > bufferConstants.MAX_LENGTH) throw new DocumentIssue('source_too_large');
    if (file.capabilities?.canDownload === false) throw new DocumentIssue('source_access_unavailable');
    return length;
  }
}
