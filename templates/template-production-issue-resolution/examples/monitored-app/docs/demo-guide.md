# Shopping list demonstration

## Configuration and deployment

Run all npm commands in this application directory. The application uses Next.js, React and `@libsql/client`. `npm run setup` performs installation and local preparation in one command. Use `npm run dev` locally or `npm run build` followed by `npm start` for a production server. `npm run format:check` checks formatting; `npm run check` checks types and builds; `npm run test:unit` and `npm run test:integration` run the separate native Node suites.

The app has one shared shopping list. Names are limited to 80 characters and quantities to 1–99. The HTTP API supports list, add, purchase status and removal. It does not need a running Factory service. The list and purchase status are stored in the database, never process memory.

For Vercel, import the standalone application repository with the application at its root, choose Next.js, and retain the package's build command and npm lockfile. Set a managed `libsql://` database URL and its token in server environment variables. A `file:` database is for a persistent local checkout; an ephemeral deployment filesystem cannot preserve it across instances. No extra Vercel configuration is required. Configure an isolated project; this example has no household authentication.

| Variable                  | Meaning                                                                                                                            |
| ------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| `TURSO_DATABASE_URL`      | `file:.data/shopping.db` locally, or the managed Turso URL for hosting.                                                            |
| `TURSO_AUTH_TOKEN`        | Server-only database token; empty for the local file.                                                                              |
| `SENTRY_DSN`              | Ingestion DSN for the isolated Sentry project. Empty disables sending.                                                             |
| `SENTRY_ENVIRONMENT`      | Environment shared with the observability connection, such as `demonstration`.                                                     |
| `SENTRY_RELEASE`          | Release matching the deployed revision. Change it for each repair/replay deployment.                                               |
| `SENTRY_SERVICE`          | Service tag shared with the connection and repository mapping.                                                                     |
| `DEMO_SCENARIOS_ENABLED`  | Set exactly `true` to enable operator scenarios and the supplier fixture.                                                          |
| `DEMO_OPERATOR_TOKEN`     | At least 32 bytes of random secret, used only on the server and operator requests.                                                 |
| `DEMO_SUPPLIER_TOKEN`     | Separate server-only secret of at least 32 bytes for the configured supplier and its fixture; must differ from the operator token. |
| `DEMO_SUPPLIER_URL`       | Fixed supplier URL; defaults to the local `/api/demo-supplier` route. Set the HTTPS fixture URL for hosting.                       |
| `DEMO_SUPPLIER_AVAILABLE` | Set `true` on the controlled supplier fixture to verify recovery; default is a 503 response.                                       |

Configure these variables before starting the process. Restart or redeploy after changing them. Never use `NEXT_PUBLIC_` names for the operator, supplier or database tokens. Use the same Sentry project, release, environment, service and repository path in the monitoring template. This package emits Sentry observations; webhook/poll intake and Factory routing belong to the template.

## Operator requests

Generate a random token (for example with `node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))"`), put it in the server's `.env`, and provide the same value through the operator shell's `DEMO_OPERATOR_TOKEN`. Generate a second independent token for `DEMO_SUPPLIER_TOKEN` and configure that value on the controlled supplier fixture as well. The application refuses a missing, short or reused operator token for supplier calls. Set `DEMO_SCENARIOS_ENABLED=true` only in the demonstration environment. Keep the token out of browser code and URLs.

With the server running, trigger one scenario:

```sh
curl --fail-with-body http://localhost:3000/api/scenarios/error \
  -H "Authorization: Bearer $DEMO_OPERATOR_TOKEN" \
  -H 'Content-Type: application/json' \
  --data '{"workload":6}'
```

Replace `error` with `latency` or `external-dependency`. No ordinary list action invokes a scenario. Disabled or incompletely configured endpoints return 404; missing or incorrect authorization returns 401. Each process accepts at most six scenario calls per minute and one in flight. The request body is bounded to 1024 bytes, and workload must be an integer from 1 to 6. The limiter is local to a process; use deployment access controls if a shared global budget is needed.

Each response includes a fresh `requestId`, scenario, workload, status, `durationMs`, `traceId` and `spanId`. Sentry receives the scenario transaction name (`demo.error`, `demo.latency` or `demo.external-dependency`), release/environment, service and request ID tags. Streamed spans explicitly carry `demo.request_id`, `demo.service`, `demo.scenario`, `demo.workload` and `demo.duration_ms`; the returned trace/span IDs link the response to its performance segment and any error event. The SDK's `eventId`, when present, identifies an occurrence; an ID alone is not confirmation of provider delivery. Verify it in Sentry. With no DSN, the application and scenarios still run locally without sending observations. Grocery names, request authorization and database configuration are not included in explicit telemetry.

| Scenario              | Repeated input and observation                                                                                                           | Investigation                                                                                                                                   |
| --------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| `error`               | Workload 6; an item-summary mapper throws `TypeError`.                                                                                   | Correct the missing product field access and add a regression test for the same input.                                                          |
| `latency`             | Workload 6; six serial 30 ms lookups produce a span and a warning observation. Measure `demo.duration_ms` in milliseconds for every run. | Compare several matched runs. Batch or parallelize the independent lookups and retain the same workload and timing boundary.                    |
| `external-dependency` | Workload 6; an HTTP request to the configured supplier fixture observes its actual 503 status.                                           | Identify the separate supplier boundary and report the outage. Change fixture availability to verify recovery without editing application code. |

The supplier request has a 500 ms timeout, follows no redirects, reads no upstream body, and makes no retries. It sends only the separate supplier token to the fixed, trusted configured URL; the operator credential remains at the application boundary; never configure a live supplier endpoint. HTTPS is required except for loopback HTTP. The bundled supplier route authenticates only the supplier token and returns controlled JSON. For a different local port, update the fixed URL as well. Test timeout with a controlled local service that withholds its response. Set `DEMO_SUPPLIER_AVAILABLE=true` and restart the fixture to verify `status: ok`; restore it to `false` to repeat the failure.

## Dedicated repository and source baseline

After the template app has a committed baseline, export only this directory with `git subtree split --prefix=templates/template-production-issue-resolution/examples/monitored-app <template-commit>` from the monorepo. Place that resulting commit at the root of a dedicated demonstration repository. Record both commit IDs. Point Vercel and Factory's target repository mapping at this dedicated repository, with an application path of `.`. Remote publication requires the owner's authorization.

In the dedicated checkout, tag the faulty version `demo-baseline`, then designate the checkout:

```sh
git config --local demo.monitoredApp true
```

Run repairs on demonstration branches. The replay command intentionally refuses to run inside the template's monorepo. Keep the fixed scenario committed before restoring it. The selected fault region must match the committed repair in the working file and index. Unrelated edits, including changes elsewhere in the same source file, are left untouched.

After verifying the repair with the same input, restore one scenario:

```sh
npm run scenario:restore -- error --baseline demo-baseline
```

The helper restores only the uniquely marked fault region in `src/scenarios/error.mjs` from that versioned baseline, including its adjacent English explanation. For `latency` or `external-dependency`, it restores only the corresponding marked region. Text outside the markers is preserved byte for byte. Every baseline is resolved to an immutable commit before reading. An unknown scenario, missing ref/file, symbolic link, ambiguous marker, staged fault-region edit, uncommitted selected repair, wrong checkout or missing annotated baseline stops the command before source changes.

The helper pins the fixed HEAD under `refs/demo/fixes/<fixed-commit>` and prints its revision, baseline revision and selected path. It creates a working-tree change for review; it does not stage, commit, push, deploy, reset a branch, modify another source file, touch `.data/`, or change incident history. Repeat the exact command: it reports `changed: false`. Review and commit the replay source separately, run the package checks and redeploy through the authorized deployment workflow. The earlier fix remains recoverable through its preserved ref. Keep both fault-region markers in a repair. Changing or duplicating markers is ambiguous and the helper refuses it.

For the dependency scenario, the expected resolution is a report and recovery, so no code repair is needed. Its baseline remains a no-op unless the operator has deliberately changed and committed the selected fixture source.

## Before, after and replay evidence

Keep an operator run record outside this package. For each observation record:

- Template commit, standalone app commit, baseline commit and deployed release.
- Scenario, request ID, input workload, status, `durationMs`, Sentry event/trace URL and observation time.
- Factory work item ID, investigation outcome and repair commit, when a repair is appropriate.
- The same input after the repair, followed by the restore command result, replay commit/release and fresh occurrence reference.

For latency, keep workload 6 and `demo.duration_ms` across faulty, fixed and replay runs. Use multiple observations under comparable deployment conditions; include cold-start and provider delivery uncertainty in the run record. A faster response alone does not prove a deployed fix.

Replay makes a fresh application request. Sentry can group it under the original issue because the scenario fingerprint stays stable. In that case, report the same Factory work item and the new occurrence. Request another investigation through the approved board workflow on that card when needed; do not create a duplicate card merely to repeat the demonstration. Provider ingestion, deployed application behavior and the Factory result require separate live evidence. Local deterministic checks do not establish those outcomes.
