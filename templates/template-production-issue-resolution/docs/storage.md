# Storage and operation

## Backend selection

Setup and the CLI resolve `.env` relative to the project root. Injected environment variables take precedence over file values. Mastra reloads changes to `.env` during development. To skip dotenv loading for `dev`, `build` or `start`, set `MASTRA_SKIP_DOTENV=1` or `MASTRA_SKIP_DOTENV=true` in the calling environment.

The default local database is `mastra.db` in the project root. `MASTRA_STORAGE_URL` can select another persistent `file:` URL.

| `DATABASE_PROVIDER` | Required connection variables            | Factory driver         |
| ------------------- | ---------------------------------------- | ---------------------- |
| `local`             | Optional `MASTRA_STORAGE_URL`            | `LibSQLFactoryStorage` |
| `turso`             | `TURSO_DATABASE_URL`, `TURSO_AUTH_TOKEN` | `LibSQLFactoryStorage` |
| `neon`              | `DATABASE_URL`                           | `PgFactoryStorage`     |
| `postgres`          | `DATABASE_URL`                           | `PgFactoryStorage`     |

When the selector is blank, one complete managed attachment wins over a partial alternative. Two complete attachments require an explicit selector. Incomplete or invalid selected credentials fail at startup. A deployment identified by `MASTRA_ENVIRONMENT_ID`, `MASTRA_ENVIRONMENT_NAME` or `MASTRA_PLATFORM_REGION` cannot fall back to a local file, even when `local` is selected. Production execution without an explicit selection also requires managed storage. Startup logs report both the selected provider and driver, without connection values.

The application uses one Factory storage backend for project data and Mastra agent state. Drivers provide the transactions used by project and board writes.

## Factory migrations

For a new local installation, run `npm run setup`, configure `.env` and run `npm run dev`. Development startup initializes the Factory migration journal and registers new projects on the next startup or reload. Setup itself does not connect to a database.

For managed databases, existing projects without a migration journal and Factory upgrades, inspect the database from the template root before applying pending migrations. Use the same environment and credential encryption key as the server. Check the target database and back up existing data before applying migrations.

```sh
npm run migrate -- --status
npm run migrate -- --dry-run
npm run migrate
npm run migrate -- --status
```

The first two commands inspect the selected store. The third applies pending Factory migrations across its projects. Run it once per database and confirm every entry shows `done`. The command closes storage without starting the server or intake workers. Server startup reports pending migrations.

For automation, append `--json` to the arguments after `--`. An apply exit code of 2 means work remains. Inspect blocked entries and retry after their prerequisites finish. Exit code 3 means another runner holds the lease. Wait for it to finish and check status again.

## Local operator and credentials

The default origin is `http://127.0.0.1:4111`. `HOST` may select `localhost` or `::1`; `PORT` may select another port. Open the exact configured origin. Other hostnames are refused. Local project and provider mutations require that exact `Origin`. A dedicated GitHub App can return through the signed OAuth callback in a top-level browser navigation. Local OAuth state signing derives a separate key from the persisted Factory encryption key.

A local HTTP client must send the origin on writes, for example:

```sh
curl http://127.0.0.1:4111/web/factory/projects \
  -H 'Origin: http://127.0.0.1:4111' \
  -H 'Content-Type: application/json' \
  --data '{"name":"Service incidents"}'
```

Local access resolves to user `local` in organization `local`. Enroll your OpenAI key in Factory's provider settings for this operator. The server's `OPENAI_API_KEY` assignment does not automatically enroll an account or grant a hosted account access to shared credentials. Provider settings return credential status, not the stored key. Account credentials use AES-256-GCM encryption through Factory's public encryption extension.

`FACTORY_CREDENTIAL_ENCRYPTION_KEY` must contain a base64-encoded 32-byte key. `npm run setup` generates one if the scaffolded `.env` omits it or leaves it blank. Repeated and concurrent setup keep the same key and preserve other assignments. Setup serializes access with `.mastra/setup.lock`. If a terminated setup leaves this directory behind, confirm that setup is no longer running, remove that directory, and retry.

Local repository sandboxes receive only environment variables needed for the user's shell, locale and TLS. OpenAI, Sentry, database and encryption credentials stay on the server.

## Project-scoped board

Create a Factory project first. Set `FACTORY_ORG_ID` and `FACTORY_PROJECT_ID` together, using `local` for the local organization. Restart to register the `observability` board through `factory.upsertBoard()` for that project alone. The project must already exist under the configured organization.

The board starts at Received. Investigating uses Factory's bundled `factory-triage` runner, and Human review is a resting phase. Board registration preserves unrelated boards and projects. Monitoring intake, evidence retrieval and automatic handoffs are separate application extensions.

## Managed execution

Attach Turso, Neon or PostgreSQL and set the variables in the table. Keep `FACTORY_CREDENTIAL_ENCRYPTION_KEY` stable across deployment replicas and restarts. Configure the authorized organization and Factory project IDs to install the board.

Platform deployment indicators, or `NODE_ENV=production` outside `mastra dev`, disable the local identity. Factory then configures its default Platform authentication and managed sandbox. Enroll model credentials in the signed-in Factory account's settings and authorize a source-control connection before repository operations.

A managed deployment runs the built server with `node .mastra/output/index.mjs` and the dependencies packaged by `npm run build`. The source project’s `npm start` uses the Mastra CLI and requires its development dependencies.

## Restart and recovery

Restart with the same persistent database, encryption key and project configuration. Roll back application code together with its existing persistent database and key; do not generate a replacement key over encrypted credentials. Back up the database and key according to the chosen provider's procedure.

## Storage tests

Use isolated test databases. Both commands rebuild the server and test persistence across restarts.

| Command                             | Required variables                                                                                         |
| ----------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| `npm run test:integration:postgres` | `FACTORY_TEST_POSTGRES_URL`                                                                                |
| `npm run test:integration`          | `FACTORY_TEST_POSTGRES_URL`, `FACTORY_TEST_TURSO_URL`, `FACTORY_TEST_TURSO_TOKEN`, `FACTORY_TEST_NEON_URL` |
