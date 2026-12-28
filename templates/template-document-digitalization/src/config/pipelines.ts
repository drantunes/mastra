import { mkdirSync } from 'node:fs';
import { basename, dirname, isAbsolute, resolve } from 'node:path';
import { z } from 'zod';
import type { DocumentConfiguration, DocumentType } from '../core/contracts.ts';
import { GoogleSheetsDestination } from '../mastra/destinations/google-sheets.ts';
import { LocalJsonDestination } from '../mastra/destinations/local-json.ts';
import { ReductoProvider } from '../mastra/providers/reducto.ts';
import { GoogleDriveSource } from '../mastra/sources/google-drive.ts';
import { LocalFolderSource } from '../mastra/sources/local-folder.ts';
import { isMastraPlatform } from '../mastra/storage/database.ts';
import type { RegistryDatabase } from '../mastra/storage/sql.ts';
import { identifier, PipelineConfigurationError } from './registry.ts';

const text = z.string().trim().min(1);
const directory = text.refine(isAbsolute, 'Use an absolute directory path.').transform(path => resolve(path));
const field = z.preprocess(
  input => (typeof input === 'string' ? { name: input } : input),
  z
    .strictObject({
      name: z.string().regex(/^[a-zA-Z][a-zA-Z0-9_]*$/),
      type: z.enum(['string', 'number', 'boolean']).default('string'),
      description: text.optional(),
      header: text.optional(),
      pattern: z.string().regex(/\S/).optional(),
    })
    .refine(value => !value.pattern || value.type === 'string', 'Only string fields support a pattern.'),
);

const pipeline = z
  .strictObject({
    id: identifier,
    version: identifier.default('v1'),
    source: z.union([directory, z.strictObject({ folderId: text, connectionId: text.optional() })]),
    destination: z.union([
      directory,
      z.strictObject({
        spreadsheetId: text,
        sheetId: z.int().nonnegative(),
        connectionId: text.optional(),
        lastRow: z.int().min(2).default(1000),
      }),
    ]),
    fields: z
      .array(field)
      .min(1)
      .refine(fields => new Set(fields.map(f => f.name)).size === fields.length, 'Field names must be unique.'),
    maxBytes: z.int().positive().default(10_000_000),
    maxConcurrentRuns: z.int().positive().default(2),
  })
  .refine(p => p.source !== p.destination, 'Use separate input and export directories.');

type Profile = z.infer<typeof pipeline>;

export function usesLocalWorkOrders(): boolean {
  return process.env.MASTRA_DEV === 'true' && !isMastraPlatform() && !process.env.DOCUMENT_PIPELINES?.trim();
}

function readProfiles(): Profile[] {
  if (usesLocalWorkOrders()) {
    // mastra dev can point MASTRA_PROJECT_ROOT at the generated .mastra directory.
    const base = resolve(process.env.MASTRA_PROJECT_ROOT || process.cwd());
    const root = resolve(basename(base) === '.mastra' ? dirname(base) : base, 'work-orders');
    const source = resolve(root, 'incoming');
    const destination = resolve(root, 'exports');
    for (const folder of [source, destination]) mkdirSync(folder, { recursive: true, mode: 0o700 });
    return [pipeline.parse({ id: 'work-orders', source, destination, fields: ['ticketNumber'] })];
  }

  const raw = process.env.DOCUMENT_PIPELINES?.trim();
  if (!raw) {
    console.warn(
      'No document pipelines configured. Set DOCUMENT_PIPELINES to start processing or [] to disable scanning.',
    );
    return [];
  }
  let input: unknown;
  try {
    input = JSON.parse(raw);
  } catch {
    throw new PipelineConfigurationError('DOCUMENT_PIPELINES must be a JSON array.');
  }
  const result = z.array(pipeline).safeParse(input);
  if (!result.success) {
    const issue = result.error.issues[0]!;
    throw new PipelineConfigurationError(
      `Invalid DOCUMENT_PIPELINES at ${issue.path.join('.') || 'root'}: ${issue.message}`,
    );
  }
  return result.data;
}

function documentType({ id, version, fields }: Profile): DocumentType {
  const shape: Record<string, z.ZodType> = {};
  for (const { name, type, pattern } of fields) {
    if (type === 'number') shape[name] = z.number();
    else if (type === 'boolean') shape[name] = z.boolean();
    else {
      try {
        const value = z.string().trim().min(1);
        shape[name] = pattern ? value.regex(new RegExp(pattern)) : value;
      } catch {
        throw new PipelineConfigurationError(`Invalid pattern for field "${name}" in pipeline "${id}".`);
      }
    }
  }
  // Let Reducto report missing values. Apply stricter rules during review so operators can correct them.
  return {
    id,
    version,
    schema: z.object(shape),
    extractionSchema: {
      type: 'object',
      properties: Object.fromEntries(
        fields.map(({ name, type, description }) => [
          name,
          { type: [type, 'null'], description: `${description ?? name}. Return null if missing.` },
        ]),
      ),
      required: fields.map(field => field.name),
    },
  };
}

export function documentConfiguration(database: RegistryDatabase): DocumentConfiguration {
  const profiles = readProfiles();
  if (isMastraPlatform()) {
    for (const { id, source, destination } of profiles) {
      if (typeof source === 'string' || typeof destination === 'string') {
        throw new PipelineConfigurationError(`Pipeline "${id}" requires Drive and Sheets on Mastra Platform.`);
      }
      if (!source.connectionId || !destination.connectionId) {
        throw new PipelineConfigurationError(`Pipeline "${id}" requires a connectionId for both Drive and Sheets.`);
      }
    }
  }

  return {
    documentTypes: profiles.map(documentType),
    sources: profiles.map(({ id, source }) =>
      typeof source === 'string' ? new LocalFolderSource(id, source) : new GoogleDriveSource(id, source),
    ),
    destinations: profiles.map(({ id, destination, fields }) =>
      typeof destination === 'string'
        ? new LocalJsonDestination(id, destination)
        : new GoogleSheetsDestination(id, database, {
            ...destination,
            fields: fields.map(({ name, header }) => ({ field: name, header: header ?? name })),
          }),
    ),
    providers: profiles.length ? [ReductoProvider.fromEnvironment()] : [],
    validators: [],
    pipelines: profiles.map(({ id, version, maxBytes, maxConcurrentRuns }) => ({
      id,
      enabled: true,
      source: id,
      destination: id,
      provider: 'reducto',
      documentType: { id, version },
      validators: [],
      limits: { maxBytes, maxConcurrentRuns },
    })),
  };
}
