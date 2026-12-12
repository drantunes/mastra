export type DocumentIssueCode =
  | 'source_unavailable'
  | 'source_unsafe'
  | 'source_changed'
  | 'source_too_large'
  | 'source_unsupported_mime'
  | 'provider_upload_failed'
  | 'provider_rejected'
  | 'provider_invalid_response'
  | 'provider_outcome_unknown'
  | 'pipeline_unavailable'
  | 'workflow_ended'
  | 'stale_dispatch'
  | 'storage_unavailable';

export class DocumentIssue extends Error {
  readonly code: DocumentIssueCode;

  constructor(code: DocumentIssueCode) {
    super(code);
    this.code = code;
    this.name = 'DocumentIssue';
  }
}
