import { z } from 'zod';
import type { JsonObject } from './contracts.ts';

const fieldType = z.enum(['object', 'array', 'string', 'number', 'integer', 'boolean', 'null']);
const size = z.int().nonnegative();
const declaredFields = z.record(z.string(), z.unknown());
const schemaFields = z.strictObject({
  $schema: z.literal('https://json-schema.org/draft/2020-12/schema').optional(),
  title: z.string().optional(),
  description: z.string().optional(),
  examples: z.array(z.unknown()).optional(),
  type: z.union([fieldType, z.array(fieldType).min(1)]).optional(),
  properties: declaredFields.optional(),
  required: z.array(z.string()).optional(),
  additionalProperties: z.literal(false).optional(),
  enum: z
    .array(z.union([z.string(), z.number(), z.boolean(), z.null()]))
    .min(1)
    .optional(),
  items: z.unknown().optional(),
  anyOf: z.array(z.unknown()).min(1).optional(),
  oneOf: z.array(z.unknown()).min(1).optional(),
  minItems: size.optional(),
  maxItems: size.optional(),
  minLength: size.optional(),
  maxLength: size.optional(),
  pattern: z.string().optional(),
  minimum: z.number().optional(),
  maximum: z.number().optional(),
  exclusiveMinimum: z.number().optional(),
  exclusiveMaximum: z.number().optional(),
});
type FieldType = z.infer<typeof fieldType>;
type SchemaFields = z.infer<typeof schemaFields>;
type EnumValue = NonNullable<SchemaFields['enum']>[number];

const unsupportedEnumSiblings = [
  'anyOf',
  'oneOf',
  'properties',
  'required',
  'additionalProperties',
  'items',
  'minItems',
  'maxItems',
] as const;

// Limit extraction to declared fields and documented constraints. Keep business rules in the document schema.
// https://docs.reducto.ai/extract/schema-keywords
export function checkReductoExtractionSchema(schema: JsonObject): readonly string[] {
  const problems: string[] = [];

  // Report unsupported syntax everywhere, but propagate an empty range only if the field is unavoidable.
  function checkNode(node: unknown, path: string, ancestors: Set<unknown>): string | undefined {
    if (ancestors.has(node)) {
      problems.push(`${path} contains a schema cycle`);
      return;
    }

    const result = schemaFields.safeParse(node);
    if (!result.success) {
      for (const issue of result.error.issues) {
        if (issue.code === 'unrecognized_keys') {
          problems.push(...issue.keys.map(key => `${path}/${pointerSegment(key)} uses an unsupported keyword`));
        } else {
          const location = [path, ...issue.path.map(key => pointerSegment(String(key)))].join('/');
          problems.push(`${location} has an invalid schema value`);
        }
      }
      return;
    }

    const { type, properties, required, items, anyOf, oneOf, pattern, minLength, maxLength, minItems, maxItems } =
      result.data;
    const types = typeof type === 'string' ? [type] : (type ?? []);
    if (path === '#' && type !== 'object') problems.push('#/type must be object');
    if (new Set(types).size !== types.length) problems.push(`${path}/type must list unique types`);
    if (required && new Set(required).size !== required.length) {
      problems.push(`${path}/required must list unique fields`);
    }
    if (types.length === 0 && !anyOf && !oneOf && !result.data.enum) {
      problems.push(`${path} must declare a field type, enum, or alternative`);
    }
    if (types.includes('object') && (!properties || Object.keys(properties).length === 0)) {
      problems.push(`${path}/properties must declare at least one field`);
    }
    if (types.includes('array') && items === undefined) {
      problems.push(`${path}/items must declare the item schema`);
    }
    if (minLength !== undefined && maxLength !== undefined && minLength > maxLength) {
      problems.push(`${path}/minLength exceeds maxLength`);
    }
    if (minItems !== undefined && maxItems !== undefined && minItems > maxItems) {
      problems.push(`${path}/minItems exceeds maxItems`);
    }

    let fullPattern: RegExp | undefined;
    if (pattern !== undefined) {
      try {
        const expression = new RegExp(pattern);
        // Reducto requires a whole-string match. Only evaluate it against configured enum literals.
        if (result.data.enum) fullPattern = new RegExp(`^(?:${expression.source})(?![\\s\\S])`);
      } catch {
        problems.push(`${path}/pattern has invalid regular expression syntax`);
      }
    }
    checkEnumValues(result.data, types, fullPattern, path, problems);

    const nested = new Set(ancestors).add(node);
    let impossiblePath = emptyNumericRange(result.data, types) ? path : undefined;
    for (const [field, child] of Object.entries(properties ?? {})) {
      const childPath = checkNode(child, `${path}/properties/${pointerSegment(field)}`, nested);
      if (types.length === 1 && types[0] === 'object' && required?.includes(field)) impossiblePath ??= childPath;
    }
    for (const field of required ?? []) {
      if (!properties || !Object.hasOwn(properties, field)) {
        problems.push(`${path}/required references an undeclared field "${field}"`);
      }
    }
    if (items !== undefined) {
      const itemPath = checkNode(items, `${path}/items`, nested);
      if (types.length === 1 && types[0] === 'array' && minItems) impossiblePath ??= itemPath;
    }
    for (const [keyword, branches] of Object.entries({ anyOf, oneOf })) {
      if (!branches) continue;
      const impossible = branches.map((child, index) => checkNode(child, `${path}/${keyword}/${index}`, nested));
      if (impossible.every(Boolean)) impossiblePath ??= path;
    }
    return impossiblePath;
  }

  const impossible = checkNode(schema, '#', new Set());
  if (impossible) problems.push(`${impossible} has no value satisfying its numeric bounds`);
  return problems;
}

function emptyNumericRange(schema: SchemaFields, types: readonly FieldType[]) {
  if (!types.length || types.some(type => type !== 'number' && type !== 'integer')) return false;
  const { minimum = -Infinity, maximum = Infinity, exclusiveMinimum = -Infinity, exclusiveMaximum = Infinity } = schema;
  const lower = Math.max(minimum, exclusiveMinimum);
  const upper = Math.min(maximum, exclusiveMaximum);
  if (lower > upper || (lower === upper && (lower === exclusiveMinimum || upper === exclusiveMaximum))) return true;
  if (types.includes('number')) return false;
  const first = lower === exclusiveMinimum ? Math.floor(lower) + 1 : Math.ceil(lower);
  const last = upper === exclusiveMaximum ? Math.ceil(upper) - 1 : Math.floor(upper);
  return first > last;
}

function checkEnumValues(
  schema: SchemaFields,
  types: readonly FieldType[],
  pattern: RegExp | undefined,
  path: string,
  problems: string[],
): void {
  const values = schema.enum;
  if (!values) return;

  if (new Set(values).size !== values.length) problems.push(`${path}/enum must list unique values`);

  const unsupported = unsupportedEnumSiblings.find(keyword => schema[keyword] !== undefined);
  if (unsupported || types.includes('object') || types.includes('array')) {
    problems.push(`${path}/enum cannot be combined with ${unsupported ?? 'object or array types'}`);
    return;
  }

  values.forEach((value, index) => {
    const keyword = conflictingEnumKeyword(value, schema, types, pattern);
    if (keyword) problems.push(`${path}/enum/${index} conflicts with ${keyword}`);
  });
}

function conflictingEnumKeyword(
  value: EnumValue,
  { minLength, maxLength, minimum, maximum, exclusiveMinimum, exclusiveMaximum }: SchemaFields,
  types: readonly FieldType[],
  pattern: RegExp | undefined,
): string | undefined {
  const valueType = value === null ? 'null' : typeof value;
  const allowedType = types.some(type => type === valueType || (type === 'integer' && Number.isInteger(value)));
  if (types.length > 0 && !allowedType) return 'type';

  if (typeof value === 'string') {
    const length = [...value].length;
    if (minLength !== undefined && length < minLength) return 'minLength';
    if (maxLength !== undefined && length > maxLength) return 'maxLength';
    if (pattern && !pattern.test(value)) return 'pattern';
  }
  if (typeof value === 'number') {
    if (minimum !== undefined && value < minimum) return 'minimum';
    if (maximum !== undefined && value > maximum) return 'maximum';
    if (exclusiveMinimum !== undefined && value <= exclusiveMinimum) return 'exclusiveMinimum';
    if (exclusiveMaximum !== undefined && value >= exclusiveMaximum) return 'exclusiveMaximum';
  }
  return undefined;
}

function pointerSegment(value: string): string {
  return value.replaceAll('~', '~0').replaceAll('/', '~1');
}
