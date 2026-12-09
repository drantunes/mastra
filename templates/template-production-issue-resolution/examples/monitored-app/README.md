# Shopping list

Keep a household grocery list, mark items as purchased and return to the same saved list later. An operator can exercise three bounded monitoring scenarios and investigate their Sentry observations with the separate Production Issue Resolution template.

## Why we built this

A small application makes an investigation easier to follow: the list stays useful while an operator compares a failing summary, a slow operation and an unavailable supplier.

## Prerequisites

- Local operation uses an on-disk database automatically. For hosted operation, set `TURSO_DATABASE_URL` and server-only `TURSO_AUTH_TOKEN` for your Turso database.
- Sentry is optional for using the list. To send observations, set `SENTRY_DSN`, `SENTRY_ENVIRONMENT`, `SENTRY_RELEASE` and `SENTRY_SERVICE` for an isolated demonstration project. Match these values to your observability connection and repository mapping.
- Operator scenarios are disabled by default. Set distinct server-only `DEMO_OPERATOR_TOKEN` and `DEMO_SUPPLIER_TOKEN` secrets of at least 32 bytes when enabling them. Their access and replay setup are covered in the [demo guide](docs/demo-guide.md).

## Quickstart 🚀

1. **Open the companion application**
   - From the template, change directory to `examples/monitored-app`.
2. **Set up the application**
   - Run `npm run setup`. This installs the locked dependencies, creates the local data directory and copies `.env.example` to `.env` if needed.
3. **Start the application**
   - Run `npm run dev` and open [the shopping list](http://localhost:3000).
   - Add “Strawberries” with quantity 2, mark it as purchased, then reload. Your item and its purchase status remain saved.

## Try it out

- Add a few groceries, mark them as purchased and remove an item you no longer need.
- Restart the server and return to your list. The local database is under `.data/`.
- Follow the [demo guide](docs/demo-guide.md) to compare the same scenario before a repair, after a repair and after restoring its original source.

## Customization

- Ask your coding agent: “Explore this app and propose a plan for separate household lists with access control.”
- Replace the operator-controlled supplier fixture with your approved test service. Its URL stays in server configuration.

This application runs independently of Mastra Factory. It contains a shared demonstration list; deploy it in an isolated environment and use a managed database for persistence across hosted application instances.
