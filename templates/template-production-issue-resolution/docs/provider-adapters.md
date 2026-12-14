# Add an observability provider

Providers normalize monitoring observations into the same authenticated intake, incident history, pre-triage and native Factory handoff. Start with the bundled [`generic` adapter](../src/extensions/observability/providers/generic.ts) when your sender can use its envelope and signature. Write another adapter only for provider-specific authentication or payloads.

## Connect the generic sender

Add this connection after the conditional Sentry block in [`src/configs/observability.ts`](../src/configs/observability.ts), inside `observabilityConfiguration`. The existing `application` object supplies trusted repository and Factory routing:

```ts
connections.push({
  id: 'checkout-generic',
  provider: 'generic',
  orgId: application.orgId,
  installation: 'checkout-monitor',
  projects: ['checkout'],
  secretEnv: 'CHECKOUT_WEBHOOK_SECRET',
  applications: [{ ...application, project: 'checkout', service: 'checkout' }],
});
```

The explicit `service: 'checkout'` matches the payload below, including when the integrated guide sets shared `APPLICATION.SERVICE` to a different Sentry project slug. Reuse the trusted repository and Factory routing, but select this sender's project/service pair explicitly.

Set `CHECKOUT_WEBHOOK_SECRET` server-side to `whsec_` followed by a base64-encoded random signing key. Restart. Send the following JSON to `POST /webhooks/observability/checkout-generic`, using a fresh occurrence and delivery ID for each new observation:

```json
{
  "installation": "checkout-monitor",
  "signal": {
    "incidentId": "checkout-summary-error",
    "occurrenceId": "event-001",
    "kind": "runtime_error",
    "severity": "error",
    "summary": "Shopping-list item summary failed",
    "project": "checkout",
    "service": "checkout",
    "environment": "production",
    "observedAt": "2026-12-10T12:00:00Z",
    "references": [{ "kind": "event", "id": "event-001" }]
  }
}
```

Replace the timestamp with the actual observation time. Header `webhook-id` is the stable delivery ID; `webhook-timestamp` is the current Unix time in seconds. Compute HMAC-SHA256 over the exact bytes of `<webhook-id>.<webhook-timestamp>.<body>`, using the base64-decoded portion after `whsec_`. Send `webhook-signature: v1,<base64 digest>`. Requests outside the five-minute timestamp window fail. Retrying a receipt must preserve its delivery identity and body; a new occurrence keeps the incident ID and changes the occurrence ID. The provider returns `unsupported` for on-demand evidence, so findings must retain that limitation.

A `202` acknowledges a durable receipt, not an investigation result. As an organization administrator, read `GET /observability/connections/checkout-generic` for capabilities and connection status, then `/collections/incidents` for decisions and metrics. Follow `nextCursor` for further sanitized records. Resend the same delivery and verify it counts once. A persisted `forward` decision must bind to a native work item in the mapped Factory project. Record that relationship for the [live extension journey](operator-guide.md#capture-duplicate-transport-another-provider-and-an-outage).

## Implement a provider-specific adapter

Create a cohesive module under `src/extensions/observability/providers/`, implement [`ProviderAdapter`](../src/extensions/observability/contracts.ts) and add it to the default list in [`providerRegistry`](../src/extensions/observability/providers/index.ts). Use the [Sentry implementation](../src/extensions/observability/providers/sentry.ts) for provider-specific webhook/poll normalization.

- Give the adapter a unique `id` and declare `webhook`, `polling` and `evidence` capabilities accurately. Implement `healthCheck` and report unsupported evidence explicitly.
- `verifyWebhook(bytes, headers, secret, now)` authenticates the original bytes and returns a stable delivery ID. Verify before parsing; use constant-time signature comparison and bound timestamp/replay semantics appropriate to the provider.
- `normalizeWebhook(payload, headers)` validates the envelope and returns `{ installation, signal }`. Parse through `signalSchema` and redact through `safeSignal`. Keep provider IDs in typed references. Never retain raw stacks, logs, request/user data or credentials in durable summaries.
- Installation, provider project and application mapping are separate identities. The receiver enforces installation/project scope; the server configuration supplies repository, branch, application path and Factory destination. Provider payloads cannot choose those destinations or authorize a repair.
- Keep schemas and shared configuration defaults in `src/core/observability.ts`; an ordinary webhook adapter and connection should not need core changes. Global dotted overrides fill omitted settings, while explicit per-connection values take precedence. Add provider-specific identities to the editable mapping instead of copying Sentry defaults.

Set `capabilities.evidence` and implement `readEvidence({ kind, incident, settings, signal })` to return `{ status, findings, uncertainty }`. The session supplies the bound normalized signal and read credential and assigns the citation. Use the abort signal for provider requests. The [fixture adapter and session test](../tests/observability-investigation.test.ts) exercise the contract end to end.

## Sentry project slugs

For a hybrid Sentry connection that authorizes numeric project IDs, set `sentryProjectSlugs` on the connection when metric webhooks carry project slugs. For example, `{"checkout":"42"}` maps alerts for `checkout` to project `42`. Use `checkout` as the application service when it matches the normalized alert and issue service.

## Polling adapters

Declare `capabilities.polling: true` and implement `poll(request): Promise<PollPage>`. The request supplies trusted projects, environments, a fixed window, opaque cursor, page limit and abort signal. Return validated, redacted `signals` and an optional `nextCursor`. Never return raw payloads or let a provider link override server scope or credential destination. Distinguish denied, expired, throttled and unavailable reads with `ProviderReadError`; throttling may supply an absolute `retryAt` deadline. Honor cancellation.

The worker owns scheduling, leases and page commits. Use stable occurrence IDs and distinguish individual events from cumulative snapshots. A snapshot ID describes its version/status independently of transport action names. Share the provider normalizer across webhook and polling. Declare the adapter's trusted HTTPS origins in `pollingOrigins`. Startup validates the configured origin against that list. Existing adapters that omit the list retain the original Sentry-region restriction.

## Verify the boundary

Run the shared [intake journeys](../tests/observability-intake.test.ts) through real signed HTTP and persistent storage. Cover invalid authentication, wrong installation/project, bounded payloads, duplicate delivery, restart and stored forward/card links. Keep paid models or unavailable provider APIs at the outer wire boundary of deterministic tests.

For polling, extend the shared [polling journeys](../tests/observability-polling.test.ts). Include provider failure after a committed page, rollback of a partially admitted page, lease takeover, stale writes, throttling and graceful shutdown. For live acceptance, retain the second provider's actual receipt, normalized incident, decision, native card and adapter diff in the external [capture record](capture-record.md). Unit fixtures establish verifier behavior only.

## Provider issue writes

Declare optional `resolve` and `archive` capabilities and implement `readIssue` and `updateIssue` only when the adapter can enforce the connection's organization/project/issue scope. Missing methods or capability flags block the action. `IssueRequest` carries server-owned origin, organization, project, exact issue ID, credential and deadline. Never follow redirects or provider-supplied links with that credential. `IssueMutation` carries the requested state and explicit archive policy. A successful transport response is insufficient: the worker reads the issue back and checks scope and requested state, including archival conditions. Use `ProviderReadError` for denied, invalid, unavailable and throttled responses; only throttling supplies a known retry deadline. An uncertain mutation remains marked as started across restarts and must be reconciled by reading, without blind replay.
