# Document Digitalization

Configure a local or private Google Drive folder and a versioned document schema to extract structured values and citations from PDFs and images with Reducto. Mastra can scan the folder on demand or on a schedule. It saves extraction results in the application database, links identical documents within a pipeline and schema version, and sends validated records to local JSON or Google Sheets. Project operators can inspect the original evidence and resolve flagged fields before delivery.

## Why we built this

Different document types often use the same processing steps. Keeping each profile in typed configuration lets you change a schema or adapter without changing how the runtime starts or where it records work.

## Prerequisites

- Local setup creates a LibSQL database in `mastra.db`. Set `MASTRA_STORAGE_URL` to an absolute `file:` URL to store it elsewhere.
- For Turso, use `TURSO_DATABASE_URL` for the database URL and `TURSO_AUTH_TOKEN` for its token. [Turso database setup](https://docs.turso.tech/quickstart)
- For PostgreSQL or Neon, set `DATABASE_URL` to the connection string. Mastra Platform requires a managed database. Set `DATABASE_PROVIDER` to `turso`, `postgres`, or `neon` to select the connection explicitly.
- Set `REDUCTO_API_KEY` when configuring a Reducto pipeline. [Reducto API key setup](https://docs.reducto.ai/quickstart).
- Generate a bearer token for each local operator and set `DOCUMENT_OPERATOR_TOKENS` to enable manual scans and review. [Operator setup](docs/local-intake.md#configure-operator-access)
- Leave `OPENAI_API_KEY` blank when starting the base runtime.

## Quickstart 🚀

1. **Set up the template**
   - Open `templates/template-document-digitalization`. If you use nvm, run `nvm use` to load the template's `.nvmrc`.
   - Run `npm run setup`. It installs dependencies, copies `.env.example` to `.env` on the first run, and initializes storage.
2. **Start the dev server**
   - Run `npm run dev` and open [Mastra Studio](http://localhost:4111).
3. **Run discovery**
   - Send an authenticated `POST /document-scans` and inspect the returned discovery run. The base configuration reports zero scanned, queued, skipped, and failed items. [Local intake and scan commands](docs/local-intake.md#start-and-inspect-a-scan)

## Try it out

- Run `npm run demo` to process agreements and a purchase order locally. Compare a published record with the document held for review and read the aggregate quality report. [Offline demo guide](docs/offline-demo.md)
- Configure a local folder and correct a flagged field. Read the same revision again to see the original provider evidence and the reviewer’s changes. [Review a revision](docs/local-intake.md#review-a-revision)
- Set a different absolute `MASTRA_STORAGE_URL` and run setup to initialize a separate local registry. To run the built server with that registry, set `DATABASE_PROVIDER=local` and `DOCUMENT_AUTH_MODE=local`, run `npm run build`, then run `npm start`.
- Set `DATABASE_PROVIDER=postgres` and `DATABASE_URL` in `.env` and rerun setup. The setup output identifies the selected driver.

## Customization

- Ask your coding agent to plan a profile for a document you process. For example, “Define a maintenance report profile with a ticket number and equipment serial number. Explore the configuration contracts and propose a plan before making changes.”
- Register your document schema and adapters in `src/config/pipelines.ts`. The Reducto provider checks extraction schema compatibility at startup. To exercise private intake, authorized review, and restart recovery, configure the hosted agreement profile. [Private Google Drive and Sheets configuration](docs/google-intake.md) · [Managed agreement demo](docs/managed-demo.md)

## About Mastra templates

This template is maintained in the project's Mastra fork. [Document Digitalization source](https://github.com/drantunes/mastra/tree/feat/template-document-digitalization/templates/template-document-digitalization)
