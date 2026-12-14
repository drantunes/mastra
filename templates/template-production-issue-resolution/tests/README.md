# Tests

## Local checks

Run from the template root with Node 24. Use isolated PostgreSQL databases.

| Command                                                     | Setup                                                                                                                                                             |
| ----------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `npm run test:unit`                                         | No external services required.                                                                                                                                    |
| `npm run test:queues`                                       | Tests indexing, migration, rollback, concurrent workers and pagination. Set `QUEUE_TEST_POSTGRES_URL` or `OBSERVABILITY_TEST_POSTGRES_URL` to include PostgreSQL. |
| `npm run test:investigation`, `npm run test:reconciliation` | Set `GOVERNANCE_TEST_POSTGRES_URL` to include PostgreSQL alongside LibSQL.                                                                                        |
| `npm run test:intake`, `npm run test:polling`               | Set `OBSERVABILITY_TEST_POSTGRES_URL`. Intake temporarily renames a table. Polling requires OpenSSL.                                                              |

## Acceptance tests

The [acceptance suite](captured-journeys.acceptance.test.ts) checks whether the events, Factory cards, approvals, commits and pull requests from a live run agree. It reads one JSON file offline. Review the original evidence separately.

### Prepare the live capture record

1. Follow the [operator guide](../docs/operator-guide.md) to investigate an error and a performance issue, review the repairs and reproduce the original error.
2. Set `CONNECTION.MODE=both` and retain the webhook and polling receipts for the same Sentry issue. Verify one incident and one Factory card. If the repair uses another connection, [record a separate scenario](#separate-duplicate-and-repair-journeys).
3. [Connect a second provider](../docs/provider-adapters.md). Keep its configuration diff, receipt, normalized incident, decision and card. For the supplier outage, keep the supplier response, report and unchanged revisions.
4. Assemble the record manually using the [schema](helpers/capture-validation.ts) and [sample structure](fixtures/capture.ts). Remove credentials, raw logs and personal data. Save the UTF-8 JSON file outside the checkout.

### Run the checks

From the template root, set the absolute path to your record and run the suite.

```sh
LIVE_CAPTURE_PATH=/absolute/path/capture.json npm run test:acceptance
```

Run `npm run test:unit` to test the validator with fixtures without a live record.

### Record format

Use `schemaVersion: 1` and ISO timestamps with offsets, for example `2026-12-10T12:00:00Z`. Revisions are full lowercase 40-character Git SHAs. Every `evidence` string points to a retained sanitized source capture or source URL with a precise record locator. Record `repository` as `owner/name` consistently. IDs must come from their respective persisted source, not an invented correlation label; the four local `signals[].id` labels link sections of this index.

| Top-level field      | Required contents                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `capturedAt`         | Time the operator assembled the index.                                                                                                                                                                                                                                                                                                                                                                                                            |
| `destinations`       | `sentryProject`, `factoryOrgId`, `factoryProjectId`, `repository`, `templateRevision`, `appBaselineRevision`.                                                                                                                                                                                                                                                                                                                                     |
| `signals`            | Exactly four records with roles `error`, `performance`, `extension`, `dependency`, one each. See below.                                                                                                                                                                                                                                                                                                                                           |
| `repair`             | Error `signalId`, `workItemId`, `implementationActor`, `evidence`; human `approval`, `regression`, `verification`, independent `review`, `pullRequest`. See below.                                                                                                                                                                                                                                                                                |
| `benchmark`          | Performance `signalId`, `before`, `after`. Each measurement has `revision`, `operation`, `inputs` (JSON object), `unit`, `samples` (at least two individual nonnegative measurements), matching per-sample `outcomes`, `evidence`. Operations, inputs, units and sample counts must match. Revisions match the regression's before/after commits. The after mean must be lower, and every outcome must preserve the authorized successful result. |
| `duplicate`          | `signalId`, optional independent `scenario`, exactly two `deliveries` (one `webhook`, one `poll`), and complete `scopedWorkItemIds` list. Each delivery has `deliveryId`, `provider`, `connection`, `installation`, `project`, `issueId`, `incidentId`, `workItemId`, `evidence`. Both must bind to the selected duplicate scenario and exactly one scoped card. See below for separate journeys.                                                 |
| `extension`          | Extension `signalId`, `changedPaths`, `evidence`. Paths are relative to the template. The allowed diff is adapter, configuration and tests only. An existing adapter may need an empty diff.                                                                                                                                                                                                                                                      |
| `dependency`         | Dependency `signalId`, matching investigation `reportId`, empty `changedPaths`, equal `beforeRevision` and `afterRevision`, `evidence`.                                                                                                                                                                                                                                                                                                           |
| `replay`             | Error `signalId`, `restoredFromRevision` (app baseline), `repairedRevision`, distinct `replayRevision`, `observedAt`, original `provider`, `connection`, `installation`, `project`, `issueId`, `incidentId`, `workItemId`, fresh `occurrenceId`, `retainedInvestigationIds`, `earlierFindings`, `evidence`. Capture the card readback, not just the restore command output.                                                                       |
| `productionRecovery` | `{ "status": "unknown" }` until observed. Then use `status: "observed"`, `observedAt`, repaired `revision`, `evidence`.                                                                                                                                                                                                                                                                                                                           |

### Signals

Each signal contains `id`, `role`, `provider`, `connection`, `installation`, `project`, `issueId`, `occurrenceId`, `observedAt`, `incidentId`, `factoryOrgId`, `factoryProjectId`, `repository`, `workItemId`, `evidence`, plus:

- `decision`: persisted `id`, `disposition: "forward"`, `reason`, matching `incidentId`, `evidence`.
- `investigation`: persisted `id`, matching `incidentId` and `workItemId`, `classification`, `findings`, nonempty `citations`, `evidence`. The error is `confirmed_defect`; performance can be `performance_regression` or a substantiated `confirmed_defect`; dependency is `external_dependency`. Preserve the native classification. The extension uses the appropriate one of these classifications.

### Performance diagnosis and repair

The performance signal must have normalized `kind: "performance"` (or `"metric"`), not an unrelated exception. Add `measurement` with a positive `current` duration, `unit`, integer `workload`, `observedAt`, `citation` and `evidence`. Its timestamp matches the signal and its citation must be a bound `:summary` or `:metrics` reference retained in that investigation. A single measured request is not a population p95 or evidence of a temporal regression.

Add `investigation.repositoryDiagnosis` with a `finding` excerpt present in the actual investigation, nonempty `citations` to the trusted repository that are also retained in the report, and `evidence`. These observations and repository findings substantiate an actionable `confirmed_defect` without changing it to `performance_regression`. Both classifications require this evidence; a label alone is insufficient.

Add top-level `performanceRepair` with its performance `signalId`, `workItemId`, human `approval` and `regression` in the same shapes as the error repair, `reviewedRevision`, `pullRequestUrl` and `evidence`. Approval belongs to the performance card and investigation and precedes final verification. The red/green regression runs must identify the faulty baseline and the exact verified, reviewed PR revision containing the performance change. The error and performance referrals must have distinct provider occurrences, native incident IDs, work-item IDs, forward-decision IDs, investigation IDs and approval IDs. The two repairs can share one reviewed PR and SHA, but cannot borrow each other's approval or report.

Set `performanceRepair.expectedOutcome` to the authorized JSON `result`, `status: "ok"` and `evidence`. Record one outcome per sample. Both runs must match the observed operation, inputs, workload and unit. Preserve all samples, including failures. A successful repair lowers the mean while returning the expected result every time.

Record any manual verification, review or publication separately from the Factory run.

### Replay

Set `replay.faultRegion.path` to the repository-relative file path from the error investigation's `repository:<owner/name>:<blob-sha>:<path>` citation. Include that citation in the report and record the SHA-256 digest of the faulty region at each revision. Capture the Git readbacks for `baselineSha256`, `repairedSha256` and `replaySha256` under `faultRegion.evidence`. For each digest, read both markers and the text between them, join the lines with LF and omit any newline after the closing marker. The replay digest must match the faulty baseline and differ from the repair. A new replay commit can include unrelated changes outside that region.

### Separate duplicate and repair journeys

The duplicate-delivery journey can retain the original report-only Sentry connection and its card while the separately authorized repair journey uses a fresh direct-policy connection and its own card. These are independent scoped scenarios, even when the Sentry issue and target repository are the same. Do not repoint the pre-existing Sentry integration to obtain repair evidence.

When the same card covers both checks, set `duplicate.signalId` to the error signal's ID and omit `duplicate.scenario`.

For a separate report-only card, add `duplicate.scenario` with the signal fields except `role`. Use `provider: "sentry"` and `remediation: "report-only"`. Keep the same destinations but use this card's own connection, incident, decision and investigation. Set `duplicate.signalId` to the scenario ID.

Both deliveries must match the selected issue, connection and card. Confirm that `scopedWorkItemIds` contains only that card. Keep the repair and replay tied to the original error signal.

### Repair

- `approval`: durable action/decision `id`, human `actor`, matching `workItemId` and `investigationId`, `approvedAt`, `evidence`.
- `regression`: fixed `command`, `before` and `after`, each with `revision`, `exitCode`, `evidence`. The faulty run exits 1 through 255; the repaired run exits 0. Keep the assertion output showing the intended failure in its source capture.
- `verification`: repaired `revision`, `exitCode: 0`, `verifiedAt`, `evidence`.
- `review`: independent `actor` (different from `implementationActor`), repaired `revision`, `verdict: "approve"`, `reviewedAt`, `evidence`.
- `pullRequest`: GitHub `url`, target `repository`, repaired `headRevision`, original `workItemId`, original Sentry `issueId`, `evidence`.

Approval precedes verification, which precedes review. Replay follows verification and the original occurrence. These checks reject mismatched records; they do not prove the truth of operator-entered fields. Preserve source captures for independent inspection, and never convert the example capture into a claimed live run.
