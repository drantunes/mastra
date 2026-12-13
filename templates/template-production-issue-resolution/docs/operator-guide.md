# Run a production issue investigation

Use a dedicated demonstration repository and deployment. The [monitored application guide](../examples/monitored-app/docs/demo-guide.md) explains the three shopping-list scenarios and the scoped restore command. The template receives signals, persists pre-triage decisions and links eligible incidents to native Factory work items. A `202` receipt, a local test or a published repair alone does not establish production recovery.

## Prepare the destinations

1. Run the [README setup](../README.md#quickstart-), create a Factory project and configure the monitoring connection. Record the template revision, standalone app baseline revision, Sentry project, Factory organization/project and target repository (`owner/name`). Confirm that Factory uses the dedicated repository, branch and application path `.`.
2. In Factory, enroll the model provider for the operator account and authorize source control. For hosted execution, follow [the dedicated GitHub App setup](#configure-a-dedicated-github-app-for-hosted-factory), including the Factory-enabled project and environment-specific database attachment. Confirm repository read access with an investigation before requesting a repair.
3. Keep credentials server-side. Configure the app's DSN, release, environment, service and isolated supplier fixture using its own guide. Configure the template's Sentry webhook and polling credentials using [connection setup](observability.md). Keep service selection consistent across webhook and polling. Polling issue snapshots use the Sentry project slug as the service; event webhooks prefer the event's `service` tag. Set the monitored app's `SENTRY_SERVICE` and the template's `APPLICATION.SERVICE` to that same project slug for this walkthrough. Metric alerts use the project slug as both project and service; add a separate mapping for that project identity when required. Confirm the normalized service and mapping on both transports before capturing duplicate delivery.
4. Decide the remediation policy in `src/configs/observability.ts`. The default is `report-only`. For an authorized repair, set `remediation: 'direct'` on the intended application and supply fixed `verificationCommands`, for example `[{ command: 'npm', args: ['test'] }]`. The dotted `APPLICATION.REMEDIATION` override also selects the policy, but commands belong in the application mapping. If the issue already entered through a report-only connection, preserve that connection and its card for the duplicate-delivery journey. Configure a fresh connection ID with direct policy and its own card for the separately authorized repair rehearsal; use its explicitly scoped authenticated intake without repointing the pre-existing Sentry integration. Restart after changes. This configuration does not itself authorize a remote repair or PR.

Only start the remote repair, PR or replay deployment when the owner has authorized those actions and destinations. Keep each external action and its resulting revision in the run record.

## Configure a dedicated GitHub App for hosted Factory

Deploy this template as a new Factory-enabled project. An ordinary `mastra projects create` defaults to `factoryEnabled=false` and does not supply Factory sandboxes or the Factory route. Confirm both capabilities before starting the walkthrough. Attach the managed database to the actual environment running this deployment, rather than only to another project or environment. Supply its server-side Turso or PostgreSQL credentials and preserve `FACTORY_CREDENTIAL_ENCRYPTION_KEY`; see [storage and operation](storage.md).

Create a dedicated GitHub App with repository permissions **Contents: Read and write**, **Pull requests: Read and write** and **Metadata: Read-only**. Install it with **Only select repositories**, selecting only the dedicated demonstration repository. In this direct-repair walkthrough, no Issues permission is needed. Configure:

- **Callback URL**: the Factory public API origin followed by `/auth/github/callback`.
- **Webhook URL**: the same origin followed by `/web/github/webhook`.
- **Webhook secret**: a dedicated secret stored server-side as `GITHUB_WEBHOOK_SECRET`.

Supply `GITHUB_APP_ID`, `GITHUB_APP_PRIVATE_KEY`, `GITHUB_APP_CLIENT_ID`, `GITHUB_APP_CLIENT_SECRET` and `GITHUB_APP_SLUG` through the deployment's secure environment configuration. [`configuredGithub`](../src/configs/source-control.ts) selects this dedicated `GithubIntegration` whenever `GITHUB_APP_ID` is present, including hosted execution. Without that App ID, Platform credentials select the built-in Platform GitHub integration instead. The dedicated App credentials also work for local operation.

Set both of these variables in the managed deployment that uses the dedicated App.

- `FACTORY_PUBLIC_URL` is the deployment's public **API origin**, for example `https://factory-api.example.com`. It can differ from the Factory browser UI origin. Use HTTPS with an optional trailing slash. Omit credentials, paths, query strings and fragments. Use this origin in the GitHub App callback and webhook URLs above.
- `FACTORY_STATE_SECRET` is a nonblank server-side secret used to sign OAuth state. Generate it independently of the GitHub webhook and client secrets and `FACTORY_CREDENTIAL_ENCRYPTION_KEY`. Keep the same value across replicas, restarts and deployments so that Factory can verify unexpired state issued before a restart.

Startup validates the pair and identifies any setting that needs correction without logging its value. If your deployment already supplies `MastraFactoryConfig.publicUrl` and `MastraFactoryConfig.stateSecret` explicitly, you can keep that setup by leaving both environment settings unset. When switching between the two configuration paths, carry over the same origin and secret. Local development uses the loopback origin, and deployments using the built-in Platform GitHub integration use the Platform configuration path.

For this hosted demonstration, select personal model scope (`modelScope: 'user'`) on the Factory project and enroll the model provider in the operator's personal settings. Keep the application's mapped `userId` aligned with the account that owns that credential. The server's `OPENAI_API_KEY` authenticates pre-triage; it does not enroll a personal Factory credential or make it available to Factory-scoped runs. Confirm the effective user scope before starting investigation, building or review.

Sign into the hosted Factory, connect the dedicated App and confirm access to the selected repository. `GET /web/github/status` exposes configuration booleans, including `stateSecretConfigured` and sandbox availability; inspect those diagnostics without copying credential values into the run record. Capture only the App/installation identity, allowed repository, public URLs and non-secret readiness results.

## Capture the error and latency journey

1. Trigger `error` with workload 6 in the dedicated app. Confirm the occurrence in Sentry, including issue/event IDs, project, release and environment. Correlate its request/trace ID with the app response. Capture the corresponding normalized incident and persisted `forward` decision from `GET /observability/connections/<id>/collections/incidents` (follow `nextCursor`) as an organization administrator. A held decision remains visible and needs investigation; do not relabel it as forwarded.
2. Open **Production issues** in the mapped Factory project. Record the native work item, investigation findings, citations and uncertainty. It should classify the confirmed defect and propose a regression test. The **Authorize implementation** phase waits for a person.
3. Once authorized, move the card to **Building**. Capture the human approval, the same regression command failing on the faulty revision and passing on the repaired revision, and verification of the clean repair commit. The independent **Review verified change** runner must run `observability_verify` on a clean checkout of that exact SHA, then approve it before creating the target PR. Capture the separate reviewer receipt, the PR head and its links to the issue and work item. **Human review** waits for a person to review the change.
4. Trigger `latency` and capture its normalized performance signal, cited observed duration, persisted forward decision and Factory repository diagnosis. Preserve the recorded classification: an actionable serial-wait defect can be `confirmed_defect` without establishing a temporal `performance_regression`. Capture the separate human performance-repair approval, failing/passing latency regression and reviewed repair SHA. Measure `demo.duration_ms` for workload 6 before and after the repair, with the same operation, input object, timing boundary, units and number of samples (at least two each). Save individual values and revision IDs. Record every sample's status and result as well as duration. The accepted repair must lower the mean and preserve the authorized result (`21` for workload 6). Keep a regression, unchanged mean or incorrect result as failed evidence rather than dropping samples. Do not compare a workload-6 baseline to a workload-1 repair.
5. Keep `productionRecovery.status` as `unknown` until an actual production observation is captured. A reviewed SHA and a faster benchmark do not prove recovery.

If the hosted direct build stops during verification, keep that native status in the record. An explicitly authorized operator can verify the exact commit locally, obtain independent review and publish the reviewed PR, with that execution path identified as an operator fallback. A separate hosted PR review does not retroactively complete the stopped direct workflow. Record whether the reviewer token is also the PR author: a comment verdict in that case does not count as a GitHub approval for branch protection.

## Compare Sentry alert periods

In the alert's Factory investigation, use `observability_evidence` with `kind: 'metrics'`. A signed `metric_alert` can support a comparison when its rule names the same single project as the incident and specifies a concrete environment. Supported rules are an Events error count with `count()` and `level:error`, and a span duration monitor with `p95(span.duration)` and one literal `span.op` filter. The count includes only `error` events when the rule omits event types or explicitly lists `error` alone. It includes both `default` and `error` events when the rule lists the pair. Sentry Explore measures that same population in the retained window and the adjacent preceding window of equal length, up to 24 hours each. The connection's Sentry read credential needs `org:read` access to the organization and access to the project. [Sentry Explore API](https://docs.sentry.io/api/explore/query-explore-events-in-table-format/)

Older alert records and rules with an unproven population return an unsupported result without a provider read. The tool keeps valid measurements, including zero, and identifies any period with missing, unrelated or denied evidence. Compare values only when both periods returned the selected aggregate and account for sampling.

## Capture duplicate transport, another provider and an outage

- Deliver the same scoped Sentry issue through webhook and polling on the original report-only connection. Capture both delivery receipts and their provider, connection, installation, project, issue, incident and work-item IDs, together with the persisted forward decision and investigation evidence. Query the board for that connection and record its complete matching work-item list: exactly one card must remain within that scope. If the repair rehearsal uses a separate direct-policy connection/card, record this report-only scenario under `duplicate.scenario` in the [capture record](capture-record.md#separate-duplicate-and-repair-journeys). Keep its two deliveries and card query separate from the repair approval and PR; preserve the pre-existing Sentry integration. Snapshot occurrence IDs can differ from webhook event IDs; the scoped issue/card identity is the comparison.
- Follow the [provider guide](provider-adapters.md) to add a second provider through shared intake. Capture the normalized incident, persisted forward decision and native work item. Record the adapter/configuration diff. Provider logic belongs in the provider directory; this journey must not need core changes. The bundled `generic` adapter can be used without adding a new implementation.
- Trigger `external-dependency`. Capture the actual supplier 503, Sentry observation, Factory report and its `external_dependency` classification. Record an empty source diff and equal before/after revisions. This result is a report about the supplier boundary, with zero application source changes.

## Capture recurrence

After the reviewed repair is committed in the dedicated checkout, follow the monitored app's `scenario:restore` instructions. Preserve the fixed revision, restore only the selected fault region from the immutable faulty baseline, review the diff and deploy the replay revision through the authorized workflow. Invoke the original workload again.

Confirm a distinct occurrence in Sentry after the repair. If Sentry groups it under the original issue, capture the same provider/connection/installation/project, incident and native work item. Read back the updated card and its earlier investigation ID and findings. Keep those findings in the capture. Recurrence does not grant another repair approval. After a fresh pre-triage forward, a terminal Closed, Confirmed resolution or No remediation required card returns through the governed board workflow to investigation. A card still in an implementation phase needs a person to refresh the superseded investigation. A new Sentry issue is useful diagnostic evidence but does not satisfy the same-issue recurrence journey.

## Validate the captured record

Keep sanitized capture files outside the Git checkout. Build one JSON index with the [record format](capture-record.md), using actual source records as evidence references. Do not retain credentials, request bodies, raw logs or complete stacks. Keep provider IDs and links needed to review the relationships.

Run from the template directory:

```sh
F6_EVIDENCE_PATH=/absolute/path/outside-the-checkout/capture.json npm run test:acceptance
```

The three tests read only that file, make no network requests and change no services or source files. Missing evidence fails. The verifier checks consistency of the supplied capture; it cannot authenticate the source, establish an unrecorded outcome or replace an independent review of those sources. An incomplete external scenario remains incomplete even when all unit tests pass.

Run `npm run test:unit` for deterministic verifier behavior and configuration coverage. Run `npm run typecheck` and `npm run format:check` separately for static validation. Other functional commands and database requirements are documented in [storage and operation](storage.md).

## Confirm provider resolution or final no-remediation

Provider writes are disabled until the connection has an explicit reconciliation policy. For the default Sentry connection, set `SENTRY_WRITES_ENABLED=true`, `SENTRY_ORGANIZATION`, and the server-side `SENTRY_WRITE_TOKEN`, then restart. The token needs `event:read` and `event:write` in the configured Sentry organization/project. Keep this token out of the monitored application, browser and model context. Ordinary report closure, pre-triage dismissal, insufficient evidence, an external dependency diagnosis and a merged change request leave Sentry unchanged.

An investigator can call `observability_finalize_no_remediation` after recording a current cited `expected_behavior` or `duplicate` finding. Its explicit rationale and bound issue become a durable final Factory decision. The native card enters **No remediation required**, and the worker archives that issue. An inconclusive investigation must use ordinary report closure. The default archive policy sends `ignored` with `archived_forever`; the adapter verifies both fields. In `src/configs/observability.ts`, a connection can instead use `archivePolicy: { kind: 'duration', minutes: 60 }`; readback must confirm the duration condition. Set `resolve` and `archive` independently on the connection's `reconciliation` policy.

A person confirms recovery after reviewing the current actionable investigation or verified change. As an authenticated organization administrator, send `POST /observability/connections/<connectionId>/dispositions` with:

```json
{
  "factoryProjectId": "<native Factory project>",
  "workItemId": "<source card>",
  "expectedRevision": 12,
  "ingressId": "checkout-recovery-confirmation-2026-12-11",
  "disposition": "resolved",
  "rationale": "Reviewed the shared repair and confirmed recovery for these linked issues.",
  "members": [{ "incidentId": "<scoped incident>", "cardId": "<its native card>", "version": 3 }]
}
```

Use the current card revision and each current incident version from the connection audit. The source card must be in Human review or Closed with an actionable investigation. For a repair group, explicitly list every covered incident/card pair. Each member needs a current attributable actionable investigation under the same application and connection; similar titles never establish membership. The server derives organization and actor identity from the authenticated connection and user, and derives provider IDs from durable incident references. The request cannot supply provider IDs. The accepted native **Confirmed resolution** transition authorizes the worker. Repeating the same ingress with exactly the same decision is safe; changing its rationale or membership requires a new ingress and a fresh eligible decision.

Read `GET /observability/connections/<connectionId>/collections/dispositions` and `/collections/issueActions`, following `nextCursor`, for dispositions and issue actions. A disposition retains its rationale, revision, exact members, actor and ingress. Each issue action retains requested and observed states, attempts, history and a pending, confirmed, blocked or retired outcome. Missing capability, denied credentials or a scope mismatch remains blocked for operator investigation. A pending transient read or throttled write retries within provider limits. After an ambiguous mutation, recovery reads first: the requested state confirms the existing action; an open state after a prior write requires a fresh decision because a manual reopening can retain the same counters and timestamps. Never clear that evidence to force a retry.

When polling and reconciliation use the same Sentry organization and origin and either write action is enabled, polling also reads each returned issue by ID with the polling credential. Intake keeps the filtered count for triage. When the last-seen times agree, the decision uses the issue-wide total to detect a count increase even within the same second. For event-only alerts, the decision records how many distinct signed events the connection observed. A fresh write can proceed if readback matches that event count and last-seen time. If the issue-wide total exceeds the recorded event count and the decision has no comparable issue-wide observation, a fresh observation and decision are required.

Each Sentry write uses the configured organization/project endpoint and one explicit issue ID. Readback validates organization routing, project and ID, and verifies the requested state. Provider calls run outside database transactions, so a slow provider does not hold receipt locks. A short transaction reserves each write only after checking its lease, current incident version, connection policy and accepted superseding decisions. A provider change concurrent with an already dispatched HTTP request cannot be made atomic with local storage; the following readback and authenticated intake retain the resulting state for reconciliation. Later recurrence retires stale work and enters the normal pre-triage path, returning a terminal card to investigation after a fresh forward. It never grants another build approval.

An open Sentry issue can return its original terminal card to investigation on the same release, even after the earlier provider action is retired. Intake requires an occurrence later than the recorded observation and the card’s terminal entry. A current pre-triage forward starts the investigation. The prior action stays retired and a human must still approve any implementation. Use the `investigationHistory` diagnostic collection to read earlier reports after a new investigation starts recording evidence. Each report retains its incident, card and version.

Pause the connection to stop new work, inspect blocked records and correct configuration before restarting. A changed policy fences old workers. Preserve the durable database across restarts. Run `npm run test:reconciliation` for the controlled provider journeys. Set `F4_TEST_POSTGRES_URL` to include an isolated PostgreSQL database in the same suite. Keep live Sentry before/after evidence separate from those deterministic tests.

Use the bounded connection summary for routine status. For an incident capture, export only the relevant collection with `node scripts/observability-diagnostics.mjs <connection-url> incidents > incidents.ndjson`; traverse other collections separately as required by the capture record. See [queue upgrades and diagnostic compatibility](queue-storage.md).
