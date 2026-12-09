# Connect production monitoring

The receiver accepts signed Sentry and generic deliveries, stores sanitized incident facts, and runs the template's Mastra pre-triage agent asynchronously. A validated `forward` decision persists a pending native handoff. `dismiss` and `await_evidence` remain in incident history. Card delivery and repository investigation are separate work; this intake does not create Factory cards or GitHub issues.

## Configure a connection

Copy [the connection example](observability.example.json) into `observability.config.json` at the template root and set `OBSERVABILITY_CONFIG_PATH=observability.config.json` in `.env`. The file contains trusted routing and secret variable names; signing keys stay in server environment variables. With no configuration path, the runtime starts with no monitoring connections. Restart after editing configuration.

Set the connection organization, provider installation identity, allowed project IDs and application mappings. Every application must belong to the connection organization and an allowed provider project. Map project and service together to the authorized repository, branch, path, language, application type, Factory project, board and remediation policy. Payload repository/board/user hints are discarded. The first trusted destination is pinned to the incident. Admission, replay, claims and completed classifications recheck the current mapping. Removing a mapping holds the incident as `unmapped`; changing its service or destination cannot move it to another repository and yields `routing_changed`. Restore the original mapping or use a new connection identity for an intentional move.

Use a new connection ID when moving organizations, provider types or installations. The persisted organization guard rejects organization reassignment; provider/installation changes hold records as `scope_changed` and revoke pending handoffs. Restarting with a new configuration fences old replicas from authorizing work under their previous configuration. Deploy the same configuration to all replicas; a stale replica returns a retryable error for a new delivery until it is replaced.

Each connection has its own signing key, filters and investigation budget. Generic signing keys must decode to at least 32 bytes, use canonical base64 and differ across connections. The runtime rejects unsupported adapter modes at startup. These adapters currently support `webhook` only; polling and detailed provider reads are unavailable. The capability result reports `unsupported` rather than inventing evidence. `healthCheck()` reports configuration readiness, without claiming remote connectivity.

Policies support enabled signal kinds, environments, services, severity, literal ignored summary text, minimum grouped count, minimum metric samples, minimum current/baseline ratio, cooldown, and a budget per time window. Self-originated observations are suppressed unless explicitly allowed. A budget reservation is committed with a new pre-triage task; retries reuse it. Incidents rejected by a filter remain visible with their eligibility reason. Missing samples or baselines cannot satisfy configured metric thresholds.

## Sentry delivery

Set `SENTRY_CLIENT_SECRET` to the integration client secret. Subscribe the internal integration to issue lifecycle webhooks or configure it as an issue/metric alert action. Send to `POST /webhooks/observability/checkout-sentry`. The receiver verifies the native hexadecimal SHA-256 HMAC in `Sentry-Hook-Signature` against the exact body bytes. It uses `Sentry-Hook-Request-ID` when present and a keyed body identity otherwise. The signed installation UUID and project must match configuration. Sentry does not sign a delivery timestamp in this contract; durable identity deduplication handles replay.

Native `issue`, `event_alert`, `error` and `metric_alert` resources are normalized. Issue lifecycle snapshots preserve cumulative counts separately from distinct event IDs. Issue alert tags may supply `service` and `environment`; absent environment remains `unknown`, which the default production filter excludes. Use the provider's actual service tag/project slug in the mapping. Native metric alerts name projects by slug, so authorize that exact slug and map it separately when it differs from the numeric issue project ID. Multi-project metric alerts are rejected because their repository attribution is ambiguous.

Sentry metric payloads provide the alert aggregate, threshold and time window, but do not guarantee current values, unit, baseline or sample count. Those remain unknown. A filter requiring those values holds the incident locally. Configure Sentry alert subscriptions and environment scoping explicitly; missing facts are not fabricated from alert prose. Stacks, exception bodies, request data, user data, arbitrary metadata, URLs and logs are discarded. Normalized summaries and typed issue/event/alert/release/trace references are retained.

See Sentry's [issue lifecycle](https://docs.sentry.io/integrations/integration-platform/webhooks/issues/), [issue alert](https://docs.sentry.io/integrations/integration-platform/webhooks/issue-alerts/) and [metric alert](https://docs.sentry.io/integrations/integration-platform/webhooks/metric-alerts/) contracts.

## Generic signing and payload

Add a connection with `provider: "generic"`, a trusted installation identity and its own `secretEnv`, for example `CHECKOUT_WEBHOOK_SECRET`. Generate its value as `whsec_` followed by the standard base64 encoding of 32 random bytes. Keep this value on the sender and receiver only.

Use the [Standard Webhooks v1](https://www.standardwebhooks.com/) HMAC format. For the exact UTF-8 request bytes, calculate base64 HMAC-SHA256 using the decoded bytes after `whsec_`, over the concatenation `webhook-id + "." + webhook-timestamp + "." + body`. Send these headers:

- `webhook-id`: stable delivery identity, at most 200 characters; reuse it on delivery retries.
- `webhook-timestamp`: integer Unix seconds within five minutes of the receiver clock. This timestamp is signed.
- `webhook-signature`: `v1,<base64-hmac>`; a space separated list of signatures is accepted for sender rotation.

```json
{
  "installation": "checkout-monitor",
  "signal": {
    "incidentId": "checkout-null-total",
    "occurrenceId": "event-42",
    "countMode": "event",
    "kind": "exception",
    "status": "open",
    "severity": "error",
    "summary": "Checkout fails while calculating the cart total",
    "project": "checkout",
    "service": "checkout",
    "environment": "production",
    "observedAt": "2026-12-09T20:00:00Z",
    "references": [{ "kind": "event", "id": "event-42" }]
  }
}
```

Use stable `incidentId` and `occurrenceId` values. Different deliveries of the same occurrence do not add counts or tasks. `countMode: "snapshot"` with `count` represents a cumulative provider total through `lastSeen`, or `observedAt` when `lastSeen` is absent. Supply `firstSeen` when the covered interval has a known start; otherwise the cumulative total covers all earlier observations. Distinct events outside that interval add to the snapshot baseline. Events inside the interval and replayed totals do not add counts. A newer cumulative total reconciles overlapping events without reducing an already observed count. For example, a total of seven through 10:00 plus a distinct 10:01 event becomes eight; a delayed 09:59 event remains eight. A later total of eight through 10:01 remains eight. Coverage and counters survive restart. Ordinary event updates use stored counters; only a new snapshot reads that incident's indexed occurrence history. Identities are scoped to organization, installation, connection, provider, project and signal kind. Cross-provider records do not merge automatically.

Kinds are `exception`, `runtime_error`, `performance`, `metric`, `availability` and `quality`. Status is `open`, `resolved` or `ignored`. Optional metric facts include `measure`, `unit`, `current`, `baseline`, `threshold`, `sampleCount`, `windowStart` and `windowEnd`; windows must have positive duration. Supply only known values. Detail may accompany the sender's input, but only the allowlisted normalized fields enter storage and the model. There is no generic private-evidence retrieval endpoint.

Project, service and environment must be compact identifiers using letters, digits, dots, underscores, colons, slashes or hyphens, beginning with a letter or digit. Metric measures must be names such as `p95` or aggregates such as `p95(transaction.duration)`; units must be tokens such as `ms`, `%` or `bytes/s`. Freeform or credential-bearing values in these fields are rejected. Incident, occurrence, reference and release IDs with unsafe syntax, URLs, email addresses or recognized credentials become stable `opaque:<sha256>` identifiers. They remain correlatable but cannot be used to retrieve the original provider value. Send actual provider IDs rather than private detail in these fields.

Provider summaries and agent-generated text redact recognized credentials, bearer tokens, email addresses and URLs. When a credential assignment is detected, its value and the remaining text are discarded, including quoted or nested structures. Keep the symptom before any such detail and keep all private evidence at the provider.

## Authentication and acknowledgements

Only the exact provider POST receiver bypasses the operator session; it requires provider authentication. Both adapters enforce a 1 MiB body limit while streaming, before signature verification and decoding. Invalid authentication returns 401, invalid installation/project scope returns 403, invalid payload returns 400, oversized input returns 413 and unknown/disabled connections return 404. These requests leave no receipt or work.

A 202 means a receipt is durable, or the delivery/occurrence is already known. It does not mean the model completed or an investigation started. Storage failure returns 503 with `Retry-After: 5`; resend the same delivery identity after recovery. The receipt transaction contains deduplication, count/state update, filtering, budget reservation and eligible work. No model call extends the receipt transaction or acknowledgement latency.

## Inspect, pause and recover

Authenticated organization administrators can inspect `GET /observability/connections/<id>`. It returns capabilities, normalized incidents, receipts, occurrences, pre-triage tasks and pending handoffs. `GET /observability/connections/<id>/evidence` is a capability probe and reports `unsupported` for these webhook-only adapters. Local calls use the exact configured loopback origin; writes need its `Origin` header. Hosted calls require the platform's authenticated organization administrator session.

Use `POST /observability/connections/<id>/pause` to retain incoming receipts while stopping new claims. Pause revokes pending handoffs and makes outstanding claims obsolete. Use `/resume` after correcting configuration, and `/replay` to retry exhausted tasks and reconsider held incidents through their existing identity. Configuration edits require restart. Resume does not reset the budget or bypass filters/cooldown. A superseded model response cannot restore a revoked handoff.

Model failures, invalid/blank structured output and timeouts never forward by default. Tasks retain a sanitized reason, retry with bounded exponential delay and become `exhausted` at the configured attempt limit. Correct credentials/model configuration, resume if needed, then replay. Task leases and claim tokens survive process replacement; an expired or superseded result cannot write a decision. The current evidence version must match before a decision and native handoff commit together.

A newer material symptom, status, release, origin, metric or non-event evidence reference increments the evidence version; repeated counts can reuse the current decision. Eligibility or routing changes also invalidate the previous decision, revoke pending handoffs and obsolete outstanding tasks. Operator replay rechecks these boundaries against the active configuration. Older provider observations cannot regress current state. Conflicting facts with the same timestamp set `reconciliation_required` and suppress handoff until an unambiguously newer observation arrives. Preserve the incident and reconcile at the provider; do not edit database rows to force a decision. Detailed evidence remains subject to provider permissions and retention.

## Verify deterministic integration behavior

Run `npm run test:intake` with `F2_TEST_POSTGRES_URL` attached to a dedicated local PostgreSQL database. Its pretest builds the normal runtime. The same six acceptance journeys and additional authorization, privacy and cumulative-count regression journeys run through HTTP against persistent LibSQL and PostgreSQL. The harness temporarily renames the receipt table to prove retryable persistence failure, then restores it. Never point this test at a shared or production database. The real Mastra agent uses a loopback OpenAI-compatible model fixture; these tests prove transport, validation and recovery, and do not measure a funded model's classification quality. Keep live model/provider quality evidence separate.
