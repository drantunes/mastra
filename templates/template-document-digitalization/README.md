# Document Digitalization

Turn PDFs and images from Google Drive or a server folder into Google Sheets rows or JSON files. Reducto extracts fields and citations. Mastra validates each record and pauses for review when a field fails a check.

<a class="inline-block mt-3" href="https://projects.mastra.ai/~/projects/create/https:/github.com/mastra-ai/template-document-digitalization" aria-label="Deploy to Mastra Platform"><img src="https://svgbutton.com/v1/button.svg?paddingX=2&paddingY=2" alt="Deploy to Mastra Platform" width="114" height="38" /></a>

## Why we built this

We built this template to help teams turn scans of printed documents and old paper records into accurate, structured data. A single misread digit can change a date or an invoice total, so reviewers can check flagged values against the original page before export.

## Prerequisites

- **[Reducto API key](https://studio.reducto.ai/api-keys)**. Set `REDUCTO_API_KEY` for document extraction.
- **[Database](https://mastra.ai/docs/mastra-platform/database)**. Attach a database and set `DATABASE_PROVIDER` to `turso`, `neon`, or `postgres`.
- **[Google connections](https://mastra.ai/docs/mastra-platform/connect)**. Grant read access to Drive and edit access to Sheets. Self-hosted servers can use [persistent folders](https://github.com/mastra-ai/mastra/blob/main/templates/template-document-digitalization/docs/deployment.md#use-server-folders) instead.
- **[Operator access](https://github.com/mastra-ai/mastra/blob/main/templates/template-document-digitalization/docs/deployment.md#authorize-operators)**. On Mastra Platform, set `MASTRA_ORGANIZATION_ID` and `MASTRA_PLATFORM_STUDIO_AUTH=disabled` to use the template's Mastra sign-in. On your own server, configure JWT access with `DOCUMENT_OPERATOR_AUTH`.

## Quickstart 🚀

1. **Create the project**
   - Use the deploy button above or run `npx create-mastra@latest document-digitalization --template document-digitalization --no-install`.
   - For the CLI install, run `cd document-digitalization`, then `npm ci`.
2. **Configure the deployment**
   - Set the credentials in your deployment environment or run `cp .env.example .env` and fill in the values.
   - Set [`DOCUMENT_PIPELINES`](https://github.com/mastra-ai/mastra/blob/main/templates/template-document-digitalization/docs/deployment.md#register-the-pipeline) to a JSON array with your input folder, destination, and fields. The default `[]` leaves scanning inactive.
3. **Process a document**
   - Deploy the configured server and add a work order PDF to the input folder. After the next scan, check Sheets for the ticket number or [review flagged fields](https://github.com/mastra-ai/mastra/blob/main/templates/template-document-digitalization/docs/operations.md#review-a-document).

## Try it out

- [Start a scan](https://github.com/mastra-ai/mastra/blob/main/templates/template-document-digitalization/docs/operations.md#start-a-scan) to process new files before the next scheduled scan.
- Correct a flagged ticket number and check the original value in the review history.
- Look for `duplicate` when the same pipeline processes an identical file under the same schema version.

## Customization

- Add `"equipmentSerialNumber"` to `fields` and add the corresponding worksheet header.
- Set [field rules](https://github.com/mastra-ai/mastra/blob/main/templates/template-document-digitalization/docs/deployment.md#choose-fields-and-validation-rules) to flag unexpected ticket formats for review.

## About Mastra templates

This official template is maintained in the [Mastra monorepo](https://github.com/mastra-ai/mastra) and synchronized to a standalone repository.

[Want to contribute?](https://github.com/mastra-ai/mastra/blob/main/templates/template-document-digitalization/CONTRIBUTING.md)
