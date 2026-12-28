# Production Issue Resolution

Turn monitoring alerts into investigations in Mastra Factory. Mastra groups related events, identifies the responsible repository and sends actionable incidents to Factory. Each investigation cites its evidence. You decide whether to authorize a fix.

<a class="inline-block mt-3" href="https://projects.mastra.ai/~/projects/create/https:/github.com/mastra-ai/template-production-issue-resolution" aria-label="Deploy to Mastra Platform"><img src="https://svgbutton.com/v1/button.svg?paddingX=2&paddingY=2" alt="Deploy to Mastra Platform" width="114" height="38" /></a>

## Why we built this

A single bug can trigger dozens of monitoring alerts. Grouping them into one incident gives the team one place to review the evidence, track a fix and revisit earlier findings if the error returns.

## Demo

<video controls width="640" height="360" src="https://res.cloudinary.com/mastra-assets/video/upload/v1797368531/Mastra_Factory_Sentry_spsrsm.mp4"></video>

## Prerequisites

- **[OpenAI API key](https://platform.openai.com/api-keys)**. Set `OPENAI_API_KEY` for pre-triage and enroll the key in Factory under **Settings → Providers** for investigations.
- **[Sentry](https://docs.sentry.io/api/events/list-an-organizations-issues/)**. For local polling, set `SENTRY_ORGANIZATION`, `SENTRY_PROJECT_ID` (numeric ID), `SENTRY_INSTALLATION_ID` (integration installation UUID) and `SENTRY_AUTH_TOKEN` with `event:read` access. Set `APPLICATION.SERVICE` to the project slug.
- **[GitHub access](https://github.com/mastra-ai/mastra/blob/main/templates/template-production-issue-resolution/docs/operator-guide.md#connect-factory-to-github)**. For local development, configure a dedicated GitHub App. Set `APPLICATION_REPOSITORY` to the repository URL and `APPLICATION.BRANCH` if the branch differs from `main`.

## Quickstart 🚀

1. **Create the project**
   - Run `npx create-mastra@latest production-issue-resolution --template production-issue-resolution --no-install`.
   - Run `cd production-issue-resolution`.
2. **Set up the project**
   - Run `npm run setup` to install dependencies, create `.env` and generate the credential encryption key.
   - Add the OpenAI key and GitHub App credentials to `.env`. Leave `SENTRY_PROJECT_ID` blank until the Factory project exists.
3. **Create a Factory project**
   - Run `npm run migrate` on a new local database. For an existing store, [inspect pending Factory migrations](https://github.com/mastra-ai/mastra/blob/main/templates/template-production-issue-resolution/docs/storage.md#factory-migrations) before applying them.
   - Run `npm run dev` and open `http://127.0.0.1:4111` in a new tab. Create **Service incidents**, enroll your model key and connect the repository.
   - In `.env`, set `FACTORY_ORG_ID=local` and copy the project ID from the Factory URL into `FACTORY_PROJECT_ID`.
4. **Start monitoring**
   - Fill in the remaining prerequisites, set `CONNECTION.MODE=poll` and [check your Sentry region and environment](https://github.com/mastra-ai/mastra/blob/main/templates/template-production-issue-resolution/docs/observability.md#sentry-polling). Restart `npm run dev`.
   - Trigger a test error in the monitored environment. After the next poll, open `http://127.0.0.1:4111/observability/connections/sentry/collections/incidents` in a new tab to check the decision. For a `forward` decision, open **Factory → Service incidents → Production issues** to read the investigation. The default policy only produces a report.

## Try it out

- [Enable webhooks alongside polling](https://github.com/mastra-ai/mastra/blob/main/templates/template-production-issue-resolution/docs/observability.md#sentry). Deliver the same issue both ways and check that Factory shows a single card.
- [Run the optional demo](https://github.com/mastra-ai/mastra/blob/main/templates/template-production-issue-resolution/examples/monitored-app/README.md). Trigger `external-dependency` and check that the investigation identifies the supplier outage without changing application code.
- [Review a proposed fix](https://github.com/mastra-ai/mastra/blob/main/templates/template-production-issue-resolution/docs/operator-guide.md#review-a-fix). Compare the verified commit with the pull request head. After verifying recovery, [move the card to **Confirmed resolution**](https://github.com/mastra-ai/mastra/blob/main/templates/template-production-issue-resolution/docs/operator-guide.md#confirm-recovery-in-factory) to resolve the linked Sentry issue.

## Customization

- Ask your coding agent, “Explore the monitoring configuration and propose a plan to route background jobs and API errors to different repositories before making changes.”
- [Map a service to a branch or subdirectory](https://github.com/mastra-ai/mastra/blob/main/templates/template-production-issue-resolution/docs/observability.md#map-an-application) or [connect another monitoring provider](https://github.com/mastra-ai/mastra/blob/main/templates/template-production-issue-resolution/docs/provider-adapters.md).

## Deployment

Use a Factory-enabled project with [persistent storage](https://github.com/mastra-ai/mastra/blob/main/templates/template-production-issue-resolution/docs/storage.md#managed-execution). Follow the [operator guide](https://github.com/mastra-ai/mastra/blob/main/templates/template-production-issue-resolution/docs/operator-guide.md) to connect GitHub, approve repairs and confirm recovery.

## About Mastra templates

This is an official Mastra template. Official templates live in the [Mastra monorepo](https://github.com/mastra-ai/mastra/tree/main/templates) and sync to standalone repositories.

[Want to contribute?](https://github.com/mastra-ai/mastra/blob/main/templates/template-production-issue-resolution/CONTRIBUTING.md)
