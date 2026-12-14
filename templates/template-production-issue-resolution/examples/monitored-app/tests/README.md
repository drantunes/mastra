# Local checks

Run `npm run setup` in the app directory. Use Node 24 and Git 2.28 or later. Tests need loopback ports and permission to create symlinks.

- `npm run test:unit` checks request handling and replay safeguards.
- `npm run test:integration` checks list persistence, Sentry SDK events and fault replay against local services.
- `npx playwright install chromium` followed by `npm run test:browser` checks the form in Chromium.

For live delivery and Factory routing, [run the demo](../docs/demo-guide.md).
