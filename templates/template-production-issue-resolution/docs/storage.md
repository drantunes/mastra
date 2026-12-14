# Storage and operation

## Backend selection

Setup and the CLI load `.env` relative to the project root. Injected environment variables take precedence over file values. The default local database is `mastra.db` in that root. `MASTRA_STORAGE_URL` can select another persistent `file:` URL.

| `DATABASE_PROVIDER` | Required connection variables            | Factory driver         |
| ------------------- | ---------------------------------------- | ---------------------- |
| `local`             | Optional `MASTRA_STORAGE_URL`            | `LibSQLFactoryStorage` |
| `turso`             | `TURSO_DATABASE_URL`, `TURSO_AUTH_TOKEN` | `LibSQLFactoryStorage` |
| `neon`              | `DATABASE_URL`                           | `PgFactoryStorage`     |
| `postgres`          | `DATABASE_URL`                           | `PgFactoryStorage`     |

When the selector is blank, one complete managed attachment wins over a partial alternative. Two complete attachments require an explicit selector. Incomplete or invalid selected credentials fail at startup. A deployment identified by `MASTRA_ENVIRONMENT_ID`, `MASTRA_ENVIRONMENT_NAME` or `MASTRA_PLATFORM_REGION` cannot fall back to a local file, even when `local` is selected. Production execution without an explicit selection also requires managed storage. Startup logs report both the selected provider and driver, without connection values.

The application uses one Factory storage backend for project data and Mastra agent state. Drivers provide the transactions used by project and board writes.

## Local operator and credentials

The default origin is `http://127.0.0.1:4111`. `HOST` may select `localhost` or `::1`; `PORT` may select another port. Open the exact configured origin. Other hostnames are refused. Local project and provider mutations require that exact `Origin`. A dedicated GitHub App can return through the signed OAuth callback in a top-level browser navigation. Local OAuth state signing derives a separate key from the persisted Factory encryption key.

A local HTTP client must send the origin on writes, for example:

```sh
curl http://127.0.0.1:4111/web/factory/projects \
  -H 'Origin: http://127.0.0.1:4111' \
  -H 'Content-Type: application/json' \
  --data '{"name":"Checkout incidents"}'
```

Local access resolves to user `local` in organization `local`. Enroll your OpenAI key in Factory's provider settings for this operator. The server's `OPENAI_API_KEY` assignment does not automatically enroll an account or grant a hosted account access to shared credentials. Provider settings return credential status, not the stored key. Account credentials use AES-256-GCM encryption through Factory's public encryption extension.

`FACTORY_CREDENTIAL_ENCRYPTION_KEY` must contain a base64-encoded 32-byte key. `npm run setup` generates one if the scaffolded `.env` omits it or leaves it blank. Repeated and concurrent setup keep the same key and preserve other assignments. Setup serializes access with `.mastra/setup.lock`. If a terminated setup leaves this directory behind, confirm that setup is no longer running, remove that directory, and retry.

Local repository sandboxes receive only environment variables needed for the user's shell, locale and TLS. OpenAI, Sentry, database and encryption credentials stay on the server.

## Project-scoped board

Create a Factory project first. Set `FACTORY_ORG_ID` and `FACTORY_PROJECT_ID` together, using `local` for the local organization. Restart to register the `observability` board through `factory.upsertBoard()` for that project alone. The project must already exist under the configured organization.

The board starts at Received. Investigating uses Factory's bundled `factory-triage` runner, and Human review is a resting phase. Board registration preserves unrelated boards and projects. Monitoring intake, evidence retrieval and automatic handoffs are separate application extensions.

## Managed execution

Attach Turso, Neon or PostgreSQL and set the variables in the table. Keep `FACTORY_CREDENTIAL_ENCRYPTION_KEY` stable across deployment replicas and restarts. Configure the authorized organization and Factory project IDs to install the board.

Platform deployment indicators, or `NODE_ENV=production` outside `mastra dev`, disable the local identity. Factory then configures its default Platform authentication and managed sandbox. Enroll model credentials in the signed-in Factory account's settings and authorize a source-control connection before repository operations. Hosted deployment and live model sessions require their own verification.

A managed deployment runs the built server with `node .mastra/output/index.mjs` and the dependencies packaged by `npm run build`. The source project’s `npm start` uses the Mastra CLI and requires its development dependencies.

## Restart and recovery

Restart with the same persistent database, encryption key and project configuration. Roll back application code together with its existing persistent database and key; do not generate a replacement key over encrypted credentials. Back up the database and key according to the chosen provider's procedure.

## Checks

Run commands from this template directory. The independently packaged monitored application under `examples/monitored-app` has separate checks.

- `npm run test:unit` verifies selection rules, local boundaries, environment loading and repeat-safe setup.
- `npm run typecheck` and `npm run format:check` verify types and formatting.
- `npm run test:integration:postgres` is the local acceptance check, verified with file-backed LibSQL and PostgreSQL 16. It rebuilds the application and checks project and board persistence across fresh processes, local credential enrollment, cross-origin mutation refusal and invalid managed startup. Set `F1_TEST_POSTGRES_URL` to a dedicated PostgreSQL test database.
- `npm run test:integration` also includes the attached Turso and Neon restart tests for Mastra Platform validation. Those attached environments and hosted execution have not yet been verified. The full suite requires `F1_TEST_TURSO_URL`, `F1_TEST_TURSO_TOKEN`, `F1_TEST_NEON_URL` and `F1_TEST_POSTGRES_URL`; missing attachments fail explicitly.
- Integration tests create and delete only their own test projects and do not call a model. The local acceptance script explicitly excludes the Turso and Neon subtests.

Tests isolate server environment variables and use disposable local roots. `F1_TEST_BACKENDS` does not affect the full suite.
