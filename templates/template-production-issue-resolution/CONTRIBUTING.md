# Contributing

The [Mastra monorepo](https://github.com/mastra-ai/mastra) is the source for this template.

1. Fork the [Mastra monorepo](https://github.com/mastra-ai/mastra).
2. Find this template in [templates/template-production-issue-resolution](https://github.com/mastra-ai/mastra/tree/main/templates/template-production-issue-resolution).
3. Make your changes and follow the [Mastra contribution guidelines](https://github.com/mastra-ai/mastra/blob/main/CONTRIBUTING.md).
4. Open a pull request against the monorepo.

Accepted changes are synchronized to the standalone repository.

## Run the checks

Use Node.js 22.22 or later in the 22 release line, or 24.11 or later in the 24 release line. Run these commands from the template directory.

```sh
npm ci
npm run format:check
npm run typecheck
npm run test:unit
```

Use isolated databases for the [storage](docs/storage.md#storage-tests), [monitoring](docs/observability.md#test-locally) and [queue](docs/queue-storage.md#regression-evidence) suites. The [monitored app](examples/monitored-app/tests/README.md) has its own dependencies and tests.
