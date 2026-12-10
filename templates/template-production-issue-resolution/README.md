# Production Issue Resolution

Send a production error or metric alert from Sentry or another monitoring tool. A Mastra agent reviews the incident and queues a Factory handoff when it finds a plausible defect. You can inspect the decision and its reason in the incident history.

## Why we built this

One checkout failure can trigger dozens of alerts. The template groups them into one incident and uses your service mapping to identify the repository that owns it.

## Prerequisites

- **[OpenAI API key](https://platform.openai.com/api-keys)**: set `OPENAI_API_KEY` in `.env` for pre-triage. To run model sessions in Factory, also add the key under **Settings → Providers**.
- **[Sentry integration](https://docs.sentry.io/integrations/integration-platform/webhooks/)**: set `SENTRY_PROJECT_ID`, `SENTRY_INSTALLATION_ID` and `SENTRY_CLIENT_SECRET` from your integration and project. Set `APPLICATION_REPOSITORY` to the application repository URL. For polling, also set `SENTRY_ORGANIZATION` and `SENTRY_AUTH_TOKEN`. [Connection setup](docs/observability.md)

## Quickstart 🚀

1. **Set up the template.** From the Mastra checkout, run the commands below. In a standalone copy, run the setup command from the project root.

   ```sh
   cd templates/template-production-issue-resolution
   npm run setup
   ```

   Setup creates `.env` and generates the encryption key. Add your OpenAI key and keep the encryption key with the database.

2. **Create a project.** Run `npm run dev`, open [Factory](http://127.0.0.1:4111) and create **Checkout incidents**. Copy the project ID from its URL.
3. **Connect the board.** Set `FACTORY_ORG_ID=local` and `FACTORY_PROJECT_ID` to the project ID in `.env`. Restart the server and open **Production issues** in the project.
4. **Connect monitoring.** Fill in the Sentry and repository values in `.env`. Review the shared application mapping in [`src/configs/observability.ts`](src/configs/observability.ts) and restart. The default connection is `checkout-sentry`, with service `checkout` on branch `main`. [Configure the sender and optional polling](docs/observability.md)

## Try it out

- Send a signed checkout error. Open `/observability/connections/<id>` as an organization administrator to see the decision. A `forward` decision queues a handoff.
- Resend the same occurrence. The count stays the same.
- Restart Factory and reopen **Checkout incidents**. The board and incident history persist.

## Customization

- Ask your coding agent to review `src/configs/observability-board.ts` and propose how to add a **Waiting for evidence** phase.
- Set `POLICY.ENVIRONMENTS` or `POLICY.SEVERITIES` in `.env`, or edit `src/configs/observability.ts` to add connections with individual policies. Shared defaults are optional; production and warning/error/fatal are used when omitted. [Configuration guide](docs/observability.md) · [Provider adapter guide](docs/provider-adapters.md)

Local development uses a file database. For Turso, Neon or PostgreSQL, see the [storage and deployment guide](docs/storage.md).

## About Mastra templates

Browse the [Mastra templates](https://github.com/mastra-ai/mastra/tree/main/templates) or read the [contribution guide](https://github.com/mastra-ai/mastra/blob/main/CONTRIBUTING.md).
