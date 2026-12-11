# Production Issue Resolution

Send a production error or metric alert from Sentry or another monitoring tool. Mastra groups related observations, records a pre-triage decision and sends eligible incidents to Factory for a cited investigation. A person can authorize a confirmed repair and inspect its tested revision and reviewed change request.

## Why we built this

One checkout failure can trigger dozens of alerts. The template groups them into one incident and uses your service mapping to identify the repository that owns it, while retaining the observations and earlier investigation when the issue recurs.

## Prerequisites

- **[OpenAI API key](https://platform.openai.com/api-keys)**: set `OPENAI_API_KEY` for pre-triage. Also enroll the key under Factory **Settings → Providers** for the operator running investigation sessions.
- **[Sentry integration](https://docs.sentry.io/integrations/integration-platform/webhooks/)**: set `SENTRY_PROJECT_ID`, `SENTRY_INSTALLATION_ID` and `SENTRY_CLIENT_SECRET` from your project and integration. For polling and on-demand evidence, also set `SENTRY_ORGANIZATION` and `SENTRY_AUTH_TOKEN` with issue read access. Set `APPLICATION_REPOSITORY` to the monitored GitHub repository URL. [Connection setup](docs/observability.md)
- **[Factory project and repository access](docs/storage.md#managed-execution)**: authorize source control for the dedicated target repository before investigation. Set `FACTORY_ORG_ID` and `FACTORY_PROJECT_ID` after creating the Factory project. Local development uses organization `local` and a file database; hosted execution requires attached storage and an authenticated account. Keep the generated `FACTORY_CREDENTIAL_ENCRYPTION_KEY` with that database. [Storage and deployment](docs/storage.md) · [Dedicated GitHub App setup](docs/operator-guide.md#configure-a-dedicated-github-app-for-hosted-factory)

## Quickstart 🚀

1. **Create the project**
   - Run `npx create-mastra@latest production-issue-resolution --template production-issue-resolution --no-install`, then `cd production-issue-resolution` when the template is available in the catalog. In a Mastra source checkout, open `templates/template-production-issue-resolution` instead.
2. **Set up the project**
   - Run `cp .env.example .env`, then `npm run setup` to install dependencies and generate the encryption key. Setup also creates `.env` if it is missing and preserves existing assignments.
   - Fill in the credentials described under Prerequisites. Leave `SENTRY_PROJECT_ID` blank until the Factory project exists.
3. **Create the Factory project**
   - Run `npm run dev`, open [Factory](http://127.0.0.1:4111) and create **Checkout incidents**. Enroll the operator's model provider and authorize source control.
   - Copy the project ID from its URL into `FACTORY_PROJECT_ID`; set `FACTORY_ORG_ID=local` for local operation.
4. **Connect monitoring**
   - Complete the Sentry and repository values, review the application mapping in [`src/configs/observability.ts`](src/configs/observability.ts) and restart. Open **Production issues** in **Checkout incidents**.
   - Send the shopping-list `error` scenario using the [operator guide](docs/operator-guide.md). Inspect its persisted decision at `/observability/connections/checkout-sentry`. A `forward` decision queues a native work item for investigation; the default remediation policy produces a report.

## Try it out

- Send the same scoped Sentry issue through webhook and polling. Confirm one incident and one Factory work item. [Capture both deliveries](docs/operator-guide.md#capture-duplicate-transport-another-provider-and-an-outage).
- Investigate the shopping-list latency scenario, then compare the same workload, units and sample count before and after an authorized repair. [Run the investigation](docs/operator-guide.md#capture-the-error-and-latency-journey).
- Send an external dependency failure. Inspect the report and confirm that no application source changed.
- Restore the isolated error after a repair, generate a fresh occurrence and inspect the original work item's retained investigation. [Capture recurrence](docs/operator-guide.md#capture-recurrence).

## Customization

- Ask your coding agent: “Explore this template and propose a plan to add a Waiting for evidence phase before making changes.” The editable board is in `src/configs/observability-board.ts`.
- Add a provider or specialize a connection's filters in `src/configs/observability.ts`. [Provider adapter guide](docs/provider-adapters.md) · [Configuration guide](docs/observability.md)

## Operator guide

Follow the [integrated walkthrough](docs/operator-guide.md) for approvals, evidence capture, matched benchmarks and recurrence. Use `F6_EVIDENCE_PATH=/absolute/external/capture.json npm run test:acceptance` to check recorded live relationships. Missing evidence fails; unit examples do not establish live acceptance. Production recovery stays unknown until observed.

## About Mastra templates

This template is developed in the [Mastra monorepo](https://github.com/mastra-ai/mastra/tree/main/templates).

[Want to contribute?](https://github.com/mastra-ai/mastra/blob/main/CONTRIBUTING.md)
