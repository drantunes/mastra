# Contributing

This template is maintained in the [Mastra monorepo](https://github.com/mastra-ai/mastra/tree/main/templates/template-document-digitalization). Follow the [contribution guidelines](https://github.com/mastra-ai/mastra/blob/main/CONTRIBUTING.md) and open a pull request against the monorepo. Accepted changes sync to the standalone repository.

Keep credentials, source documents, databases, and exports out of source control.

## Verify changes

Use Node.js 24 (see `.nvmrc`) and run these commands from the template directory. For the integration tests, install PostgreSQL and put `initdb` and `postgres` on your `PATH`. Run as a regular user. The suite starts a temporary database and local HTTP servers for Reducto and Google. You can leave `.env` unset.

```sh
npm ci
npm run typecheck
npm run format:check
npm test
npm run build
```

For a quick check without PostgreSQL, run `npm run test:unit`.

## Verify a Reducto export

After the [local walkthrough](README.md), copy the revision ID from `work-orders/exports/<revision-id>/document.json`. Run the following command from the project root, replacing `REVISION_ID` with that ID.

```sh
npm run test:live -- local REVISION_ID
```

This checks the Reducto job, delivery receipt in `.mastra/mastra.db`, and exported ticket `MW-4186` for the sample work order. It reads existing results without uploading the document again.

## Hosted checks for maintainers

Running `npm run test:live` without arguments verifies two hosted deployments. Keep the plan, snapshots, and credentials outside the repository.

1. Set `DOCUMENT_LIVE_AUTHORIZED=1`, `DOCUMENT_LIVE_PLAN` (the path to a private JSON plan), `DOCUMENT_LIVE_EVIDENCE_KEY` (64 hexadecimal characters), and the access variables in [readAccess](scripts/live-evidence.ts).
2. In the [plan](scripts/test-live.ts), set `localOrder.workspace` to the local project root and `localOrder.revisionId` to the sample revision ID. The `turso` and `postgres` entries follow [targetSchema](scripts/live-evidence.ts).
3. For Turso, save the signed output of `node scripts/test-live.ts capture turso before-restart` to the plan's `before` file. After the restart, repeat with `after-restart` for `after`. Substitute `postgres` for the second target.
