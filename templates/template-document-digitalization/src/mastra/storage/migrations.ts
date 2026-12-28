import type { RegistryDatabase } from './sql.ts';

const migrations = [
  [
    `CREATE TABLE document_revisions (
      id TEXT PRIMARY KEY NOT NULL,
      pipeline_id TEXT NOT NULL,
      source_id TEXT NOT NULL,
      file_id TEXT NOT NULL,
      source_revision TEXT NOT NULL,
      schema_version TEXT NOT NULL,
      run_id TEXT NOT NULL UNIQUE,
      owner_token TEXT NOT NULL,
      lease_expires_at TEXT NOT NULL,
      attempts INTEGER NOT NULL CHECK (attempts > 0),
      status TEXT NOT NULL,
      UNIQUE (pipeline_id, source_id, file_id, source_revision, schema_version)
    )`,
    `CREATE TABLE document_extraction_attempts (
      revision_id TEXT NOT NULL REFERENCES document_revisions(id),
      attempt INTEGER NOT NULL CHECK (attempt > 0),
      provider_id TEXT NOT NULL,
      provider_job_id TEXT,
      status TEXT NOT NULL,
      values_json TEXT,
      evidence_json TEXT,
      PRIMARY KEY (revision_id, attempt)
    )`,
    `CREATE TABLE document_review_decisions (
      revision_id TEXT NOT NULL REFERENCES document_revisions(id),
      review_version INTEGER NOT NULL,
      reviewer_id TEXT NOT NULL,
      action TEXT NOT NULL,
      corrections_json TEXT,
      decided_at TEXT NOT NULL,
      PRIMARY KEY (revision_id, review_version)
    )`,
    `CREATE TABLE document_delivery_receipts (
      revision_id TEXT NOT NULL REFERENCES document_revisions(id),
      destination_id TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('pending', 'confirmed')),
      attempts INTEGER NOT NULL CHECK (attempts > 0),
      destination_reference TEXT,
      PRIMARY KEY (revision_id, destination_id)
    )`,
  ],
  [
    'ALTER TABLE document_revisions ADD COLUMN lease_version INTEGER NOT NULL DEFAULT 1',
    'ALTER TABLE document_revisions ADD COLUMN worker_version INTEGER NOT NULL DEFAULT 0',
    'ALTER TABLE document_revisions ADD COLUMN holds_capacity INTEGER NOT NULL DEFAULT 1',
    'ALTER TABLE document_revisions ADD COLUMN canonical_revision_id TEXT REFERENCES document_revisions(id)',
    'ALTER TABLE document_revisions ADD COLUMN issue_code TEXT',
    'ALTER TABLE document_extraction_attempts ADD COLUMN usage_json TEXT',
    `CREATE TABLE document_content_claims (
      pipeline_id TEXT NOT NULL,
      schema_version TEXT NOT NULL,
      content_hash TEXT NOT NULL,
      revision_id TEXT NOT NULL UNIQUE REFERENCES document_revisions(id),
      PRIMARY KEY (pipeline_id, schema_version, content_hash)
    )`,
    'CREATE INDEX document_revision_dispatch ON document_revisions (pipeline_id, status, lease_expires_at)',
  ],
  [
    'ALTER TABLE document_revisions ADD COLUMN review_enabled INTEGER NOT NULL DEFAULT 0',
    'ALTER TABLE document_review_decisions ADD COLUMN issue_code TEXT',
    `CREATE TABLE document_review_records (
      revision_id TEXT PRIMARY KEY NOT NULL REFERENCES document_revisions(id),
      review_version INTEGER NOT NULL CHECK (review_version >= 0),
      values_json TEXT NOT NULL,
      issues_json TEXT NOT NULL,
      destination_id TEXT
    )`,
    `CREATE TABLE document_staged_decisions (
      id TEXT PRIMARY KEY NOT NULL,
      revision_id TEXT NOT NULL UNIQUE REFERENCES document_revisions(id),
      run_id TEXT NOT NULL,
      review_version INTEGER NOT NULL,
      reviewer_id TEXT NOT NULL,
      action TEXT NOT NULL,
      corrections_json TEXT,
      decided_at TEXT NOT NULL
    )`,
  ],
  [
    'ALTER TABLE document_revisions ADD COLUMN source_retry_priority INTEGER NOT NULL DEFAULT 0',
    `CREATE UNIQUE INDEX document_source_retry_turn ON document_revisions (pipeline_id, source_id, schema_version)
     WHERE source_retry_priority = 1 AND status = 'processing' AND holds_capacity = 0`,
    `CREATE TABLE document_sheet_rows (
      revision_id TEXT NOT NULL,
      destination_id TEXT NOT NULL,
      spreadsheet_id TEXT NOT NULL,
      sheet_id INTEGER NOT NULL CHECK (sheet_id >= 0),
      row_number INTEGER NOT NULL CHECK (row_number >= 2),
      values_sha256 TEXT NOT NULL,
      PRIMARY KEY (revision_id, destination_id),
      FOREIGN KEY (revision_id, destination_id) REFERENCES document_delivery_receipts(revision_id, destination_id),
      UNIQUE (spreadsheet_id, sheet_id, row_number),
      UNIQUE (spreadsheet_id, sheet_id, revision_id)
    )`,
    `CREATE TABLE document_sheet_writer_leases (
      spreadsheet_id TEXT NOT NULL,
      sheet_id INTEGER NOT NULL CHECK (sheet_id >= 0),
      owner_token TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      PRIMARY KEY (spreadsheet_id, sheet_id)
    )`,
  ],
  [
    `CREATE INDEX document_revision_live_capacity ON document_revisions (pipeline_id)
     WHERE holds_capacity = 1 AND status <> 'discovered'`,
  ],
  [
    `CREATE TABLE document_scan_checkpoints (
      scope TEXT PRIMARY KEY NOT NULL,
      last_scan TEXT NOT NULL,
      last_full_scan TEXT NOT NULL
    )`,
  ],
];

export async function migrateRegistry(database: RegistryDatabase): Promise<void> {
  await database.migrate(async tx => {
    await tx.query(`CREATE TABLE IF NOT EXISTS document_registry_migrations (
      version INTEGER PRIMARY KEY NOT NULL
    )`);

    const applied = await tx.query<{ version: number }>(
      'SELECT version FROM document_registry_migrations ORDER BY version',
    );
    if (applied.length > migrations.length || applied.some(({ version }, index) => version !== index + 1)) {
      throw new Error('Unsupported document registry migration history.');
    }

    for (let index = applied.length; index < migrations.length; index++) {
      for (const statement of migrations[index]!) await tx.query(statement);
      await tx.query('INSERT INTO document_registry_migrations (version) VALUES ($1)', [index + 1]);
    }
  });
}
