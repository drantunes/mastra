# Run the offline document demo

From the template directory, install the locked dependencies with `npm ci` if they are missing. Then run `npm run demo`. The command stages the example documents, initializes a local LibSQL database, runs discovery and extraction, and reports each result. It uses the included fixture responses and runs without credentials or external services.

| Example                           | Result                                                                                                                            |
| --------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| Harbor Maintenance Agreement      | Passes with separate effective and signature dates.                                                                               |
| Orchard Field Service Schedule    | Passes with the effective date on page one and the signature date on page two.                                                    |
| Summit Facilities Agreement scan  | Needs review because two passages give different effective dates. Both citations are saved under `/effectiveDate`.                |
| Northstar Purchase Order          | Passes with two line items and a total of KWD 24.925 before tax. Shipping is explicitly KWD 0.000. Tax is unknown and stays null. |
| Harbor Maintenance Agreement copy | Links to the first Harbor revision without a new extraction attempt.                                                              |

The command creates a fresh temporary workspace on each run and prints its path. The two input folders, `documents.db`, and the published JSON for passing records stay there for inspection. The scan that needs review remains suspended, and the duplicate links to the exported original. You can remove that workspace when you are done. The files under [`tests/fixtures/demo`](../tests/fixtures/demo) are included for redistribution with the template, alongside the labeled values and citations.

## Read the quality report

The `quality.deterministic` section compares the original values and citations read back from storage with labels transcribed independently from the specimens. It counts four documents across the two profiles. The staged copy is excluded from the sample.

- Identifiers use Unicode normalization, uppercasing, and trimming. Calendar dates are compared as valid year-month-day values.
- USD recurring amounts allow a difference of one cent. KWD amounts must agree exactly to the fils. Order items are matched by normalized SKU, with separate counts for unmatched and duplicate keys.
- Citation page sets must match the label for each field. When the provider records an original source page, the report uses it.
- Missing-field and review-routing results contain counts, precision, and recall. A rate with no denominator is `null`. Unknown charges and the ambiguous effective date are labeled missing. Usage totals cover samples with persisted measurements. The report shows unavailable measurements as counts, including extraction duration.

The fixture results are deterministic, and live Reducto quality is pending in the offline report. The aggregate contains counts and measurements. Use the staged workspace to inspect individual documents and evidence.

Run the named `reports_quality_from_labeled_documents` test with `npm run test:integration`. It exercises the aggregate with controlled differences through both workflows on file-backed LibSQL and isolated PostgreSQL.

## Configure a local purchase-order profile

Use [`src/config/demo.ts`](../src/config/demo.ts) to compose a single profile. In `src/config/pipelines.ts`, pass only `orders` with these adapters and set `REDUCTO_API_KEY` through the server's secret configuration. Run `npm run demo` for a credential-free run with bundled fixture responses.

```ts
import { createDemoConfiguration } from './demo.ts';
import { LocalJsonDestination } from '../mastra/destinations/local-json.ts';
import { ReductoProvider } from '../mastra/providers/reducto.ts';
import { LocalFolderSource } from '../mastra/sources/local-folder.ts';

export const documentConfiguration = createDemoConfiguration({
  orders: {
    source: new LocalFolderSource('order-folder', '/absolute/path/to/orders'),
    provider: ReductoProvider.fromEnvironment(),
    destination: new LocalJsonDestination('order-archive', '/absolute/path/to/exports'),
  },
});
```

Use the [managed agreement demo](managed-demo.md) to configure the separate hosted profile.
