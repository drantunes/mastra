# Monitored app

This optional Next.js shopping list sends controlled errors, latency measurements and supplier failures to Sentry. Use an isolated deployment. The list is shared and has no sign-in.

## Deploy

1. Copy this directory to the root of a dedicated GitHub repository. Commit the source and lockfile, excluding local secrets and data. Tag the initial commit with `git tag demo-baseline` if you plan to replay a fault.
2. Import that repository into Vercel as a Next.js project. Keep the default npm build settings. For local use, run `npm run setup` and edit `.env`.
3. Set the server variables below. Deploy or run `npm run dev` locally at [localhost:3000](http://localhost:3000).

| Variable                                     | Value                                                                                           |
| -------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| `TURSO_DATABASE_URL`, `TURSO_AUTH_TOKEN`     | Hosted Turso URL and token. Locally, keep `file:.data/shopping.db` and a blank token.           |
| `SENTRY_DSN`                                 | DSN for the demo Sentry project                                                                 |
| `SENTRY_ENVIRONMENT`                         | An environment allowed by the template's `POLICY.ENVIRONMENTS`                                  |
| `SENTRY_RELEASE`                             | Deployed revision. Update for each deployment.                                                  |
| `SENTRY_SERVICE`                             | Sentry project slug, matching `APPLICATION.SERVICE`                                             |
| `DEMO_SCENARIOS_ENABLED`                     | `true` only in the isolated demo environment                                                    |
| `DEMO_OPERATOR_TOKEN`, `DEMO_SUPPLIER_TOKEN` | Two distinct secrets. Run `openssl rand -hex 32` once per token.                                |
| `DEMO_SUPPLIER_URL`                          | `https://<demo-host>/api/demo-supplier` on the deployed app. Keep the loopback default locally. |
| `DEMO_SUPPLIER_AVAILABLE`                    | `false` to simulate an outage                                                                   |

## Connect the template

In [Production Issue Resolution](https://github.com/mastra-ai/mastra/blob/main/templates/template-production-issue-resolution/README.md), connect the same Sentry project. Link the dedicated repository and branch in Factory. Set `APPLICATION_REPOSITORY` to its GitHub URL and `APPLICATION.PATH=.` in the template. Restart the template.

[Send a demo request](docs/demo-guide.md) to trigger an incident. Ordinary shopping list actions do not trigger scenarios.
