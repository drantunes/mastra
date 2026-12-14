# Local functional proofs

Run `npm run test:unit` and `npm run test:integration` from the app directory with Node 24, Git 2.28 or later on PATH and installed npm dependencies. Integration tests need permission to bind loopback HTTP ports. They do not need external accounts, credentials, Factory or a remote database.

On Windows, all three commands require Developer Mode or permission to create symbolic links. The browser and integration fixtures create a directory symlink, and the replay unit test creates a file symlink.

The three integration test names match the F5 acceptance proofs:

- `shopping_list_persists_across_requests` sends real list HTTP requests and restarts Next twice against the same local libSQL file, proving purchase status and deletion survive fresh processes.
- `demo_scenarios_emit_distinguishable_observations` separates disabled/unauthorized traffic from the three authorized scenarios. A loopback Sentry receiver decodes real SDK envelopes and checks exception type, source frames, request/release/environment/service scope, fingerprints and latency measurements. Performance evidence must be a real transaction or streamed span segment; a warning message alone fails. The controlled supplier is reached over real HTTP, reports 503 and recovers to 200 after an availability change.
- `restored_demo_scenario_reproduces_fault_after_fix` commits the baseline and a working repair in a temporary standalone Git checkout, verifies the repair through a fresh Next process, invokes the shipped replay CLI twice and observes a fresh exception/performance occurrence. All stages use workload 6. Latency uses three measurements per stage and compares median `demo.duration_ms` in milliseconds. The fixed commit/ref, index, unrelated committed/staged/dirty lines in the same file, another file, saved list and an operator-owned history file must survive.

Each proof owns a temporary app copy, cache, database and processes; it excludes the developer's `.env`, `.data`, `.git` and `.next`. Processes stop and temporary files are removed on success or failure. Diagnostics record sanitized local observation IDs, revision IDs, timing samples and envelope types.

The Sentry receiver replaces only the provider's ingestion edge. Next, the real Sentry SDK, HTTP transport, source scenarios, libSQL driver and replay command execute unchanged. With SDK 11, span v2 attributes must explicitly carry `demo.request_id`, `demo.service`, `demo.scenario`, `demo.workload` and `demo.duration_ms`; release/environment are asserted from the SDK envelope.

These local proofs establish emission and persistence, not delivery into a hosted Sentry project, provider issue grouping, a real Factory card/history or deployed recovery. Record those separately in the live walkthrough.

Run `npx playwright install chromium` and `npm run test:browser` to exercise the form in a browser. With local Google Chrome, use `PLAYWRIGHT_CHANNEL=chrome npm run test:browser`. The fixture persists the POST in a disposable database and interrupts the following list read.
