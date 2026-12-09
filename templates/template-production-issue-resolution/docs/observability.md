# Connect production monitoring

Send signed JSON to `POST /webhooks/observability/<id>`, where `<id>` is your connection ID. A `202` confirms receipt. The pre-triage agent reviews eligible incidents in the background.

## Configure a connection

1. Copy [the example](observability.example.json) to `observability.config.json` at the template root. Set `OBSERVABILITY_CONFIG_PATH=observability.config.json` in `.env`.
2. Set the provider installation, organization and allowed projects. Under `applications`, map each project and service to its repository, branch, path and Factory project. Keep signing keys in the environment variable named by `secretEnv`.
3. Choose which signals to review. The policy filters by environment, service, severity, ignored text, occurrence count and metric thresholds. Cooldown and budget limit new reviews. The default policy excludes events from the extension itself.
4. Restart all replicas with the same configuration. Filtered incidents remain visible with the reason they were held.

An incident keeps its original destination. If it shows `unmapped` or `routing_changed`, check the project and service mapping. Restore the original mapping to retry. Use a new connection ID when moving to another organization, installation, provider or destination.

## Sentry

Set `SENTRY_CLIENT_SECRET` to your integration client secret. Configure an issue webhook or alert action to send to the receiver. The example uses `/webhooks/observability/checkout-sentry`. The receiver checks `Sentry-Hook-Signature` against the exact body bytes and verifies the installation UUID and project.

- **Issues and errors.** Map the project ID and the service reported by the event. An absent environment becomes `unknown`, which the default production filter excludes.
- **Metric alerts.** Map the project slug as both project and service. Each alert must identify one project. The receiver keeps the aggregate, threshold and time window. A filter that requires a missing baseline or sample count holds the incident.

Sentry documents the payload for each subscription. [Issues](https://docs.sentry.io/integrations/integration-platform/webhooks/issues/) · [Issue alerts](https://docs.sentry.io/integrations/integration-platform/webhooks/issue-alerts/) · [Metric alerts](https://docs.sentry.io/integrations/integration-platform/webhooks/metric-alerts/)

## Generic webhook

Set `provider` to `generic`. Give each connection a separate key made from `whsec_` followed by the standard base64 encoding of at least 32 random bytes. Store it on the sender and receiver.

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

As an organization administrator, open `GET /observability/connections/<id>` to inspect receipts, incident history, tasks and pending handoffs. A `forward` decision queues a handoff. For `dismiss` or `await_evidence`, read the reason in the incident history. Both built-in adapters receive webhooks only. Their `/evidence` endpoint reports `unsupported`.

For maintenance, send these requests under `/observability/connections/<id>`. Local writes require the configured loopback `Origin` header.

1. `POST /pause` keeps receiving events, stops new claims and revokes pending handoffs.
2. Correct the connection or model settings. Restart after configuration edits.
3. `POST /resume` restarts processing. `POST /replay` retries exhausted tasks and rechecks held incidents against the current policy.

If a task is `exhausted`, check the model credentials and error reason before replaying. If an incident shows `reconciliation_required`, check the provider for a newer observation. Conflicting updates with the same timestamp hold the handoff.

## Test locally

Set `F2_TEST_POSTGRES_URL` to a dedicated test database and run `npm run test:intake`. The suite builds the server and tests both file-backed LibSQL and PostgreSQL with a local model endpoint. It temporarily renames the receipt table to simulate a storage failure.
