import type { ZodType } from 'zod';

export type JsonValue = null | boolean | number | string | readonly JsonValue[] | JsonObject;

export interface JsonObject {
  readonly [key: string]: JsonValue;
}

export interface DocumentType {
  readonly id: string;
  readonly version: string;
  readonly schema: ZodType;
  readonly extractionSchema?: JsonObject;
  /** JSON Pointers an operator may correct in addition to the currently flagged fields. */
  readonly reviewablePaths?: readonly string[];
}

export interface FileRevision {
  readonly fileId: string;
  readonly sourceRevision: string;
}

export interface DocumentContent {
  readonly bytes: Uint8Array;
  readonly mimeType: string;
}

export interface PipelineLimits {
  readonly maxBytes: number;
  readonly maxConcurrentRuns: number;
}

export interface DocumentSource {
  readonly id: string;
  /** Stable scope for sources supporting incremental listing by modification time. */
  readonly incrementalScope?: string;
  listPage(
    continuationToken?: string,
    limits?: PipelineLimits,
    modifiedSince?: Date,
  ): Promise<{
    readonly revisions: readonly FileRevision[];
    readonly continuationToken?: string;
  }>;
  download(revision: FileRevision, limits: PipelineLimits): Promise<DocumentContent>;
}

export interface FieldEvidence {
  readonly page: number;
  readonly originalPage?: number;
  readonly bounds?: { readonly x: number; readonly y: number; readonly width: number; readonly height: number };
  readonly text?: string;
  /** Selected surrounding evidence. The citation coordinates apply to text. */
  readonly context?: string;
  readonly confidence?: { readonly label?: string; readonly score: number | null };
}

export type DocumentEvidence = Readonly<Record<string, readonly FieldEvidence[]>>;

export interface ExtractionResult {
  readonly values: JsonObject;
  readonly evidence: DocumentEvidence;
  readonly providerJobId?: string;
  readonly usage?: { readonly pages?: number; readonly credits?: number };
}

export interface ExtractionExecution {
  readonly signal?: AbortSignal;
  /** Save a provider job reference as soon as it is available, before decoding the result. */
  recordJobId(jobId: string): Promise<void>;
}

export interface ExtractionProvider {
  readonly id: string;
  /** Return safe descriptions of unsupported schema constraints, with field paths. */
  checkExtractionSchema(schema: JsonObject): readonly string[];
  extract(content: DocumentContent, schema: JsonObject, execution?: ExtractionExecution): Promise<ExtractionResult>;
  retrieve?(jobId: string, signal?: AbortSignal): Promise<ExtractionResult | undefined>;
}

export interface ValidationIssue {
  readonly code: string;
  readonly path: string;
  readonly severity: 'error' | 'warning';
  readonly evidencePaths?: readonly string[];
}

export interface DocumentValidator {
  readonly id: string;
  validate(record: {
    readonly values: JsonObject;
    readonly evidence: DocumentEvidence;
    /** Fields with an authorized correction that has not been superseded. */
    readonly correctedPaths?: readonly string[];
  }): readonly ValidationIssue[];
}

export interface DestinationRecord {
  readonly revisionId: string;
  readonly schemaVersion: string;
  readonly source: FileRevision;
  readonly values: JsonObject;
}

export interface DocumentDestination {
  readonly id: string;
  find(record: DestinationRecord): Promise<string | undefined>;
  /** Publish the same revision idempotently and preserve conflicting destination records. */
  deliver(record: DestinationRecord): Promise<string>;
}

export interface PipelineDefinition {
  readonly id: string;
  readonly enabled: boolean;
  readonly source: string;
  readonly documentType: Pick<DocumentType, 'id' | 'version'>;
  readonly provider: string;
  readonly validators: readonly string[];
  readonly destination: string;
  readonly limits: PipelineLimits;
}

export interface DocumentConfiguration {
  readonly documentTypes: readonly DocumentType[];
  readonly sources: readonly DocumentSource[];
  readonly providers: readonly ExtractionProvider[];
  readonly validators: readonly DocumentValidator[];
  readonly destinations: readonly DocumentDestination[];
  readonly pipelines: readonly PipelineDefinition[];
}

export interface ResolvedPipeline {
  readonly id: string;
  readonly enabled: boolean;
  readonly source: DocumentSource;
  readonly documentType: DocumentType;
  readonly extractionSchema: JsonObject;
  readonly provider: ExtractionProvider;
  readonly validators: readonly DocumentValidator[];
  readonly destination: DocumentDestination;
  readonly limits: PipelineLimits;
}
