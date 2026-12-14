# Queue upgrades and bounded diagnostics

The authoritative incident, task, handoff, card binding and issue action JSON stays available through upgrades and rollback. New writers maintain `runnable` and `readyAt` on tasks, handoffs and issue actions, `cardId` on bindings, and `incident` on issue actions in the same connection transaction. `readyAt` is the later of retry due time and lease expiry. Selection orders by `readyAt`, then ID, and reads at most 32 candidates. The connection guard keeps selection, eligibility checks and lease acquisition atomic across workers on LibSQL and PostgreSQL. Expired leases reenter selection. Terminal work leaves it. A turn may retire stale candidates before a later turn reaches more work.

Production writes maintain the projections through Factory's public transactional storage API. Additive DDL creates the scheduling, card, connection-page and issue action indexes. The issue action index serves webhook and poll page intake and checks for newer decisions on the same incident.

## Upgrade with active writers

A new connection initially uses `compatibility` reads. During an upgrade, a connection that already indexed tasks, handoffs and bindings keeps using those indexes. Issue action reads use compatibility lookup until the new migration is active. Its status includes `legacyReadersIndexed` during this upgrade. Connections already using the incident lookup index need to backfill and activate checkpoint version 3 to enable indexed scheduling for issue actions.

As an organization administrator, use `POST /observability/connections/<id>/queue-index/<action>` with a JSON body. Local requests require the configured loopback `Origin`, as for other operator writes. The bounded summary exposes `queueIndex` mode, table, cursor, checked count, repaired count and completion state.

1. Deploy the new writers and additive schema. Leave readers in compatibility mode. Call `backfill` with `{"limit":100}` repeatedly until `complete` is true. Each transaction reads at most 250 rows from one collection. Its durable table/cursor checkpoint survives a process restart. Every row compares the old JSON scheduling/ownership projection with the new columns and repairs differences. New writers can continue; their changes share the connection guard with each batch.
2. Retire every old writer, including workers, webhook replicas and administration processes. Call `reconcile` with `{"writersMaintained":true}` to attest that all active writers now maintain every projection. This resets the scan to the start. Call `backfill` until complete again. The final pass covers old-writer inserts or updates behind the earlier cursor. Each row is checked for the projected fields relevant to its collection, including incident identity for issue actions.
3. Call `activate` with `{}`. Activation requires the completed final reconciliation for the new projection. Claims use the scheduling index, ownership uses the card index, and receipt intake and supersession read actions by connection and incident. Reconciliation selects pending issue actions in 32-row pages ordered by readiness.

For rollback, call `rollback` with `{}` **before** restarting old binaries. The original JSON remains intact and compatibility readers resume. To switch forward again, retire old writers and repeat final reconciliation from the start; activation refuses a rollback state. The extension does not drop or rewrite the authoritative records.

## Operator reads and captures

`GET /observability/connections/<id>` returns `format: "summary-v2"`, pause status, migration progress, polling health, capabilities, collection names and the detail URL template. It does not serialize historical collections.

`GET /observability/connections/<id>/collections/<collection>?limit=50` returns `{rows, nextCursor}`. Collections include `incidents`, `tasks`, `handoffs`, `investigations`, `investigationHistory`, `bindings`, `dispositions` and `issueActions`. `limit` is 1–100; the database reads at most limit plus one. Supply `cursor=<nextCursor>` for the next page. Cursors are scoped to connection and collection. Pages use immutable IDs in ascending order, so stable datasets traverse once without duplicate boundary rows. These are live keyset pages, not a database-wide snapshot: new rows sorting before a traversed boundary require a fresh traversal. Pause or quiesce writers when an exact capture needs a fixed dataset.

Capture only the required collection:

```sh
node scripts/observability-diagnostics.mjs http://127.0.0.1:4111/observability/connections/checkout incidents > incidents.ndjson
```

Omit the collection to print the summary. For an authenticated hosted session, supply the cookie through `OBSERVABILITY_ADMIN_COOKIE`; the tool does not print it or follow redirects. The exporter streams one page at a time and rejects repeated cursors.

| Previous consumer                                  | Migration                                                                                                                                                                               |
| -------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Normal administrator connection route              | Bounded summary by default; select a collection for detail.                                                                                                                             |
| `tests/helpers/intake-runtime.ts` aggregate helper | Reassembles its test-only aggregate by following bounded HTTP collection pages.                                                                                                         |
| Operator and provider guides                       | Point to summary or relevant collection pages and instruct callers to follow the cursor.                                                                                                |
| Capture tooling                                    | Existing capture verification reads supplied artifacts and has no HTTP snapshot dependency. The new diagnostic exporter produces summary JSON or collection NDJSON for those artifacts. |
| Existing HTTP clients requiring the old response   | Explicitly request `?format=legacy` while migrating. The opt-in response retains all historical arrays and is intentionally unbounded.                                                  |
| In-process `IntakeStorage.snapshot()` users        | Deprecated compatibility aggregation over collection pages; retained for existing tests and integrations. Use `summary()` or `detail()` for routine reads.                              |

## Regression evidence

Run `npm run test:queues` on Node 24. Set `QUEUE_TEST_POSTGRES_URL` to an isolated PostgreSQL database to run both backend cases. The suite also accepts `F3_TEST_POSTGRES_URL` or `F2_TEST_POSTGRES_URL`. It constructs a legacy schema, performs resumable backfill and final reconciliation, checks concurrent writes and rollback, races two storage instances 20 times for one runnable task among 10,000 completed tasks, recovers an expired lease, checks handoff ownership and replay/invalidation, and traverses bounded diagnostic pages.

The reconciliation suite exercises receipt, poll and supersession action reads with 10,000 unrelated actions. Run `npm run test:reconciliation` with `F4_TEST_POSTGRES_URL` set to a separate isolated PostgreSQL database to verify both backends.

The suite repeats the review's idle-claim measurement at 0, 1,000 and 10,000 completed tasks, with three warm-ups and nine measured calls. It records median claim latency and UTF-8 diagnostic summary bytes before HTTP framing, alongside the review's 19.33 ms and 1,477,059 bytes at 10,000. Queue row bounds, page bounds, exact claims, projection equality and index query plans are the regression assertions; host timing is diagnostic only. PostgreSQL plan checks disable sequential scans because tiny binding collections can otherwise legitimately prefer them. Hosted latency and throughput require separate evidence.
