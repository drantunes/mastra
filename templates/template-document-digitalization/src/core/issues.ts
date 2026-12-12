export const deferredSourceIssueCodes = ['source_access_unavailable', 'source_retry_pending'] as const;
export type DeferredSourceIssueCode = (typeof deferredSourceIssueCodes)[number];

export function isDeferredSourceIssue(code: DocumentIssueCode): code is DeferredSourceIssueCode {
  return deferredSourceIssueCodes.some(issue => issue === code);
}

export type DocumentIssueCode =
  | 'source_unavailable'
  | DeferredSourceIssueCode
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
  | 'workflow_reconciliation_required'
  | 'stale_dispatch'
  | 'storage_unavailable'
  | 'validation_unavailable'
  | 'destination_unavailable'
  | 'destination_conflict';

export class DocumentIssue extends Error {
  readonly code: DocumentIssueCode;

  constructor(code: DocumentIssueCode) {
    super(code);
    this.code = code;
    this.name = 'DocumentIssue';
  }
}
