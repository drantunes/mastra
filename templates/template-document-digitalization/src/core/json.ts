import type { JsonValue } from './contracts.ts';

export function pointerSegment(key: PropertyKey): string {
  return String(key).replaceAll('~', '~0').replaceAll('/', '~1');
}

export function jsonPointer(path: readonly PropertyKey[]): string {
  return path.map(key => '/' + pointerSegment(key)).join('');
}

export function sortKeys(value: JsonValue): JsonValue {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.keys(value)
        .sort()
        .map(key => [key, sortKeys((value as Record<string, JsonValue>)[key]!)]),
    );
  }
  return value;
}
