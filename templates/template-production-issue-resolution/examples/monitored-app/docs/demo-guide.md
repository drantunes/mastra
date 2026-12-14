# Run the demo

After [deployment](../README.md), export `DEMO_OPERATOR_TOKEN` in your shell with the value configured on the server. Set `APP_URL` to your deployment URL or `http://localhost:3000`.

```sh
curl --fail-with-body "$APP_URL/api/scenarios/error" \
  -H "Authorization: Bearer $DEMO_OPERATOR_TOKEN" \
  -H 'Content-Type: application/json' \
  --data '{"workload":6}'
```

Replace `error` in the URL to run another scenario. Send one request at a time, up to six per minute per instance.

| Scenario              | Expected observation                                                                                     |
| --------------------- | -------------------------------------------------------------------------------------------------------- |
| `error`               | The item summary throws a `TypeError`.                                                                   |
| `latency`             | Six sequential lookups emit a warning and a `demo.duration_ms` measurement.                              |
| `external-dependency` | The supplier returns 503. Set `DEMO_SUPPLIER_AVAILABLE=true` and restart the fixture to verify recovery. |

Find the response's `requestId` or `traceId` in Sentry. Check the incident decision in the template. For `forward`, open **Factory → your project → Production issues**. See the [operator guide](https://github.com/mastra-ai/mastra/blob/main/templates/template-production-issue-resolution/docs/operator-guide.md) for review and verification.

For HTTP 404, check the scenario flag and server secrets. For 401, check the operator token. If the event is missing, confirm the DSN, environment and service, then redeploy after any changes.

## Replay a fault

Use the dedicated repository with the faulty revision tagged `demo-baseline`. Preserve the fault markers when repairing the code. Commit and verify the repair before replaying it.

```sh
git config --local demo.monitoredApp true
npm run scenario:restore -- error --baseline demo-baseline
git diff
```

The command restores only the selected fault region and keeps a reference to the fixed commit. Review and commit the change, update `SENTRY_RELEASE` and redeploy. Repeat the request with the same workload and check for a fresh occurrence under the original issue.
