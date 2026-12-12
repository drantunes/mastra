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

The workflow validates persisted extraction evidence using the configured agreement and purchase-order rules. Use [`src/config/demo.ts`](../src/config/demo.ts) to see how the profiles register a source, extraction provider, validator, and destination through the configuration contracts.
