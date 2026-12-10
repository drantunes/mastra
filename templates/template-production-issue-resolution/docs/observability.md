# Connect production monitoring

Send signed JSON to `POST /webhooks/observability/<id>`, where `<id>` is your connection ID. A `202` confirms receipt. The pre-triage agent reviews eligible incidents in the background.

## Configure a connection

1. Run `npm run setup`, then set `SENTRY_PROJECT_ID`, `SENTRY_INSTALLATION_ID`, `SENTRY_CLIENT_SECRET` and `APPLICATION_REPOSITORY` in `.env`. Set `FACTORY_PROJECT_ID` to your Factory project and `FACTORY_ORG_ID` to its organization (`local` for local development). A blank Sentry project leaves monitoring disconnected so you can create the Factory project first.
2. Open [`src/configs/observability.ts`](../src/configs/observability.ts). It is the configuration used at boot. One shared `application` supplies project, repository, branch, language/type and Factory routing. The Sentry connection reuses it. Its default ID is `checkout-sentry`, with service `checkout`, branch `main`, language `TypeScript` and application type `web`. Use `APPLICATION.SERVICE`, `APPLICATION.BRANCH`, `APPLICATION.LANGUAGE` and `APPLICATION.APPLICATION_TYPE` in `.env` to change these values.
3. Keep credential values in `.env` or deployment secrets. The editable mapping contains only the variable names (`SENTRY_CLIENT_SECRET` and `SENTRY_AUTH_TOKEN`). The secret values do not enter connection diagnostics.
4. Restart after changing configuration. Filtered incidents remain visible with the reason they were held.

### Defaults and environment overrides

Operational defaults and validation live in [`src/core/observability.ts`](../src/core/observability.ts). Omit these settings from the editable configuration to use them. Environment overrides use the group and uppercase field name, with a dot between them:

```dotenv
POLICY.ENVIRONMENTS=production,staging
POLICY.SEVERITIES=warning,error,fatal
POLICY.MINIMUM_COUNT=3
POLICY.ALLOW_SELF_OBSERVATION=false
POLLING.INTERVAL=5
```

The actual default environment is `production`; default severities are `warning`, `error`, `fatal`. Arrays accept comma-separated strings or JSON string arrays. Use `[]` for an empty list. Booleans accept `true` or `false`; numeric fields require numbers. Poll intervals accept fractional minutes from `0.5` through `1440`, or `minute`, `hour`, `day`. Blank values keep the default. Numeric-looking IDs remain strings. Node's native `.env` loader supports these dotted keys and preserves values already injected by the deployment environment.

Precedence is: explicit settings on an individual connection/application, then dotted environment overrides, then schema defaults. The shipped Sentry/application mapping reads its visible identity defaults through `environmentString`, so those defaults can also be changed through `.env`. `FACTORY_ORG_ID` is shared with the application's connection; `FACTORY_PROJECT_ID` and `APPLICATION_REPOSITORY` bind the trusted destination. Explicit `false`, `0` and `[]` are preserved.

| Group         | Available settings                                                                                                                                                                        |
| ------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `APPLICATION` | `SERVICE`, `ORG_ID`, `USER_ID`, `BRANCH`, `PATH`, `LANGUAGE`, `APPLICATION_TYPE`, `BOARD`, `REMEDIATION`                                                                                  |
| `CONNECTION`  | `ID`, `SECRET_ENV`, `ENABLED`, `MODE`, `SIGNALS`                                                                                                                                          |
| `POLICY`      | `ENVIRONMENTS`, `SERVICES`, `SEVERITIES`, `IGNORE`, `MINIMUM_COUNT`, `MINIMUM_SAMPLES`, `MINIMUM_REGRESSION_RATIO`, `COOLDOWN_MS`, `BUDGET`, `BUDGET_WINDOW_MS`, `ALLOW_SELF_OBSERVATION` |
| `POLLING`     | `ORIGIN`, `TOKEN_ENV`, `QUOTA_IDENTITY`, `INTERVAL`, `LOOKBACK_MS`, `OVERLAP_MS`, `PAGE_SIZE`, `TIMEOUT_MS`, `LEASE_MS`                                                                   |
| `PRETRIAGE`   | `MODEL`, `ENDPOINT`, `TIMEOUT_MS`, `LEASE_MS`, `RETRY_MS`, `MAX_ATTEMPTS`, `INTERVAL_MS`                                                                                                  |

[`.env.example`](../.env.example) shows the essential setup and a few optional overrides. Lease durations must exceed their corresponding timeouts, and polling overlap must be shorter than lookback. The schema rejects invalid settings before monitoring storage initializes.

### Multiple connections

Add entries with `connections.push(...)` in the editable TS file, reusing the shared application when appropriate. Put independent providers after the conditional Sentry block; a blank `SENTRY_PROJECT_ID` disables only the Sentry entry. Give every connection its own ID, installation, allowed projects and signing-key variable. Set `policy` or `polling` directly on a connection to override shared environment defaults. For example, a second Sentry connection can reuse the application while using `id: 'checkout-staging'`, `secretEnv: 'STAGING_CLIENT_SECRET'` and `policy: { environments: ['staging'] }`. Separate services or repositories get separate application mappings. Add a generic sender in the same array with its own explicit identity and signing key. Sentry identity defaults do not apply to other providers.

The old JSON loader is available only when you explicitly set `OBSERVABILITY_CONFIG_PATH`. It replaces the TS connection list; shared environment defaults still apply to omitted settings. Required identities and mappings are still validated for legacy and custom providers.

An incident keeps its original destination. If it shows `unmapped` or `routing_changed`, check the project and service mapping. Restore the original mapping to retry. Use a new connection ID when moving to another organization, installation, provider or destination.

## Sentry

Set `SENTRY_CLIENT_SECRET` to your integration client secret. Configure an issue webhook or alert action to send to the receiver. The example uses `/webhooks/observability/checkout-sentry`. The receiver checks `Sentry-Hook-Signature` against the exact body bytes and verifies the installation UUID and project.

- **Issues and errors.** Map the project ID and the service reported by the event. An absent environment becomes `unknown`, which the default production filter excludes.
- **Metric alerts.** Map the project slug as both project and service. Each alert must identify one project. The receiver keeps the aggregate, threshold and time window. A filter that requires a missing baseline or sample count holds the incident.

Sentry documents the payload for each subscription. [Issues](https://docs.sentry.io/integrations/integration-platform/webhooks/issues/) · [Issue alerts](https://docs.sentry.io/integrations/integration-platform/webhooks/issue-alerts/) · [Metric alerts](https://docs.sentry.io/integrations/integration-platform/webhooks/metric-alerts/)

## Sentry polling

Set `SENTRY_ORGANIZATION` and `SENTRY_AUTH_TOKEN` in `.env`, then set `CONNECTION.MODE=poll` or `CONNECTION.MODE=both`. The editable Sentry connection supplies its polling mapping. Existing webhook configurations need no polling settings. A poll-only connection does not accept webhooks or need a signing secret value. Keep its installation ID for durable connection identity. Set the bearer credential in `tokenEnv` on the server, with Sentry issue read permission (`event:read`). Keep `secretEnv` for webhook verification in hybrid mode.

| Setting                    | Behavior                                                                                                                                                                                                                                 |
| -------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `origin`                   | Your Sentry region: `https://sentry.io`, `https://us.sentry.io` or `https://de.sentry.io`.                                                                                                                                               |
| `organization`             | Sentry organization slug or ID.                                                                                                                                                                                                          |
| `interval`                 | Minutes from `0.5` through `1440`, or `minute`, `hour`, `day`.                                                                                                                                                                           |
| `lookbackMs` / `overlapMs` | Bounded initial/catch-up window (default one hour), with overlapping completed windows (default one minute). Overlap must be shorter than lookback.                                                                                      |
| `pageSize`                 | One through 100 issues per page; default 50.                                                                                                                                                                                             |
| `timeoutMs` / `leaseMs`    | Request deadline and ownership lifetime. The lease must exceed the timeout.                                                                                                                                                              |
| `quotaIdentity`            | Optional trusted caller identity for quota sharing across tokens. Without it, all connections on the same regional issues endpoint share throttle deadlines conservatively. Use different values only for independently limited callers. |

Polling calls the organization's issues endpoint with explicit projects, policy environments, a fixed start/end, sort order and `query=` to include open, resolved and ignored issues. Project IDs must match the IDs returned by Sentry. A project slug becomes the default service. Polling currently covers error issue snapshots; performance and metric alerts enter through signed webhooks. Raw provider payloads remain outside durable storage.

Each connection keeps its own schedule. One worker processes a bounded page per turn, then selects the next due connection. Page receipts, incident changes and the next cursor commit together. Repeated snapshots and webhook occurrences share the incident, counts and pre-triage decisions. A cumulative count includes covered event IDs rather than adding them again. Missing environment on a single-environment query inherits that requested environment; multi-environment aggregates remain `unknown` and can be held by policy.

A `429` persists the later of `Retry-After` and `X-Sentry-Rate-Limit-Reset` for the shared caller and endpoint. Other failures back off with bounded jitter without delaying unrelated quotas. An expired cursor restarts the same bounded window and safely replays committed pages. A provider response cannot redirect reads or credentials: only cursor tokens are extracted from pagination links, and requests are rebuilt against the configured origin and scope. [Issue API](https://docs.sentry.io/api/events/list-an-organizations-issues/) · [Pagination](https://docs.sentry.io/api/pagination/) · [Rate limits](https://docs.sentry.io/api/ratelimits/)

## Generic webhook

Add an explicit connection in `src/configs/observability.ts` with `provider: 'generic'`, its own ID, installation, projects, `secretEnv` and application mapping. Give each connection a separate key made from `whsec_` followed by the standard base64 encoding of at least 32 random bytes. Store it on the sender and receiver.

Sign the exact request body using the decoded key. The signed bytes are the UTF-8 prefix `<webhook-id>.<webhook-timestamp>.` followed by the original body bytes. [Standard Webhooks](https://www.standardwebhooks.com/)

| Header              | Value                                                                                                     |
| ------------------- | --------------------------------------------------------------------------------------------------------- |
| `webhook-id`        | Stable delivery ID, up to 200 characters. Reuse it on retries.                                            |
| `webhook-timestamp` | Unix time in seconds, within five minutes of the receiver clock.                                          |
| `webhook-signature` | `v1,` followed by the base64 HMAC-SHA256 signature. During key rotation, separate signatures with spaces. |

Example request body for a connection that maps the `checkout` service:

```json
{
  "installation": "checkout-monitor",
  "signal": {
    "incidentId": "checkout-null-total",
    "occurrenceId": "event-42",
    "kind": "exception",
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

- **Identity.** Reuse `incidentId` for the same issue and `occurrenceId` for the same event. A repeated occurrence counts once.
- **Counts.** For a cumulative total, send `countMode: "snapshot"`, `count` and the covered interval. The end defaults to `observedAt` if you omit `lastSeen`. Without `firstSeen`, the total covers all earlier events. A total of seven through 10:00 plus a new 10:01 event gives eight. A delayed 09:59 event leaves it at eight.
- **Signal types.** Use `exception`, `runtime_error`, `performance`, `metric`, `availability` or `quality`. Status defaults to `open` and also accepts `resolved` or `ignored`.
- **Metrics.** Include a measure and a time window with `windowStart < windowEnd`. Supply the unit, current value, baseline, threshold or sample count when known.
- **Privacy.** Send a short symptom and provider IDs. Keep stacks, logs and personal details at the provider. The receiver redacts recognized credentials in summaries and hashes unsafe reference IDs. Use compact project, service and environment identifiers. [Field definitions](../src/extensions/observability/contracts.ts)

## Responses

| HTTP      | Meaning and next action                                                                                                    |
| --------- | -------------------------------------------------------------------------------------------------------------------------- |
| 202       | The receipt is stored or the occurrence is already known. Check the connection history for the decision.                   |
| 400 / 413 | Fix the payload or reduce it to 1 MiB or less.                                                                             |
| 401 / 403 | For 401, check the signature and, for generic senders, the timestamp. For 403, check the installation and allowed project. |
| 404       | Check the connection ID and whether the connection is enabled.                                                             |
| 503       | Retry the same delivery after the interval in `Retry-After`.                                                               |

## Inspect and recover

As an organization administrator, open `GET /observability/connections/<id>` to inspect receipts, incident history, tasks and pending handoffs. A `forward` decision queues a handoff. For `dismiss` or `await_evidence`, read the reason in the incident history. Sentry supports webhook, poll and hybrid connections; generic senders support webhooks. Detailed evidence retrieval remains `unsupported`.

For maintenance, send these requests under `/observability/connections/<id>`. Local writes require the configured loopback `Origin` header.

1. `POST /pause` keeps receiving events, stops new claims and revokes pending handoffs.
2. Correct the connection or model settings. Restart after configuration edits.
3. `POST /resume` restarts processing. `POST /replay` retries exhausted tasks and rechecks held incidents against the current policy.

If a task is `exhausted`, check the model credentials and error reason before replaying. If an incident shows `reconciliation_required`, conflicting updates with the same timestamp held the handoff. A subsequent authoritative poll can reconcile them; webhook-only connections need a newer provider observation. A poll cannot overwrite a conflicting webhook admitted after its request was claimed.

The diagnostic response includes `polling`: next due time, cursor, fixed window, completed watermark, backlog, pages, retry deadline, shared quota deadline, provider health, lease owner/expiry and lag in milliseconds (unknown until a window completes). Pause stops new claims and fences in-flight pages; resume is observed within one second. Shutdown aborts the current read and releases its claim. After a crash, the successor waits for lease expiry.

## Test locally

Run `npm run test:unit` for typed environment overrides, per-connection precedence, legacy validation and actual native `.env` loading, including dotted keys.

Set `F2_TEST_POSTGRES_URL` to a dedicated test database and run `npm run test:intake`. The suite builds the server and tests both file-backed LibSQL and PostgreSQL with a local model endpoint. It temporarily renames the receipt table to simulate a storage failure.

Set `F3_TEST_POSTGRES_URL` (or `F2_TEST_POSTGRES_URL`) to a dedicated PostgreSQL database and run `npm run test:polling`. It tests both named polling journeys on persistent LibSQL and PostgreSQL, using the real server and Mastra pre-triage agent with local HTTPS Sentry and HTTP model endpoints. It requires local `openssl` to create a temporary test certificate. Test credentials and certificates are generated or fixture-only; no Sentry account is contacted. Live Sentry and hosted deployment validation remain separate.
