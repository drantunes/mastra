# Document Digitalization

Extract names, dates, amounts, and other details from old paper records scanned as PDFs or images. Reducto reads each page and returns the fields you choose with citations. Mastra checks the values, pauses for review when a check fails, and saves validated records as JSON files or rows in Google Sheets.

<a class="inline-block mt-3" href="https://projects.mastra.ai/~/projects/create/https:/github.com/mastra-ai/template-document-digitalization" aria-label="Deploy to Mastra Platform"><img src="https://svgbutton.com/v1/button.svg?paddingX=2&paddingY=2" alt="Deploy to Mastra Platform" width="114" height="38" /></a>

## Why we built this

Scanning old documents preserves the pages, but getting the information you need from them can still take hours. Whether you’re looking for dates in contracts, totals on invoices, or names in archived forms, you may have to open hundreds of files and copy each value by hand. We built this template so you can choose which details to extract across a collection and check flagged values against the original scans before export.

## Demo

<video controls width="640" height="360" src="https://res.cloudinary.com/mastra-assets/video/upload/v1798578678/Mastra_Digitalization_Template_ig2lqn.mp4"></video>

## Prerequisites

- **[Reducto API key](https://studio.reducto.ai/api-keys)**: set `REDUCTO_API_KEY` for document extraction. This is the only credential you need for the local walkthrough. The server sends files in the input folder to Reducto, so use documents approved for upload.

## Quickstart 🚀

1. **Create the project**
   - Run `npx create-mastra@latest document-digitalization --template document-digitalization`, then `cd document-digitalization`.
2. **Add your API key**
   - Run `cp .env.example .env` and fill in the key from [Prerequisites](#prerequisites).
3. **Start the local server**
   - Run `npm run dev`. Wait for the server to create `work-orders/incoming` and `work-orders/exports` in the project directory.
4. **Read a work order**
   - In a second terminal, run `cp samples/maintenance-work-order.pdf work-orders/incoming/` from the project directory.
   - Every minute, `discover-documents` checks the folder and starts `extract-document` for new files.
   - Open `work-orders/exports/<revision-id>/document.json` and compare `values.ticketNumber` with the ticket printed on the PDF. It should read `MW-4186`.

## Try it out

- Copy the same PDF into the input folder under a different name. The workflow marks the copy as `duplicate` and writes no second export.
- With [local operator access](https://github.com/mastra-ai/mastra/blob/main/templates/template-document-digitalization/docs/operations.md#authenticate-requests), [start a scan](https://github.com/mastra-ai/mastra/blob/main/templates/template-document-digitalization/docs/operations.md#start-a-scan) and check the returned run ID in [Mastra Studio](http://127.0.0.1:4111) under **Workflows → discover-documents → Recent runs**.
- Copy `samples/maintenance-work-order-review.pdf` into the input folder. The ticket number is blank, so the export should pause for review. In Studio, open **Workflows → extract-document → Recent runs**, select the suspended run, and [check the original page](https://github.com/mastra-ai/mastra/blob/main/templates/template-document-digitalization/docs/operations.md#resume-in-studio). For this exercise, imagine the maintenance log confirms `MW-4187`. Enter it in **Confirmed Value** and select **Resume** to revalidate the record.

## Customization

- Ask your coding agent, “Our older work orders list an equipment serial number below the ticket. Extract it as `equipmentSerialNumber` and flag unreadable values for review. Explore the code and propose a plan before making changes.”
- Set [`DOCUMENT_PIPELINES`](https://github.com/mastra-ai/mastra/blob/main/templates/template-document-digitalization/docs/deployment.md#register-the-pipeline) to choose folders, fields, and [validation rules](https://github.com/mastra-ai/mastra/blob/main/templates/template-document-digitalization/docs/deployment.md#choose-fields-and-validation-rules) for your own records. An explicit list replaces the local example. Set it to `[]` to disable all pipelines. Custom pipelines run every 15 minutes unless you set `DOCUMENT_SCAN_CRON`.

## Deployment

Follow the [deployment guide](https://github.com/mastra-ai/mastra/blob/main/templates/template-document-digitalization/docs/deployment.md) to deploy the template on Mastra Platform or host it on your own server.

## About Mastra templates

This official template is maintained in the [Mastra monorepo](https://github.com/mastra-ai/mastra) and synchronized to a standalone repository.

[Want to contribute?](https://github.com/mastra-ai/mastra/blob/main/templates/template-document-digitalization/CONTRIBUTING.md)
