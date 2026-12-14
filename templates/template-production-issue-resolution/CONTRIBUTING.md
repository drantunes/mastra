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

Use isolated databases for the [storage](docs/storage.md#storage-tests) and [monitoring tests](tests/README.md#local-checks). The [monitored app](examples/monitored-app/tests/README.md) has its own dependencies and tests.

## Sandbox programs

Factory can run commands on another machine where the checkout contains only the monitored app. The [sandbox programs](src/extensions/observability/scripts/) validate checkout paths, read or write files, prepare diffs and inspect Linux resource limits. Keep path checks and redaction inside the sandbox so only the intended output reaches the host.

The [TypeScript configuration](tsconfig.sandbox.json) compiles the scripts and their imports into `src/mastra/public/observability-scripts`. Mastra copies that directory into the server build. Include only code that can ship with the application and keep credentials out of the scripts.

[The session helper](src/extensions/observability/sandbox-scripts.ts) runs local scripts by path. On Mastra Platform, it copies the modules to a temporary directory through `sandbox.filesystem` and removes them after the operation. Both paths use `sandbox.executeCommand` with separate arguments. Files stay outside the monitored Git checkout.

`npm run dev`, `npm run build` and `npm run test:investigation` compile the scripts automatically. Run `npm run build:sandbox` after editing a script or its imports if you use the Mastra CLI or Node directly.
