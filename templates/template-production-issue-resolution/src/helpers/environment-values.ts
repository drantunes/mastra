export function environmentKey(group: string, field: string): string {
  return `${group}.${field.replace(/[A-Z]/g, character => `_${character}`).toUpperCase()}`;
}

// Lists accept a JSON array or comma-separated values. An explicit [] clears the default.
const arrayFields = new Set([
  'CONNECTION.projects',
  'CONNECTION.signals',
  'POLICY.environments',
  'POLICY.services',
  'POLICY.severities',
  'POLICY.ignore',
]);

// Parse only true and false so a string like "false" cannot enable a feature.
const booleanFields = new Set([
  'CONNECTION.enabled',
  'POLICY.allowSelfObservation',
  'APPLICATION.issueCreationAuthorized',
]);

// Convert numeric settings before validation, keeping numeric project IDs as strings.
const numberFields = new Set([
  'CONNECTION.configurationRevision',
  'POLICY.minimumCount',
  'POLICY.minimumSamples',
  'POLICY.minimumRegressionRatio',
  'POLICY.cooldownMs',
  'POLICY.budget',
  'POLICY.budgetWindowMs',
  'POLLING.lookbackMs',
  'POLLING.overlapMs',
  'POLLING.pageSize',
  'POLLING.timeoutMs',
  'POLLING.leaseMs',
  'PRETRIAGE.timeoutMs',
  'PRETRIAGE.leaseMs',
  'PRETRIAGE.retryMs',
  'PRETRIAGE.maxAttempts',
  'PRETRIAGE.intervalMs',
]);

export function environmentValue(group: string, name: string, raw: string): unknown {
  const field = `${group}.${name}`;
  if (field === 'CONNECTION.sentryProjectSlugs') return JSON.parse(raw);
  if (arrayFields.has(field))
    return raw.trimStart().startsWith('[') ? JSON.parse(raw) : raw.split(',').map(value => value.trim());
  if (booleanFields.has(field)) {
    if (!/^(true|false)$/i.test(raw)) throw new Error('Expected true or false');
    return raw.toLowerCase() === 'true';
  }
  if (numberFields.has(field) || (field === 'POLLING.interval' && !['minute', 'hour', 'day'].includes(raw))) {
    if (!/^-?(?:\d+(?:\.\d*)?|\.\d+)$/.test(raw)) throw new Error('Expected a number');
    return Number(raw);
  }
  // Text, including numeric provider IDs, must remain a string.
  return raw;
}

/** String defaults used by the editable provider/application mapping. */
export function environmentString(env: NodeJS.ProcessEnv, key: string, fallback: string): string {
  return env[key]?.trim() || fallback;
}
