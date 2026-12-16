import { z } from 'zod';
import type {
  DocumentConfiguration,
  DocumentType,
  JsonObject,
  PipelineDefinition,
  ResolvedPipeline,
} from '../core/contracts.ts';

const identifier = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/);
const typeReference = z.object({ id: identifier, version: identifier });
const pipelineFields = z.object({
  id: identifier,
  enabled: z.boolean(),
  source: identifier,
  documentType: typeReference,
  provider: identifier,
  validators: z.array(identifier),
  destination: identifier,
  limits: z.object({
    maxBytes: z.int().positive(),
    maxConcurrentRuns: z.int().positive(),
  }),
});

export class PipelineConfigurationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PipelineConfigurationError';
  }
}

export function registerPipelines(config: DocumentConfiguration): ReadonlyMap<string, ResolvedPipeline> {
  const documentTypes = indexBy('document type version', config.documentTypes, documentType => {
    if (!typeReference.safeParse(documentType).success) {
      throw new PipelineConfigurationError('Document types require a valid ID and version.');
    }
    return typeKey(documentType);
  });
  const sources = indexById('source', config.sources);
  const providers = indexById('provider', config.providers);
  const validators = indexById('validator', config.validators);
  const destinations = indexById('destination', config.destinations);
  const pipelines = indexById('pipeline', config.pipelines);
  const resolved = new Map<string, ResolvedPipeline>();

  for (const pipeline of pipelines.values()) {
    const definition = pipelineFields.safeParse(pipeline);
    if (!definition.success) {
      const field = definition.error.issues[0]?.path.join('.') || 'definition';
      throw new PipelineConfigurationError(`Pipeline "${pipeline.id}" has an invalid ${field}.`);
    }

    const { id, enabled, limits } = definition.data;
    const documentType = requireReference(
      pipeline,
      'document type version',
      typeKey(pipeline.documentType),
      documentTypes,
    );
    const provider = requireReference(pipeline, 'provider', pipeline.provider, providers);
    const extractionSchema = documentType.extractionSchema ?? convertExtractionSchema(pipeline.id, documentType.schema);
    const problems = provider.checkExtractionSchema(extractionSchema);
    if (problems.length > 0) {
      throw new PipelineConfigurationError(
        `Pipeline "${id}" is incompatible with provider "${provider.id}": ${problems.join('; ')}. Configure a compatible extractionSchema.`,
      );
    }

    resolved.set(id, {
      id,
      enabled,
      limits,
      documentType,
      extractionSchema,
      provider,
      source: requireReference(pipeline, 'source', pipeline.source, sources),
      validators: [...new Set(pipeline.validators)].map(key =>
        requireReference(pipeline, 'validator', key, validators),
      ),
      destination: requireReference(pipeline, 'destination', pipeline.destination, destinations),
    });
  }
  return resolved;
}

function convertExtractionSchema(pipelineId: string, schema: DocumentType['schema']): JsonObject {
  try {
    return z.toJSONSchema(schema, {
      target: 'draft-2020-12',
      io: 'input',
      unrepresentable({ path, message }) {
        throw extractionMappingError(pipelineId, path, message);
      },
      override({ zodSchema, path }) {
        const { def } = zodSchema._zod;
        // Input conversion omits downstream pipe constraints and arbitrary refinement behavior.
        if (def.type === 'pipe' || def.type === 'transform') {
          throw extractionMappingError(pipelineId, path, 'Zod transformations and pipes require explicit mapping');
        }
        if (
          def.checks?.some(
            ({ _zod: { def: check } }) =>
              check.check === 'custom' ||
              check.check === 'overwrite' ||
              (check.check === 'string_format' &&
                'pattern' in check &&
                check.pattern instanceof RegExp &&
                !isWholeStringPattern(check.pattern)),
          )
        ) {
          throw extractionMappingError(pipelineId, path, 'A refinement cannot be expressed in JSON Schema');
        }
      },
    }) as JsonObject;
  } catch (error) {
    if (error instanceof PipelineConfigurationError) throw error;
    throw new PipelineConfigurationError(
      `Pipeline "${pipelineId}" contains a schema that Zod cannot convert. Configure an explicit extractionSchema.`,
    );
  }
}

// Reducto matches the entire field. A top-level alternative can bypass either anchor.
function isWholeStringPattern({ source, flags }: RegExp): boolean {
  if (flags || !source.startsWith('^') || !source.endsWith('$')) return false;
  let inClass = false;
  let depth = 0;
  for (let i = 1; i < source.length - 1; i++) {
    const token = source[i];
    if (token === '\\') {
      if (++i === source.length - 1) return false;
    } else if (inClass) {
      if (token === ']') inClass = false;
    } else if (token === '[') inClass = true;
    else if (token === '(') depth++;
    else if (token === ')') depth--;
    else if (token === '|' && depth === 0) return false;
  }
  return true;
}

function extractionMappingError(
  pipelineId: string,
  path: (string | number)[],
  message: string,
): PipelineConfigurationError {
  const location = ['#', ...path.map(segment => String(segment).replaceAll('~', '~0').replaceAll('/', '~1'))].join('/');
  return new PipelineConfigurationError(
    `Pipeline "${pipelineId}" cannot convert ${location}: ${message}. Configure an explicit extractionSchema.`,
  );
}

function typeKey(reference: PipelineDefinition['documentType']): string {
  return `${reference.id}@${reference.version}`;
}

function indexById<T extends { readonly id: string }>(kind: string, entries: readonly T[]): Map<string, T> {
  return indexBy(kind, entries, entry => {
    if (!identifier.safeParse(entry.id).success) {
      throw new PipelineConfigurationError(`Each ${kind} requires a valid ID.`);
    }
    return entry.id;
  });
}

function indexBy<T>(kind: string, entries: readonly T[], getKey: (entry: T) => string): Map<string, T> {
  const indexed = new Map<string, T>();
  for (const entry of entries) {
    const key = getKey(entry);
    if (indexed.has(key)) {
      throw new PipelineConfigurationError(`Duplicate ${kind} "${key}".`);
    }
    indexed.set(key, entry);
  }
  return indexed;
}

function requireReference<T>(pipeline: PipelineDefinition, kind: string, key: string, entries: Map<string, T>): T {
  const reference = entries.get(key);
  if (!reference) {
    throw new PipelineConfigurationError(`Pipeline "${pipeline.id}" references unknown ${kind} "${key}".`);
  }
  return reference;
}
