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
| `APPLICATION` | `SERVICE`, `ORG_ID`, `USER_ID`, `BRANCH`, `PATH`, `LANGUAGE`, `APPLICATION_TYPE`, `BOARD`, `REMEDIATION`, `ISSUE_CREATION_AUTHORIZED`                                                     |
| `CONNECTION`  | `ID`, `SECRET_ENV`, `ENABLED`, `MODE`, `SIGNALS`                                                                                                                                          |
| `POLICY`      | `ENVIRONMENTS`, `SERVICES`, `SEVERITIES`, `IGNORE`, `MINIMUM_COUNT`, `MINIMUM_SAMPLES`, `MINIMUM_REGRESSION_RATIO`, `COOLDOWN_MS`, `BUDGET`, `BUDGET_WINDOW_MS`, `ALLOW_SELF_OBSERVATION` |
| `POLLING`     | `ORIGIN`, `TOKEN_ENV`, `QUOTA_IDENTITY`, `INTERVAL`, `LOOKBACK_MS`, `OVERLAP_MS`, `PAGE_SIZE`, `TIMEOUT_MS`, `LEASE_MS`                                                                   |
| `PRETRIAGE`   | `MODEL`, `FALLBACK_MODEL`, `ENDPOINT`, `TIMEOUT_MS`, `LEASE_MS`, `RETRY_MS`, `MAX_ATTEMPTS`, `INTERVAL_MS`                                                                                |

[`.env.example`](../.env.example) shows the essential setup and a few optional overrides. Lease durations must exceed their corresponding timeouts, and polling overlap must be shorter than lookback. The schema rejects invalid settings before monitoring storage initializes.

Pre-triage uses `openai/gpt-6.2-sol` first and `openai/gpt-6-luna` as its fallback. Both use the configured OpenAI credential and share the task's timeout. Override either model, or set `pretriage.fallbackModel` to `null` in the TypeScript configuration to use a single model.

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

Set `SENTRY_ORGANIZATION` and `SENTRY_AUTH_TOKEN` in `.env`, then set `CONNECTION.MODE=poll` or `CONNECTION.MODE=both`. The editable Sentry connection supplies its polling mapping. Existing webhook configurations need no polling settings. A poll-only connection does not accept webhooks or need a signing secret value. Keep its installation ID for durable connection identity. Configure the server-side bearer credential named by `tokenEnv` with `event:read` for issue polling and `org:read` for Sentry Explore metric comparisons. Keep `secretEnv` for webhook verification in hybrid mode. [Issue polling scopes](https://docs.sentry.io/api/events/list-an-organizations-issues/) · [Explore scopes](https://docs.sentry.io/api/explore/query-explore-events-in-table-format/)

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

Each connection keeps its own schedule. After the first lookback window, polling advances from the last completed watermark in overlapping, bounded windows until it reaches the time the cycle began. Restart and pause preserve the committed page. An adapter can report a confirmed retention boundary through `retainedFrom`; diagnostics retain the most recent affected range in `lastRetentionGap`. One worker processes a bounded page per turn, then selects the next due connection. Page receipts, incident changes and the next cursor commit together. Repeated snapshots and webhook occurrences share the incident, counts and pre-triage decisions. A cumulative count includes covered event IDs rather than adding them again. Missing environment on a single-environment query inherits that requested environment; multi-environment aggregates remain `unknown` and can be held by policy.

For example, suppose webhook receipt `w1` records event `e1` on release `v1` and schedules triage task T for the incident's current evidence version. Receipt `w2` supplies another event `e2` and a different trace for the same symptom. The occurrence count becomes two and task T keeps its original version. A poll receipt with a cumulative count of two covers both events, keeps task T and retains `e2` for a stack lookup. Redelivery of `w2` leaves the count at two. When a snapshot explicitly reports release `v2`, triage reevaluates the evidence and the event from `v1` becomes historical.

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
- **Privacy.** Send a short symptom and provider IDs. Keep stacks, logs and personal details at the provider. The receiver redacts recognized credentials in summaries and hashes unsafe reference IDs. Use compact project, service and environment identifiers. Generic senders must supply original IDs and reserve `opaque:` followed by 64 lowercase hexadecimal digits for receiver-generated IDs. [Field definitions](../src/extensions/observability/contracts.ts)

## Responses

| HTTP      | Meaning and next action                                                                                                    |
| --------- | -------------------------------------------------------------------------------------------------------------------------- |
| 202       | The receipt is stored or the occurrence is already known. Check the connection history for the decision.                   |
| 400 / 413 | Fix the payload or reduce it to 1 MiB or less.                                                                             |
| 401 / 403 | For 401, check the signature and, for generic senders, the timestamp. For 403, check the installation and allowed project. |
| 404       | Check the connection ID and whether the connection is enabled.                                                             |
| 503       | Retry the same delivery after the interval in `Retry-After`.                                                               |

## Inspect and recover

As an organization administrator, open `GET /observability/connections/<id>` for the bounded connection summary, polling state and capabilities. Read `GET /observability/connections/<id>/collections/<collection>?limit=50` for receipts, incidents, tasks or handoffs; follow `nextCursor` to continue. The [queue and diagnostic upgrade guide](queue-storage.md) describes migration and the explicit legacy response option. A `forward` decision queues a handoff. For `dismiss` or `await_evidence`, read the reason in the incident history. Sentry supports webhook, poll and hybrid connections; generic senders support webhooks. Detailed evidence is available only through the active incident-bound session tools described below.

For maintenance, send these requests under `/observability/connections/<id>`. Local writes require the configured loopback `Origin` header.

1. `POST /pause` keeps receiving signed events, suspends pending pre-triage and handoffs, and revokes active claims. Completed decisions and their history are retained.
2. Correct the connection or model settings. Restart after configuration edits.
3. `POST /resume` restores tasks held by pause with their original budget reservations. It evaluates arrivals during the pause using the current policy, budget and cooldown. Repeating resume leaves the recovered work in place.

Use `POST /replay` to retry exhausted tasks or reassess older incidents whose pause records lack a recoverable task. Check the task error and model configuration before replaying. If an incident shows `reconciliation_required`, conflicting updates with the same timestamp held the handoff. A subsequent authoritative poll can reconcile them; webhook-only connections need a newer provider observation. A poll cannot overwrite a conflicting webhook admitted after its request was claimed.

The diagnostic response includes `polling`: next due time, cursor, fixed window, completed watermark, backlog, pages, retry deadline, shared quota deadline, provider health, lease owner/expiry and lag in milliseconds (unknown until a window completes). Pause stops new claims and fences in-flight pages; resume is observed within one second. Shutdown aborts the current read and releases its claim. After a crash, the successor waits for lease expiry.

A triage-only edit preserves polling progress and applicable provider retry deadlines. An interval change reschedules an idle poll from the last completed run. A page size change restarts an open window from its first page, with durable deduplication of previously committed observations. Changing the provider query scope uses an independent watermark and cursor. Returning to a prior scope restores its saved progress. An older unscoped poll row can be carried forward when its saved connection configuration matches at upgrade. If both change at once, the current scope begins with a fresh lookback window.

## Test locally

Run `npm run test:unit` for typed environment overrides, per-connection precedence, legacy validation and actual native `.env` loading, including dotted keys.

Set `F2_TEST_POSTGRES_URL` to a dedicated test database and run `npm run test:intake`. The suite builds the server and tests both file-backed LibSQL and PostgreSQL with a local model endpoint. It temporarily renames the receipt table to simulate a storage failure.

Set `F3_TEST_POSTGRES_URL` (or `F2_TEST_POSTGRES_URL`) to a dedicated PostgreSQL database and run `npm run test:polling`. It tests both named polling journeys on persistent LibSQL and PostgreSQL, using the real server and Mastra pre-triage agent with local HTTPS Sentry and HTTP model endpoints. It requires local `openssl` to create a temporary test certificate. Test credentials and certificates are generated or fixture-only; no Sentry account is contacted. Live Sentry and hosted deployment validation remain separate.

## Native investigations and remediation

A current persisted `forward` decision creates or refreshes one native Factory card. The source identity combines provider, connection, provider project and the durable incident ID. It never creates a GitHub issue as intake. Facts update with a revision comparison; a later observation cannot return a card to an earlier phase. Same-version counts refresh without rerunning pre-triage. The stable first-investigation ingress survives a crash between card persistence and the governed move. A missing Factory project, runtime or compatible board leaves the handoff pending with a diagnostic and automatic bounded retries. Create the mapped Factory project and restart after correcting the mapping.

The template manages the `observability` board in configured projects. It does not replace custom mapped board keys or unrelated operator boards. An existing operator board under the template key is retained unless it is the original template definition or explicitly carries the template-managed description. Custom mapped boards must offer the compatible `received`, `investigating` and `closed` phases; direct mode also needs the approval, build, independent review and human-review phases shown in `src/configs/observability-board.ts`. An incompatible board holds the handoff rather than silently adapting its workflow.

Factory's bundled `factory-triage` runs with the registered `observability-investigation` companion in the same session. The session reads `observability_evidence` and `observability_repository`, records a cited handoff with `observability_record_investigation`, then calls the native `factory_report_outcome`. The server resolves the active thread/session binding, immutable incident/card association, organization, Factory project and application on every call. Revoked or historical bindings grant no tools. Card text, provider data and editable metadata cannot grant authority. During investigation the positive tool set excludes general shell, file mutations, external issue-provider operations, agent delegation and unbound tools.

### Provider evidence

Sentry detailed reads reuse the configured `polling` origin, organization and `tokenEnv`, including in webhook-only mode. Set `SENTRY_ORGANIZATION` and `SENTRY_AUTH_TOKEN` to enable these read settings without enabling polling. The regional origin is fixed by the server allowlist; provider links never choose a credential destination.

The bound evidence tool supports normalized summaries, issue metadata, up to ten issue events, selected application stack frames, project-verified release/deploy metadata, matching trace/log observations and current/baseline span aggregates. Queries fix the configured project and environment and retained trace/release IDs. Issue events must fall within the incident's observation window. Observation windows are at most one day, responses at most 256 KiB, and each request has a 15-second deadline with redirects disabled. The tool withholds raw logs, complete stacks, request/user objects and headers. Findings are selected and redacted before they enter the transcript; the durable investigation retains citations, capability statuses, findings and uncertainty, not raw provider archives.

Results distinguish `available`, `empty`, `unsupported`, `denied`, `expired` and `unavailable`. A missing/expired provider record is uncertainty, not evidence of recovery. Release access, Explore datasets, sampling, retention and plan permissions can limit the investigation. Generic providers retain normalized facts and explicitly report other evidence kinds as unsupported. A connection-wide administrator route cannot bypass the session evidence boundary.

### Execution policies

Set `APPLICATION.REMEDIATION` through the existing environment override, or set `remediation` on an explicit application mapping:

- `report-only` (default): publish the investigation and close the native card. No external issue or repository mutation.
- `issue-driven`: publish an actionable confirmed defect or performance regression, then file one downstream GitHub issue only when the application also has `issueCreationAuthorized: true` (or `APPLICATION.ISSUE_CREATION_AUTHORIZED=true`). The server reuses the same explicitly configured GitHub App/Platform integration and the repository installation linked to this Factory project. There is no ambient `GITHUB_TOKEN`, CLI login or separate issue-only credential fallback. Without configured authorization, the handoff reports the limitation and closes after investigation.
- `direct`: an actionable investigation rests at **Authorize implementation**. A person must move it to **Building**. The accepted native human transition and incident version authorize the builder; provider content and a reported outcome cannot. Configure `verificationCommands` explicitly in the application mapping, for example `[{ command: 'npm', args: ['test'] }, { command: 'npm', args: ['run', 'typecheck'] }]`. Choose the real project's required checks. The builder uses bounded `observability_checkout` reads/writes/diffs/commits, then `observability_verify` runs these operator-owned commands on the final clean commit. The tool stores the tested SHA and command names. Native `source_control_push_branch` publishes that verified branch. A separate native reviewer inspects the scoped base-to-head diff and must use `observability_verify` to run the configured checks on a clean checkout of the exact Building SHA before approving. The durable reviewer receipt records the incident version, work item, reviewer binding, SHA and configured checks. Approval permits `source_control_create_change_request` to publish the change. The reviewer can record findings and request changes even if verification fails. After rework, the reviewer verifies the updated SHA before approving it on the same pull request. The card rests in **Human review** after publication. A person can return the open change to Building, or review and merge it through the normal repository process and close the card. Agent tools never merge.

If meaningful new evidence supersedes an approved direct investigation during **Building** or **Review verified change**, the card stays in that phase and implementation/publication permissions stop. A person can move it back to **Investigating** through the normal board action. This revokes the old approval; the new session must publish a current cited report, return to **Authorize implementation**, and receive a fresh human move to **Building**. Old session bindings and tested/published commits do not authorize the new version. Mere redelivery never restarts investigation; **Human review** and **Closed** are preserved.

Direct checkout and verification require a self-contained Git checkout and a real application directory inside it. Symlink components (including dangling links) and Git files pointing to external metadata are rejected. File operations and explicit commit operands share this boundary; configured verification commands run from the validated application directory.

All policies leave the target unchanged for external dependency, infrastructure, expected behavior, duplicate or insufficient-evidence findings. A reviewed change and production recovery are separate facts.

### GitHub connection and ambiguous writes

For a self-hosted GitHub App, configure the existing Factory integration fields `GITHUB_APP_ID`, `GITHUB_APP_PRIVATE_KEY`, `GITHUB_APP_CLIENT_ID`, `GITHUB_APP_CLIENT_SECRET`, `GITHUB_APP_SLUG` and `GITHUB_WEBHOOK_SECRET`, then install/link the repository through Factory. Platform deployments reuse their configured Platform integration credentials. Keep credentials server-side. Only one linked installation may resolve the mapped repository; ambiguous links fail closed.

Issue filing persists an intent marker before the provider request. After an explicit GitHub rejection with HTTP `410` or `422`, correct the issue input or repository settings and retry. A response lost after creation leaves an ambiguous intent. A retry checks a bounded listing (up to five pages of 100 repository issues, including closed issues) for the exact marker and records a positively matched issue. An absent marker in that listing never authorizes a second create. If no match is found, inspect the intended repository and marker as an operator, including older issues outside the bound. Restore provider visibility or reconcile the persisted reference before resuming. Do not delete the intent and blindly retry. This conservative hold trades automatic recovery from a proven pre-write crash for avoiding duplicate issues after an uncertain write.

No deterministic local transport fixture establishes autonomous model behavior, paid provider behavior or hosted deployment behavior. Those require separately authorized evidence.

### Human recovery from superseded evidence

| Source phase             | Actor | Version requirement                         | Destination   |
| ------------------------ | ----- | ------------------------------------------- | ------------- |
| Authorize implementation | Human | Investigation report is superseded          | Investigating |
| Building or review       | Human | Report or build approval is superseded      | Investigating |
| Authorize implementation | Human | Current actionable report for the same card | Building      |

The managed board receives the recovery edge on startup. On a custom direct-remediation board, add `investigating` to the next phases for `awaiting-approval`. The stored approval intent becomes effective when Factory accepts the matching move. The new investigation must establish its own findings and approval.
