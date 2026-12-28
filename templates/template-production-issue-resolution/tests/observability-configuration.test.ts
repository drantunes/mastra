import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { observabilityConfiguration } from '../src/configs/observability.ts';
import { loadObservabilityConfiguration } from '../src/core/observability.ts';
import { environmentValue } from '../src/helpers/environment-values.ts';

const execute = promisify(execFile);
const essential: NodeJS.ProcessEnv = {
  SENTRY_PROJECT_ID: '001234567890',
  SENTRY_INSTALLATION_ID: 'installation',
  SENTRY_ORGANIZATION: 'operations',
  FACTORY_PROJECT_ID: 'factory-project',
  APPLICATION_REPOSITORY: 'https://github.com/example/indexer',
  SENTRY_CLIENT_SECRET: 'fixture-signing-secret-at-least-32-bytes',
  SENTRY_AUTH_TOKEN: 'fixture-read-secret',
};
function load(env: NodeJS.ProcessEnv, input = observabilityConfiguration(env)) {
  return loadObservabilityConfiguration(env, input);
}

test('editable monitoring configuration starts empty and uses one shared trusted application mapping', async () => {
  assert.deepEqual((await load({})).connections, []);
  const configuration = await load(essential);
  const connection = configuration.connections[0];
  assert.equal(connection.id, 'sentry');
  assert.equal(connection.applications[0].service, essential.SENTRY_PROJECT_ID);
  assert.equal(connection.applications[0].language, 'unknown');
  assert.equal(connection.applications[0].applicationType, 'unknown');
  assert.equal(connection.projects[0], '001234567890', 'Numeric-looking IDs remain exact strings');
  assert.equal(connection.mode, 'webhook');
  assert.equal(connection.applications[0].project, connection.projects[0]);
  assert.equal(connection.applications[0].orgId, connection.orgId);
  assert.equal(connection.applications[0].factoryProjectId, essential.FACTORY_PROJECT_ID);
  assert.deepEqual(connection.policy.environments, ['production']);
  assert.deepEqual(connection.policy.severities, ['warning', 'error', 'fatal']);
  assert.ok(!JSON.stringify(configuration).includes(essential.SENTRY_CLIENT_SECRET!));
  assert.ok(!JSON.stringify(configuration).includes(essential.SENTRY_AUTH_TOKEN!));
});

test('dotted mappings fill blank settings without replacing explicit values', async () => {
  const env = {
    ...essential,
    'APPLICATION.FACTORY_PROJECT_ID': 'fallback-project',
    'APPLICATION.REPOSITORY': 'example/fallback',
    'CONNECTION.INSTALLATION': 'fallback-installation',
  };
  const [fallback] = (
    await load({ ...env, FACTORY_PROJECT_ID: ' ', APPLICATION_REPOSITORY: '', SENTRY_INSTALLATION_ID: undefined })
  ).connections;
  assert.equal(fallback.installation, 'fallback-installation');
  assert.equal(fallback.applications[0].factoryProjectId, 'fallback-project');
  assert.equal(fallback.applications[0].repository, 'example/fallback');
  assert.deepEqual(await load(env), await load(essential));
});

test('only enabled connections require credentials and reserve signing keys', async () => {
  const input = observabilityConfiguration(essential);
  const sentry = input.connections![0];
  sentry.enabled = false;
  sentry.mode = 'both';
  const generic = {
    ...sentry,
    id: 'generic',
    provider: 'generic',
    mode: 'webhook' as const,
    secretEnv: 'GENERIC_KEY',
    enabled: true,
  };
  input.connections!.push(generic, { ...generic, id: 'paused', enabled: false });
  const env = { GENERIC_KEY: 'whsec_' + Buffer.alloc(32, 1).toString('base64') };
  assert.deepEqual(
    (await load(env, input)).connections.map(connection => connection.enabled),
    [false, true, false],
  );
  input.connections![2].enabled = true;
  await assert.rejects(load(env, input), /Invalid observability/);
});

test('connections can be added independently when the optional Sentry entry is unconfigured', async () => {
  const input = observabilityConfiguration({});
  assert.equal(input.connections!.length, 0);
  const application = observabilityConfiguration(essential).connections![0].applications[0];
  input.connections!.push({
    id: 'generic-only',
    provider: 'generic',
    orgId: application.orgId,
    installation: 'generic-installation',
    projects: [application.project],
    secretEnv: 'GENERIC_KEY',
    applications: [application],
  });
  const configuration = await load({ GENERIC_KEY: `whsec_${Buffer.alloc(32, 4).toString('base64')}` }, input);
  assert.equal(configuration.connections.length, 1);
  assert.equal(configuration.connections[0].provider, 'generic');
  assert.equal(configuration.connections[0].secretEnv, 'GENERIC_KEY');
});

test('every operational default and editable application default accepts typed environment overrides', async () => {
  const env = {
    ...essential,
    'APPLICATION.SERVICE': 'payments',
    'APPLICATION.ORG_ID': 'team',
    'APPLICATION.USER_ID': 'operator',
    'APPLICATION.BRANCH': 'release',
    'APPLICATION.PATH': 'apps/payments',
    'APPLICATION.LANGUAGE': 'JavaScript',
    'APPLICATION.APPLICATION_TYPE': 'api',
    'APPLICATION.BOARD': 'production',
    'APPLICATION.REMEDIATION': 'issue-driven',
    'CONNECTION.ID': 'payments-sentry',
    'CONNECTION.SECRET_ENV': 'PAYMENTS_SIGNING_KEY',
    'CONNECTION.ENABLED': 'false',
    'CONNECTION.MODE': 'both',
    'CONNECTION.SIGNALS': '["exception","performance"]',
    'CONNECTION.SENTRY_PROJECT_SLUGS': JSON.stringify({ payments: essential.SENTRY_PROJECT_ID }),
    'POLICY.ENVIRONMENTS': 'staging,production',
    'POLICY.SERVICES': '[]',
    'POLICY.SEVERITIES': 'warning,error',
    'POLICY.IGNORE': '["expected validation"]',
    'POLICY.MINIMUM_COUNT': '2',
    'POLICY.MINIMUM_SAMPLES': '0',
    'POLICY.MINIMUM_REGRESSION_RATIO': '1.5',
    'POLICY.COOLDOWN_MS': '0',
    'POLICY.BUDGET': '0',
    'POLICY.BUDGET_WINDOW_MS': '1000',
    'POLICY.ALLOW_SELF_OBSERVATION': 'false',
    'POLLING.ORIGIN': 'https://de.sentry.io',
    'POLLING.TOKEN_ENV': 'PAYMENTS_READ_KEY',
    'POLLING.QUOTA_IDENTITY': 'payments-caller',
    'POLLING.INTERVAL': '2.5',
    'POLLING.LOOKBACK_MS': '600000',
    'POLLING.OVERLAP_MS': '5000',
    'POLLING.PAGE_SIZE': '2',
    'POLLING.TIMEOUT_MS': '500',
    'POLLING.LEASE_MS': '1500',
    'PRETRIAGE.MODEL': 'openai/gpt-5',
    'PRETRIAGE.ENDPOINT': 'http://127.0.0.1:8000/v1',
    'PRETRIAGE.TIMEOUT_MS': '500',
    'PRETRIAGE.LEASE_MS': '1500',
    'PRETRIAGE.RETRY_MS': '100',
    'PRETRIAGE.MAX_ATTEMPTS': '2',
    'PRETRIAGE.INTERVAL_MS': '100',
    PAYMENTS_SIGNING_KEY: essential.SENTRY_CLIENT_SECRET,
    PAYMENTS_READ_KEY: essential.SENTRY_AUTH_TOKEN,
  };
  const configuration = await load(env);
  const connection = configuration.connections[0];
  assert.equal(connection.id, 'payments-sentry');
  assert.equal(connection.enabled, false);
  assert.equal(connection.mode, 'both');
  assert.equal(connection.secretEnv, 'PAYMENTS_SIGNING_KEY');
  assert.deepEqual(connection.signals, ['exception', 'performance']);
  assert.deepEqual(connection.sentryProjectSlugs, { payments: essential.SENTRY_PROJECT_ID });
  for (const invalid of ['{', '[]', '{"unconfigured":"123"}', '{"payments":123}']) {
    await assert.rejects(load({ ...env, 'CONNECTION.SENTRY_PROJECT_SLUGS': invalid }), /Invalid observability/);
  }
  assert.deepEqual(connection.applications[0], {
    project: essential.SENTRY_PROJECT_ID,
    service: 'payments',
    orgId: 'team',
    userId: 'operator',
    factoryProjectId: essential.FACTORY_PROJECT_ID,
    repository: essential.APPLICATION_REPOSITORY,
    branch: 'release',
    path: 'apps/payments',
    language: 'JavaScript',
    applicationType: 'api',
    board: 'production',
    remediation: 'issue-driven',
  });
  assert.deepEqual(connection.policy, {
    environments: ['staging', 'production'],
    services: [],
    severities: ['warning', 'error'],
    ignore: ['expected validation'],
    minimumCount: 2,
    minimumSamples: 0,
    minimumRegressionRatio: 1.5,
    cooldownMs: 0,
    budget: 0,
    budgetWindowMs: 1000,
    allowSelfObservation: false,
  });
  assert.deepEqual(connection.polling, {
    organization: 'operations',
    origin: 'https://de.sentry.io',
    tokenEnv: 'PAYMENTS_READ_KEY',
    quotaIdentity: 'payments-caller',
    interval: 150000,
    lookbackMs: 600000,
    overlapMs: 5000,
    pageSize: 2,
    timeoutMs: 500,
    leaseMs: 1500,
  });
  assert.deepEqual(configuration.pretriage, {
    model: 'openai/gpt-5',
    fallbackModel: 'openai/gpt-6-luna',
    endpoint: 'http://127.0.0.1:8000/v1',
    timeoutMs: 500,
    leaseMs: 1500,
    retryMs: 100,
    maxAttempts: 2,
    intervalMs: 100,
  });
});

test('individual connections override shared defaults without losing false, zero or empty arrays', async () => {
  const input = observabilityConfiguration(essential);
  const first = input.connections![0];
  const second = {
    ...first,
    id: 'other-sentry',
    mode: 'webhook' as const,
    enabled: false,
    policy: {
      environments: [],
      services: [],
      severities: [],
      ignore: [],
      cooldownMs: 0,
      budget: 0,
      allowSelfObservation: false,
    },
    applications: first.applications.map(application => ({ ...application, branch: 'custom' })),
  };
  const configuration = await load(
    {
      ...essential,
      'CONNECTION.ENABLED': 'true',
      'POLICY.BUDGET': '7',
      'POLICY.COOLDOWN_MS': '1000',
      'POLICY.ALLOW_SELF_OBSERVATION': 'true',
      'APPLICATION.PATH': 'shared',
    },
    { ...input, connections: [first, second] },
  );
  assert.equal(configuration.connections.length, 2);
  assert.equal(configuration.connections[0].policy.budget, 7);
  const overridden = configuration.connections[1];
  assert.equal(overridden.enabled, false);
  assert.equal(overridden.policy.budget, 0);
  assert.equal(overridden.policy.cooldownMs, 0);
  assert.equal(overridden.policy.allowSelfObservation, false);
  assert.deepEqual(overridden.policy.environments, []);
  assert.deepEqual(overridden.policy.services, []);
  assert.deepEqual(overridden.policy.severities, []);
  assert.deepEqual(overridden.policy.ignore, []);
  assert.equal(overridden.applications[0].branch, 'custom');
  assert.equal(overridden.applications[0].path, 'shared');
});

test('poll intervals accept named helpers and fractional minutes and convert only once', async () => {
  for (const [interval, expected] of [
    ['minute', 60000],
    ['hour', 3600000],
    ['day', 86400000],
    ['0.5', 30000],
  ] as const) {
    const configuration = await load({ ...essential, 'CONNECTION.MODE': 'poll', 'POLLING.INTERVAL': interval });
    assert.equal(configuration.connections[0].polling!.interval, expected);
  }
});

test('invalid overrides and incomplete mappings fail without exposing credential values', async () => {
  for (const [key, value] of [
    ['CONNECTION.ENABLED', 'yes'],
    ['POLICY.BUDGET', 'NaN'],
    ['POLICY.BUDGET', '-1'],
    ['POLICY.ENVIRONMENTS', '[not-json'],
    ['POLICY.SEVERITIES', 'verbose'],
    ['POLICY.MINIMUM_COUNT', '0'],
    ['POLLING.INTERVAL', '0'],
    ['POLLING.LEASE_MS', '1000'],
    ['POLLING.ORIGIN', 'https://foreign.invalid'],
    ['PRETRIAGE.LEASE_MS', '1000'],
    ['PRETRIAGE.TIMEOUT_MS', 'Infinity'],
  ]) {
    await assert.rejects(load({ ...essential, 'CONNECTION.MODE': 'both', [key]: value }), error => {
      assert.ok(error instanceof Error);
      assert.match(error.message, /Invalid observability configuration/);
      assert.ok(!error.message.includes(essential.SENTRY_CLIENT_SECRET!));
      assert.ok(!error.message.includes(essential.SENTRY_AUTH_TOKEN!));
      return true;
    });
  }
  for (const field of [
    'SENTRY_INSTALLATION_ID',
    'FACTORY_PROJECT_ID',
    'APPLICATION_REPOSITORY',
    'SENTRY_CLIENT_SECRET',
  ]) {
    await assert.rejects(load({ ...essential, [field]: '' }), /Invalid observability configuration/);
  }
  const complete = observabilityConfiguration(essential);
  for (const field of ['id', 'secretEnv']) {
    const incomplete = structuredClone(complete);
    delete (incomplete.connections![0] as Record<string, unknown>)[field];
    await assert.rejects(load(essential, incomplete), /Invalid observability configuration/);
  }
  for (const field of ['service', 'orgId', 'userId', 'branch', 'language', 'applicationType']) {
    const incomplete = structuredClone(complete);
    delete (incomplete.connections![0].applications[0] as Record<string, unknown>)[field];
    await assert.rejects(load(essential, incomplete), /Invalid observability configuration/);
  }
});

test('legacy JSON requires explicit opt-in and generic providers keep their own identity and key', async t => {
  const root = await mkdtemp(join(tmpdir(), 'monitoring-legacy-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const legacy = observabilityConfiguration(essential);
  const connection = legacy.connections![0];
  connection.id = 'generic-indexer';
  connection.provider = 'generic';
  connection.secretEnv = 'GENERIC_KEY';
  delete connection.polling;
  await writeFile(join(root, 'legacy.json'), JSON.stringify(legacy));
  const env = {
    MASTRA_PROJECT_ROOT: root,
    OBSERVABILITY_CONFIG_PATH: 'legacy.json',
    GENERIC_KEY: `whsec_${Buffer.alloc(32, 3).toString('base64')}`,
  };
  const configuration = await load(env, { connections: [] });
  assert.equal(configuration.connections[0].provider, 'generic');
  assert.equal(configuration.connections[0].secretEnv, 'GENERIC_KEY');
  assert.deepEqual((await load({ ...env, OBSERVABILITY_CONFIG_PATH: '' }, { connections: [] })).connections, []);
  for (const field of ['id', 'secretEnv']) {
    const invalid = structuredClone(legacy);
    delete (invalid.connections![0] as Record<string, unknown>)[field];
    await writeFile(join(root, 'legacy.json'), JSON.stringify(invalid));
    await assert.rejects(load(env), /Invalid observability configuration/);
  }
});

test('malformed legacy nested values cannot be coerced into empty configuration objects', async t => {
  const root = await mkdtemp(join(tmpdir(), 'monitoring-invalid-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const malformed of [false, [], 0, 'unexpected', null]) {
    for (const location of ['root', 'connection', 'application', 'policy', 'polling', 'pretriage']) {
      const source: any = observabilityConfiguration(essential);
      let invalid: unknown = source;
      if (location === 'root') invalid = malformed;
      else if (location === 'connection') source.connections[0] = malformed;
      else if (location === 'application') source.connections[0].applications[0] = malformed;
      else if (location === 'pretriage') source.pretriage = malformed;
      else source.connections[0][location] = malformed;
      await writeFile(join(root, 'invalid.json'), JSON.stringify(invalid));
      await assert.rejects(
        load({ ...essential, MASTRA_PROJECT_ROOT: root, OBSERVABILITY_CONFIG_PATH: 'invalid.json' }),
        /Invalid observability configuration/,
        `${location} must reject ${JSON.stringify(malformed)}`,
      );
    }
  }
});

test('environment lists accept leading whitespace before a JSON array', () => {
  assert.deepEqual(environmentValue('POLICY', 'environments', ' []'), []);
  assert.deepEqual(environmentValue('POLICY', 'environments', ' prod, staging'), ['prod', 'staging']);
});

test('native loadEnvFile supports dotted keys, injected precedence and fresh blank setup through the real configuration entry', async t => {
  const root = await mkdtemp(join(tmpdir(), 'monitoring-env-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const probe = fileURLToPath(new URL('./fixtures/environment-probe.ts', import.meta.url));
  async function readConnections(overrides: NodeJS.ProcessEnv = {}) {
    const { stdout } = await execute(process.execPath, [probe], {
      cwd: tmpdir(),
      env: { PATH: process.env.PATH, MASTRA_PROJECT_ROOT: root, ...overrides },
    });
    return JSON.parse(stdout);
  }
  await writeFile(join(root, '.env'), await readFile(new URL('../.env.example', import.meta.url), 'utf8'));
  assert.deepEqual(await readConnections(), []);
  await writeFile(
    join(root, '.env'),
    Object.entries({
      ...essential,
      'POLICY.ENVIRONMENTS': 'staging',
      'POLICY.BUDGET': '0',
      'POLICY.ALLOW_SELF_OBSERVATION': 'false',
      'CONNECTION.ENABLED': 'false',
    })
      .map(([key, value]) => `${key}=${value}`)
      .join('\n'),
  );
  assert.deepEqual((await readConnections())[0].environments, ['staging']);
  for (const skip of ['1', 'true']) {
    assert.deepEqual(await readConnections({ MASTRA_SKIP_DOTENV: skip }), []);
  }
  assert.deepEqual((await readConnections({ MASTRA_SKIP_DOTENV: '0' }))[0].environments, ['staging']);
  assert.deepEqual(await readConnections({ 'POLICY.ENVIRONMENTS': 'production,staging' }), [
    {
      projects: ['001234567890'],
      environments: ['production', 'staging'],
      enabled: false,
      budget: 0,
      allowSelfObservation: false,
    },
  ]);
});

test('generic intake maps its explicit service when the shared Sentry service differs', async t => {
  const { genericProvider } = await import('../src/extensions/observability/providers/generic.ts');
  const { createFactoryStorage } = await import('../src/core/storage.ts');
  const { IntakeStorage } = await import('../src/extensions/observability/storage.ts');
  const env = {
    ...essential,
    'CONNECTION.MODE': 'poll',
    'APPLICATION.SERVICE': 'scheduler',
    'APPLICATION.PATH': 'jobs/indexer',
    'APPLICATION.BRANCH': 'stable',
    'APPLICATION.LANGUAGE': 'Python',
    'APPLICATION.APPLICATION_TYPE': 'worker',
    GENERIC_WEBHOOK_SECRET: `whsec_${Buffer.alloc(32, 4).toString('base64')}`,
    INHERITED_WEBHOOK_SECRET: `whsec_${Buffer.alloc(32, 5).toString('base64')}`,
  };
  const input = observabilityConfiguration(env);
  const application = input.connections![0]!.applications[0]!;
  const connection = {
    id: 'indexer-generic',
    mode: 'webhook' as const,
    provider: 'generic',
    orgId: application.orgId,
    installation: 'indexer-monitor',
    projects: ['indexer'],
    secretEnv: 'GENERIC_WEBHOOK_SECRET',
    applications: [{ ...application, project: 'indexer', service: 'indexer' }],
  };
  input.connections!.push(connection, {
    ...connection,
    id: 'indexer-generic-inherited',
    secretEnv: 'INHERITED_WEBHOOK_SECRET',
    applications: [{ ...application, project: 'indexer' }],
  });
  const { connections } = await load(env, input);
  const configured = connections.find(value => value.id === connection.id)!;
  const inherited = connections.find(value => value.id === 'indexer-generic-inherited')!;
  const { signal } = genericProvider.normalizeWebhook(
    {
      installation: 'indexer-monitor',
      signal: {
        incidentId: 'indexer-summary-error',
        occurrenceId: 'event-001',
        kind: 'runtime_error',
        severity: 'error',
        summary: 'Document indexing failed',
        project: 'indexer',
        service: 'indexer',
        environment: 'production',
        observedAt: new Date().toISOString(),
        references: [{ kind: 'event', id: 'event-001' }],
      },
    },
    new Headers(),
  );
  const temporary = await mkdtemp(join(tmpdir(), 'generic-service-mapping-'));
  let storage: ReturnType<typeof createFactoryStorage> | undefined;
  t.after(async () => {
    try {
      await storage?.close();
    } finally {
      await rm(temporary, { recursive: true, force: true });
    }
  });
  storage = createFactoryStorage({ provider: 'local', url: pathToFileURL(join(temporary, 'mapping.db')).href });
  const intake = new IntakeStorage(storage);
  await intake.init([configured, inherited]);
  const accepted = await intake.receive(configured, 'generic', 'configured-delivery', signal);
  const { redact } = await import('../src/helpers/redact-sensitive-text.ts');
  assert.equal(redact('Basic validation failed. Bearer fixture'), 'Basic validation failed. [redacted]');
  assert.equal(redact('request failed: Basic dXNlcjpwYXNz'), 'request failed: [redacted]');
  for (const [id, summary] of [
    ['one', 'symptom {"authToken":"fixture","suffix":"hidden"}'],
    ['two', 'symptom Basic ZHVtbXk6ZHVtbXk='],
    ['three', 'symptom Bearer +abc/def~=='],
    ['four', 'symptom Bearer abc.def'],
  ]) {
    const row = await intake.receive(configured, 'generic', id, { ...signal, incidentId: id, summary });
    assert.equal(
      (await intake.incident(row.incidentId))?.signal.summary,
      id === 'one' ? 'symptom {[redacted]' : 'symptom [redacted]',
    );
  }
  const unmapped = await intake.receive(inherited, 'generic', 'inherited-delivery', signal);
  const incident = await intake.incident(accepted.incidentId);
  assert.equal(incident?.eligibility, 'eligible');
  assert.equal(incident?.application?.service, 'indexer');
  assert.equal(incident?.application?.path, 'jobs/indexer');
  assert.equal(incident?.application?.branch, 'stable');
  assert.equal(incident?.application?.language, 'Python');
  assert.equal(incident?.application?.applicationType, 'worker');
  assert.equal(incident?.application?.repository, essential.APPLICATION_REPOSITORY);
  assert.equal(incident?.application?.factoryProjectId, essential.FACTORY_PROJECT_ID);
  assert.equal((await intake.incident(unmapped.incidentId))?.eligibility, 'unmapped');
  assert.equal(application.service, 'scheduler');
});

test('only effective defaults are parsed and diagnostics identify safe settings', async () => {
  const input = observabilityConfiguration(essential);
  const connection = input.connections![0];
  connection.mode = 'webhook';
  connection.policy = { budget: 0 };
  const env = {
    ...essential,
    'CONNECTION.MODE': 'invalid',
    'POLICY.BUDGET': 'malformed',
    'CONNECTION.CONFIGURATION_REVISION': '4',
  };
  const [loaded] = (await load(env, input)).connections;
  assert.equal(loaded.mode, 'webhook');
  assert.equal(loaded.policy.budget, 0);
  assert.equal(loaded.configurationRevision, 4);
  delete connection.mode;
  await assert.rejects(load(env, input), /connections\.0\.mode/);
  await assert.rejects(load({ ...essential, SENTRY_CLIENT_SECRET: '' }), /credential SENTRY_CLIENT_SECRET/);
  await assert.rejects(
    load({ ...essential, OBSERVABILITY_CONFIG_PATH: 'missing-secret-fixture.json' }),
    /parse OBSERVABILITY_CONFIG_PATH/,
  );
});

test('oversized streams keep their size error even if cancellation fails or stalls', async () => {
  const { BodyLimitError, readBounded } = await import('../src/helpers/bounded-request.ts');
  for (const cancel of [() => Promise.reject(new Error('cancel failed')), () => new Promise<void>(() => {})]) {
    const body = new ReadableStream({
      start(controller) {
        controller.enqueue(new Uint8Array(1024 * 1024 + 1));
      },
      cancel,
    });
    const request = new Request('https://example.invalid', { method: 'POST', body, duplex: 'half' } as RequestInit);
    await assert.rejects(readBounded(request), BodyLimitError);
    assert.equal(request.body?.locked, false);
  }
});

test(
  'a stalled body read expires and releases the stream even when cancellation stalls',
  { timeout: 1000 },
  async () => {
    const { BodyTimeoutError, readBounded } = await import('../src/helpers/bounded-request.ts');
    let cancelled = false;
    const body = new ReadableStream({
      start(controller) {
        controller.enqueue(Buffer.from('{'));
      },
      cancel() {
        cancelled = true;
        return new Promise<void>(() => {});
      },
    });
    const request = new Request('https://example.invalid', { method: 'POST', body, duplex: 'half' } as RequestInit);
    await assert.rejects(readBounded(request, 20), BodyTimeoutError);
    assert.equal(cancelled, true);
    assert.equal(request.body?.locked, false);
  },
);

test('dot-prefixed GitHub mappings round trip while path segments remain invalid', async () => {
  const { githubRepository } = await import('../src/helpers/github-repository.ts');
  const { sameApplication } = await import('../src/helpers/observability-identity.ts');
  const app = (await load(essential)).connections[0].applications[0];
  assert.equal(
    sameApplication(
      { ...app, repository: 'example/.github' },
      { ...app, repository: 'https://github.com/example/.github' },
    ),
    true,
  );
  for (const slug of ['example/.', 'example/..', 'https://other.invalid/example/.github'])
    assert.throws(() => githubRepository(slug));
});

test('disposition input rejects duplicate incident IDs even with different cards', async () => {
  const { dispositionBodySchema } = await import('../src/core/contracts/observability-api-contracts.ts');
  const member = { incidentId: 'first', cardId: 'one', version: 1 };
  const input = {
    factoryProjectId: 'project',
    workItemId: 'one',
    ingressId: 'move',
    expectedRevision: 1,
    disposition: 'resolved',
    rationale: 'fixed',
  };
  const valid = (incidentId: string) =>
    dispositionBodySchema.safeParse({ ...input, members: [member, { ...member, incidentId, cardId: 'two' }] }).success;
  assert.equal(valid('first'), false);
  assert.equal(valid('second'), true);
});

test('skill schemas accept supported aliases without conflicting or out-of-scope names', async () => {
  const { scopedSkillSchemas } = await import('../src/core/contracts/tool-input-contracts.ts');
  for (const schema of Object.values(scopedSkillSchemas)) {
    for (const key of ['name', 'skill', 'skillName']) {
      assert.ok(schema.safeParse({ [key]: 'factory-triage', path: 'file' }).success);
      assert.equal(schema.safeParse({ [key]: 'other', path: 'file' }).success, false);
    }
    assert.equal(
      schema.safeParse({ name: 'factory-build', skillName: 'observability-review', path: 'file' }).success,
      false,
    );
    assert.equal(schema.safeParse({ path: 'file' }).success, false);
  }
});
