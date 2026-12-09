# Production Issue Resolution

Receive signed production monitoring signals and use a Mastra pre-triage agent to decide which incidents warrant investigation. Keep normalized facts, decisions and pending Factory handoffs across restarts using a local database, Turso, Neon or PostgreSQL.

## Why we built this

Production investigations need durable context and a clear place for human review. This template groups repeated observations, filters noise using trusted application policy, and preserves an incident brief for review. A plausible defect produces a pending native handoff; expected events and insufficient evidence retain their reasons in local history.

## Prerequisites

- **[OpenAI API key](https://platform.openai.com/api-keys)**: set `OPENAI_API_KEY` in `.env`. Factory also requires a key enrolled for your local operator in **Settings → Providers** before running model sessions.
- Local setup generates `FACTORY_CREDENTIAL_ENCRYPTION_KEY`. Keep this key with the database when restarting or restoring the installation.
- To receive monitoring signals, configure a Sentry integration client secret or a separate generic webhook signing key for each connection. Follow [connection setup and signing](docs/observability.md). The pre-triage agent uses the server-side OpenAI key.
- Managed storage is optional locally. See [storage and deployment configuration](docs/storage.md) for the required attachment variables.

## Quickstart 🚀

1. **Open the project**
   - From the Mastra checkout, run `cd templates/template-production-issue-resolution`.
   - For a standalone copy, open its root directory, where this README and `package.json` are located.
2. **Set up the project**
   - Run `npm run setup` to install dependencies and create `.env` from `.env.example`. Existing environment values are preserved, and a missing or blank encryption key is generated once.
   - Fill in the credentials described under Prerequisites.
3. **Create a Factory project**
   - Run `npm run dev` and open [Factory](http://127.0.0.1:4111).
   - The local operator signs in automatically. Create a project named **Checkout incidents** and save its project ID from the project URL.
   - In `.env`, set `FACTORY_ORG_ID=local` and `FACTORY_PROJECT_ID` to that ID, then restart the server.
4. **Open the board**
   - Open **Checkout incidents** and select **Production issues**. The project retains the same identity after the restart, and its board contains **Received**, **Investigating**, **Human review** and **Closed** phases.
   - Before starting a model session, add your OpenAI key in Factory's **Settings → Providers** for the local operator. Factory stores account credentials encrypted in the configured database.

5. **Connect monitoring**
   - Copy [the connection example](docs/observability.example.json), fill in your trusted application mapping, set `OBSERVABILITY_CONFIG_PATH` in `.env`, and restart. Follow the [intake guide](docs/observability.md) for the provider signing contract.
   - Send a signed incident and inspect its disposition and pending handoff through the authenticated connection endpoint. Card delivery and repository investigation are separate from this intake.

## Try it out

- Restart `npm run dev` and reopen **Checkout incidents**. Its project ID and Production issues board remain the same.
- Create a second project. The Production issues board is installed only for the project configured in `.env`.
- Create an operator-owned board in another project, then restart. It keeps its own phases and behavior.
- Resend one signed monitoring occurrence. Its grouped count and pre-triage work remain stable.
- Compare a plausible defect, expected validation rejection and ambiguous signal in the connection history.

## Customization

- Ask your coding agent, “Explore the Production issues board and propose a plan to add a waiting-for-evidence phase before changing the code.” Its definition is in `src/configs/observability-board.ts`.
- Add a monitoring source using the [provider adapter guide](docs/provider-adapters.md). Configure filters, count/sample thresholds, cooldown and investigation budgets in the connection file.
- Select a managed database in `.env` using [the storage guide](docs/storage.md). Keep the encryption key unchanged when moving the database and its stored credentials.

## Local access

Factory binds to `127.0.0.1:4111` by default. Open that exact origin. Local access uses a single operator and organization, both named `local`, with no external account. Requests must use the configured loopback host; writes must include the same local `Origin`. Repository commands receive an explicit environment allowlist that excludes application credentials.

`npm run dev` is the verified local entry with the local operator and default file database. `npm run build` creates the production artifact, and `npm start` launches it with production configuration. Managed deployments retain Platform authentication and sandbox configuration. [Configure storage, restore state, and run checks](docs/storage.md).

## About Mastra templates

This template lives in the [Mastra monorepo](https://github.com/mastra-ai/mastra/tree/main/templates).

[Want to contribute?](https://github.com/mastra-ai/mastra/blob/main/CONTRIBUTING.md)
