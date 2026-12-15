# Connect production monitoring

Choose [Sentry](#sentry) or a [generic webhook](#generic-webhook). Both use the same service mapping and send eligible incidents to **Production issues** in Factory.

## Map an application

Create the [Factory project](../README.md#quickstart-) first. Set `FACTORY_ORG_ID` (`local` for development), `FACTORY_PROJECT_ID` and `APPLICATION_REPOSITORY` in `.env`. Link the same repository and branch in Factory.

The built-in integration supports GitHub.com repositories as `owner/name` or an HTTPS URL. Other Git hosts require a source control integration and changes to [repository access](../src/extensions/observability/repository.ts).

For example, to monitor a Python worker in a monorepo, use the following settings.

```dotenv
APPLICATION_REPOSITORY=https://github.com/example/services
APPLICATION.SERVICE=indexer
APPLICATION.BRANCH=main
APPLICATION.PATH=jobs/indexer
APPLICATION.LANGUAGE=Python
APPLICATION.APPLICATION_TYPE=worker
POLICY.ENVIRONMENTS=production,staging
```

- Match `APPLICATION.SERVICE` to the incoming service. It falls back to `SENTRY_PROJECT_ID` for Sentry. Set it explicitly for polling.
- The branch defaults to `main` and the path to the repository root (`.`). Language and application type default to `unknown` and accept free-form labels.
- By default, only `production` events at `warning`, `error` or `fatal` pass the environment and severity filters. Events without a known environment can be held.
- Restart after edits. For an existing deployment, keep the original `CONNECTION.ID` and `APPLICATION.SERVICE` to preserve routing and history. Use a new connection ID when switching destinations.

## Sentry

Set `SENTRY_PROJECT_ID` and `SENTRY_INSTALLATION_ID`. Leave the project blank to disable this connection. The default connection ID is `sentry`.

| `CONNECTION.MODE`   | Receives                 | Additional settings                           |
| ------------------- | ------------------------ | --------------------------------------------- |
| `webhook` (default) | Signed issues and alerts | `SENTRY_CLIENT_SECRET`                        |
| `poll`              | Error issue snapshots    | `SENTRY_ORGANIZATION` and `SENTRY_AUTH_TOKEN` |
| `both`              | Both sources             | All three settings                            |

### Sentry polling

Use your Sentry organization slug and a server token with [`event:read`](https://docs.sentry.io/api/events/list-an-organizations-issues/). Set `APPLICATION.SERVICE` to the Sentry project slug and `SENTRY_PROJECT_ID` to its numeric ID. Use the same environment as the monitored application.

```dotenv
CONNECTION.MODE=poll
POLLING.ORIGIN=https://us.sentry.io
# Poll every 5 minutes
POLLING.INTERVAL=5
```

| Setting                                   | Default                | Options                                                     |
| ----------------------------------------- | ---------------------- | ----------------------------------------------------------- |
| `POLLING.ORIGIN`                          | `https://us.sentry.io` | Also accepts `https://de.sentry.io` and `https://sentry.io` |
| `POLLING.INTERVAL`                        | 1 minute               | **Minutes** from 0.5 to 1440, or `minute`, `hour`, `day`    |
| `POLLING.LOOKBACK_MS`                     | 3600000                | Initial window in milliseconds                              |
| `POLLING.OVERLAP_MS`                      | 60000                  | Must be shorter than the lookback                           |
| `POLLING.PAGE_SIZE`                       | 50                     | 1–100 issues                                                |
| `POLLING.TIMEOUT_MS` / `POLLING.LEASE_MS` | 15000 / 30000          | The lease must exceed the request timeout                   |

Polling resumes from the last committed page. Duplicate snapshots and webhook deliveries share one incident when the connection, project and issue match. Rate limits delay connections sharing the same regional endpoint. Set `POLLING.QUOTA_IDENTITY` only for callers with independent quotas.

The same organization and read token enable detailed evidence in webhook mode. [Sentry Explore comparisons](operator-guide.md#compare-sentry-alert-periods) also require `org:read`.

### Sentry webhooks

Point the Sentry integration at `https://<public-api-host>/webhooks/observability/sentry`. Replace `sentry` if you changed `CONNECTION.ID`. The receiver verifies the signature over the original body, the installation UUID and the project.

- [Issues](https://docs.sentry.io/integrations/integration-platform/webhooks/issues/) and [issue alerts](https://docs.sentry.io/integrations/integration-platform/webhooks/issue-alerts/) use the event's `service` tag when present. For hybrid delivery, tag events with the project slug.
- [Metric alerts](https://docs.sentry.io/integrations/integration-platform/webhooks/metric-alerts/) must identify one project. The slug supplies the service. [Map the slug to the numeric ID](provider-adapters.md#sentry-project-slugs) when sharing a polling connection.

## Generic webhook

[Add a signed sender](provider-adapters.md#connect-the-generic-sender) in [observability.ts](../src/configs/observability.ts). Give it a unique ID, installation, projects, application mapping and secret. Use a `whsec_` key with at least 32 random bytes encoded as standard base64. Keep credentials in server secrets.

Send `POST /webhooks/observability/<id>` using [Standard Webhooks](https://www.standardwebhooks.com/). Keep provider IDs and a short symptom in the payload. Leave logs, personal data and full stacks at the provider.

- Reuse `incidentId` for an issue and `occurrenceId` for retries of the same event.
- For cumulative totals, send `countMode: "snapshot"`, `count`, `firstSeen` and `lastSeen`.
- For metrics, include a measure and a window with `windowStart < windowEnd`. Supply units, baseline, threshold and sample count when available. See the [signal schema](../src/core/contracts/signal-contracts.ts).

### Webhook responses

| HTTP      | Next step                                                                    |
| --------- | ---------------------------------------------------------------------------- |
| 202       | Receipt stored or already known. Check the incident decision.                |
| 400 / 413 | Correct the JSON or reduce the body to 1 MiB or less.                        |
| 401 / 403 | Check the signature and timestamp for 401, installation and project for 403. |
| 404       | Check the connection ID, enabled state and mode.                             |
| 503       | Retry the same delivery after `Retry-After`.                                 |

## Inspect and recover

As an organization administrator, use the following routes. Replace `…` with `/observability/connections/<id>`. Local writes require the [configured Origin](storage.md#local-operator-and-credentials).

| Request                                | Purpose                                                                             |
| -------------------------------------- | ----------------------------------------------------------------------------------- |
| `GET …`                                | Check connection health, polling progress, lag, retention gaps and retry deadlines. |
| `GET …/collections/incidents?limit=50` | Inspect incident decisions. Use the same route for other collections.               |
| `POST …/pause`                         | Keep receiving webhooks while holding polling, pre-triage and handoffs.             |
| `POST …/resume`                        | Restore held work and evaluate arrivals received during the pause.                  |
| `POST …/replay`                        | Retry exhausted tasks after correcting the underlying error.                        |

A `forward` decision queues a Factory card. For `dismiss` or `await_evidence`, read the recorded reason. For `unmapped` or `routing_changed`, check the original project and service. For `reconciliation_required`, wait for an authoritative poll or a newer webhook. If a handoff stays pending, check the Factory project and [board](../src/configs/observability-board.ts).

### Export diagnostics

The connection summary lists available collections and shows `queueIndex.mode`. New connections start in `compatibility` mode so work from older replicas remains visible during rolling upgrades. An empty checkpoint from a previous version returns to compatibility mode if it has no recorded writer confirmation.

After retiring replicas that do not maintain the queue indexes, POST to `…/queue-index/reconcile` with `{"writersMaintained":true}`. POST to `…/queue-index/backfill` until the response reports `complete: true`, then POST to `…/queue-index/activate` to enable indexed reads.

For paginated reads, pass `nextCursor` as `cursor` on the next request to the same collection. Each page returns up to 100 records.

To export all pages, run the following command from the template root. Omit `incidents` and the redirection to print the summary. For a hosted connection, use its API URL and set `OBSERVABILITY_ADMIN_COOKIE` in your shell.

```sh
node scripts/observability-diagnostics.mjs http://127.0.0.1:4111/observability/connections/sentry incidents > incidents.ndjson
```

## Execution policies

Choose `APPLICATION.REMEDIATION` for the mapped application. External dependency failures and inconclusive investigations leave the source unchanged.

| Policy                  | Outcome                                                                                                                                              |
| ----------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| `report-only` (default) | Publish findings and close the card.                                                                                                                 |
| `issue-driven`          | File a confirmed defect or regression on GitHub when `APPLICATION.ISSUE_CREATION_AUTHORIZED=true` and the linked installation allows issue creation. |
| `direct`                | Wait for [human approval](operator-guide.md#review-a-fix), then implement and independently verify a change.                                         |

For `direct`, define `verificationCommands` on the application in [observability.ts](../src/configs/observability.ts). For example, a Python worker could use `verificationCommands: [{ command: 'python', args: ['-m', 'pytest'] }]`. Install the required tools in the sandbox. Commands run in the mapped directory of a self-contained Git checkout. Symlink paths and external Git metadata are rejected.

### Recover a GitHub write

For issue filing, set `OBSERVABILITY_GITHUB_BOT_ID` to the numeric GitHub **user ID** of the integration bot. A dedicated app can use `GITHUB_APP_SLUG` instead. The numeric ID takes precedence. After an uncertain write, recovery checks up to 500 issues, including closed issues. Only an issue from that bot with the exact stored marker on the first line can complete the intent. If provenance is missing or ambiguous, verify the author and marker with the repository administrator before retrying. Preserve the intent to prevent duplicates.

For a pull request, retry verification once the provider has processed the request. A matching PR completes reconciliation. An empty search leaves the reservation in place because a delayed creation may still succeed.

Only after independently confirming that GitHub did not create a PR and the original request has stopped, an organization administrator can clear the expired reservation. Read `GET …/collections/investigations` and send `POST …/publications/clear` with the current report's `incidentId`, `version`, `reviewPublication.token` and the explicit confirmation below.

```json
{
  "incidentId": "<incident ID>",
  "version": 1,
  "token": "<reservation UUID>",
  "confirmation": "provider-confirmed-no-write"
}
```

The server rechecks GitHub and records the operator and time in `publicationClearance`. A 409 response leaves the reservation unchanged. Check for a live lease, a newer version, a matching PR or an unavailable provider before retrying.

## Advanced configuration

[Connection settings](../src/configs/observability.ts) override dotted environment settings, then [schema defaults](../src/core/contracts/observability-config-contracts.ts) apply. Blank values keep defaults. Lists accept comma-separated values or JSON arrays. Use `[]` to clear a list.

- **Connection revisions**. A new or legacy connection starts at revision zero. Before changing a persisted connection, increment `configurationRevision` on the connection or set the shared `CONNECTION.CONFIGURATION_REVISION` to a higher integer. Deploy the same settings and revision to all replicas. Use a new, higher revision even for a rollback. A replica with an older revision or conflicting settings at the same revision cannot replace the active configuration. Inspect `GET …/collections/guards` for the current revision.
- **Multiple services**. Add one application per project and service pair. Add independent connections after the optional Sentry block. `OBSERVABILITY_CONFIG_PATH` replaces the TypeScript connection list with a JSON file.
- **Filters**. Set `POLICY.SERVICES`, `POLICY.MINIMUM_COUNT`, `POLICY.MINIMUM_SAMPLES` or `POLICY.MINIMUM_REGRESSION_RATIO` to restrict intake. Missing required evidence holds the incident.
- **Pre-triage**. Override `PRETRIAGE.MODEL` and `PRETRIAGE.FALLBACK_MODEL` or set `pretriage.fallbackModel` to `null` in TypeScript to use one model.
