# Contributing

Keep template changes in `templates/template-document-digitalization` and run the checks from that directory.

```sh
npm run setup
npm run format:check
npm run typecheck
npm test
```

The integration suite requires `initdb` and `postgres` on the command path and runs PostgreSQL through a temporary Unix socket. It starts and stops its own cluster and uses a separate temporary LibSQL file. No service credentials are required.
