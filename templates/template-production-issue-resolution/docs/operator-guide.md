# Run a production issue investigation

Start with [report-only monitoring](../README.md#quickstart-). Confirm that the investigation can read the right repository before enabling repairs. For a controlled walkthrough, deploy the [optional demo app](../examples/monitored-app/README.md) in an isolated environment.

## Connect Factory to GitHub

In Factory, link the repository and branch configured in the [application mapping](observability.md#map-an-application). Use the built-in Platform integration or a dedicated GitHub App. Setting `GITHUB_APP_ID` selects the dedicated app.

For local development, set the app credentials in `.env` before starting Factory. GitHub needs a public endpoint for webhook delivery.

### Configure a dedicated GitHub App

1. **Choose the API origin**. Locally, set the callback to `http://127.0.0.1:4111/auth/github/callback`. On Platform, use a Factory-enabled project with sandbox access. Attach [managed storage](storage.md#managed-execution) to the running environment and preserve `FACTORY_CREDENTIAL_ENCRYPTION_KEY`.
2. **[Create a GitHub App](https://github.com/settings/apps/new)**. On Platform, use your public Factory **API** origin for both URLs below.
3. **Install the app**. Choose **Only select repositories** and select the target repository. Grant read access to **Metadata** and **Contents**. For repairs, grant read and write access to **Contents** and **Pull requests**. Add **Issues** write access for issue-driven remediation.
4. **Configure server secrets**. Set the variables below, restart and connect the installation in Factory.

| GitHub App setting | Value                                             |
| ------------------ | ------------------------------------------------- |
| Callback URL       | `https://<factory-api-host>/auth/github/callback` |
| Webhook URL        | `https://<factory-api-host>/web/github/webhook`   |
| Webhook secret     | Same secret as `GITHUB_WEBHOOK_SECRET`            |

| Server settings                                    | What to supply                                                                         |
| -------------------------------------------------- | -------------------------------------------------------------------------------------- |
| `GITHUB_APP_ID`, `GITHUB_APP_SLUG`                 | App ID and URL slug                                                                    |
| `GITHUB_APP_CLIENT_ID`, `GITHUB_APP_CLIENT_SECRET` | OAuth credentials                                                                      |
| `GITHUB_APP_PRIVATE_KEY`                           | Generated private key                                                                  |
| `FACTORY_PUBLIC_URL`                               | Hosted HTTPS API origin without a path, query or fragment                              |
| `FACTORY_STATE_SECRET`                             | Hosted only. Keep this independent signing secret stable across replicas and restarts. |

Check `GET /web/github/status` for sandbox availability and `stateSecretConfigured`. For personal model credentials, use `modelScope: 'user'`, set `APPLICATION.USER_ID` to the operator's ID and enroll the key in Factory under **Settings → Providers**. The server uses `OPENAI_API_KEY` separately for pre-triage.

## Investigate an alert

1. Trigger an error. In **Sentry**, record the project, environment, release, issue ID and event or trace ID.
2. Check `GET /observability/connections/<id>/collections/incidents`. For a held incident, [inspect the decision](observability.md#inspect-and-recover).
3. For a `forward` decision, open **Factory → your project → Production issues**. Check the card's findings, source citations and remaining uncertainty. Under `report-only`, the investigation ends here.

### Compare Sentry alert periods

Use `observability_evidence` with `kind: 'metrics'` in the Factory investigation. A signed metric alert must identify one project and a specific environment. The read token needs [Sentry Explore access](https://docs.sentry.io/api/explore/query-explore-events-in-table-format/) (`org:read`).

Compare the alert window with the preceding window of equal length, up to 24 hours each. Supported rules include `count()` with `level:error` and `p95(span.duration)` with one literal `span.op` filter. Compare only matching populations with measurements in both windows. Missing data differs from a measured zero.

## Review a fix

Before triggering the incident, select [direct remediation](observability.md#execution-policies) and configure the application's verification commands. Keep existing report-only cards intact. Use a separate connection ID for a parallel repair rehearsal.

| Factory phase                | Action                                                                                                                |
| ---------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| **Authorize implementation** | Review the diagnosis and proposed regression test. A person moves the card to **Building** to authorize this version. |
| **Building**                 | Check that the regression fails on the faulty revision and passes on the clean repair commit.                         |
| **Review verified change**   | An independent reviewer checks the diff and reruns verification on the same SHA before opening a pull request.        |
| **Human review**             | Match the pull request head to the verified SHA. Request changes or merge through your repository's normal process.   |

The reviewer calls `factory_report_outcome` with a reason and the full tested `headSha`. A `request-changes` outcome returns the card to **Building** under the existing authorization. After `approve`, the same reviewer calls `source_control_create_change_request` before ending the run. Factory can advance to **Human review** only when the open pull request matches the verified commit and the current review session. A new verification attempt invalidates the earlier approval.

If new evidence supersedes the report during approval, building or review, move the card back to **Investigating**. A new report requires fresh approval. If verification stops, record the failure and distinguish any manual follow-up from the Factory run.

## Run the optional demo

Use the [scenario requests](../examples/monitored-app/docs/demo-guide.md) with workload 6. Match the app's `SENTRY_SERVICE` and the template's `APPLICATION.SERVICE` to the Sentry project slug. Match `SENTRY_ENVIRONMENT` to `POLICY.ENVIRONMENTS`.

- **Error**. Trigger `error`, trace the event to its card and review the proposed regression test.
- **Latency**. Compare at least two `demo.duration_ms` samples per revision. Keep the workload, timing boundary and sample count identical. Record every status and result. The mean should fall and the result must remain `21`.
- **Supplier outage**. Trigger `external-dependency`. Confirm the supplier returned 503 and the report identifies `external_dependency`. Verify that the app revision and source remain unchanged.

### Check for recurrence

[Restore the selected fault](../examples/monitored-app/docs/demo-guide.md#replay-a-fault), deploy the replay revision and repeat the same request. Verify a new occurrence under the original Sentry issue. After a fresh `forward` decision, check the original Factory card and `investigationHistory` for the earlier findings. A different Sentry issue does not establish recurrence.

## Update Sentry after investigation

Writes are off by default. To enable them, set `SENTRY_WRITES_ENABLED=true`, `SENTRY_ORGANIZATION` and a server-only `SENTRY_WRITE_TOKEN` with `event:read` and `event:write`. Restart the server. Configure `resolve`, `archive` and `archivePolicy` independently in [observability.ts](../src/configs/observability.ts).

### Confirm recovery in Factory

After verifying recovery, open **Factory → your project → Production issues**. On hosted Factory, an organization administrator must confirm recovery.

| Move the card to         | Result                                                           |
| ------------------------ | ---------------------------------------------------------------- |
| **Closed**               | Finish the work in Factory. The Sentry issue stays unchanged.    |
| **Confirmed resolution** | Queue resolution of the single Sentry issue linked to this card. |

Move a card from **Human review** or **Closed** to **Confirmed resolution** after a confirmed defect or performance regression. A merge alone leaves the issue unchanged. The move requires an up-to-date investigation, an open issue and configured write access.

Factory records who confirmed recovery. The worker checks Sentry for newer occurrences before writing and verifies the result afterward. Check `collections/issueActions` under the [connection](observability.md#inspect-and-recover) for `confirmed`, `pending`, `blocked` or `retired`. For blocked actions, check permissions, project scope and newer events before confirming again.

### Archive an issue

For a cited `expected_behavior` or `duplicate` finding, the investigator can call `observability_finalize_no_remediation` with a rationale. **No remediation required** archives the issue indefinitely by default. Use `archivePolicy: { kind: 'duration', minutes: 60 }` for a temporary archive.

### Resolve multiple issues with one decision

An organization administrator can use the API to confirm a group of issues covered by the same fix. Send `POST /observability/connections/<id>/dispositions` with the current card revision and incident versions. List each verified member of the same application and connection explicitly.

```json
{
  "factoryProjectId": "<project-id>",
  "workItemId": "<source-card-id>",
  "expectedRevision": 12,
  "ingressId": "recovery-confirmation-001",
  "disposition": "resolved",
  "rationale": "Verified recovery for the linked incident after deployment.",
  "members": [{ "incidentId": "<incident-id>", "cardId": "<card-id>", "version": 3 }]
}
```

Reuse `ingressId` only for an identical retry. Check `collections/dispositions` for the recorded decision.
