import { z } from 'zod';
import { libraryCollectionManifestSchema, libraryCollectionSensitivity } from './library-read.js';

const input = z.object({ collectionId: z.string().min(1) }).strict();
const collectionKind = z.enum(['project', 'world', 'domain', 'research', 'global']);
const collectionName = z.string().trim().min(1).max(200);
const register = z
  .object({
    id: z
      .string()
      .max(160)
      .regex(/^[a-z]+:[a-z][a-z0-9-]*$/u),
    kind: collectionKind,
    name: collectionName,
    displayName: collectionName,
    root: z.string().min(1).optional(),
    sensitivity: libraryCollectionSensitivity.optional(),
    scannerLevel: z.union([z.literal(0), z.literal(1), z.literal(2), z.literal(3), z.literal('auto')]).optional(),
    indexPolicy: z.object({ autoRebuild: z.boolean().optional() }).strict().optional(),
    exclude: z.string().array().optional(),
  })
  .strict()
  .refine(({ id, kind }) => id.startsWith(kind + ':'), { message: 'Collection id must match kind' });

export type LibraryRegisterInput = z.infer<typeof register>;
export const libraryWriteDispatchSchema = z.discriminatedUnion('operation', [
  z.object({ operation: z.literal('library.archive'), input }).strict(),
  z.object({ operation: z.literal('library.unarchive'), input }).strict(),
  z.object({ operation: z.literal('library.register'), input: register }).strict(),
  z.object({
    operation: z.literal('library.bind_dry_run'),
    input: z.object({
      root: z.string().min(1).max(4096),
      exclude: z.string().array().optional(),
      authorityCeiling: z.string().optional(),
    }).strict(),
  }).strict(),
  z
    .object({
      operation: z.literal('library.sensitivity'),
      input: input.extend({
        sensitivity: libraryCollectionSensitivity,
        confirm: z.boolean().optional(),
      }),
    })
    .strict(),
  z
    .object({
      operation: z.literal('library.rebuild'),
      input: z
        .object({
          collectionId: z.string().min(1),
          force: z.boolean().optional(),
        })
        .strict(),
    })
    .strict(),
]);
export type LibraryWriteDispatch = z.infer<typeof libraryWriteDispatchSchema>;
export const libraryWriteOperations = [
  'library.archive',
  'library.unarchive',
  'library.register',
  'library.sensitivity',
  'library.rebuild',
  'library.bind_dry_run',
] as const satisfies readonly LibraryWriteDispatch['operation'][];
export const libraryWriteErrorSchema = z
  .object({
    status: z.union([z.literal(400), z.literal(403), z.literal(404), z.literal(409), z.literal(503)]),
    error: z.string(),
  })
  .strict();
const manifestResult = z.union([
  z.object({ manifest: libraryCollectionManifestSchema }).strict(),
  libraryWriteErrorSchema,
]);
const change = {
  direction: z.enum(['widening', 'narrowing', 'none']),
  from: libraryCollectionSensitivity,
  to: libraryCollectionSensitivity,
};
const sensitivityResult = z.union([
  z.object({ ...change, reindexTriggered: z.literal(true).optional() }).strict(),
  z
    .object({
      ...change,
      direction: z.literal('widening'),
      status: z.literal(409),
      requiresConfirmation: z.literal(true),
      message: z.string(),
    })
    .strict(),
  libraryWriteErrorSchema,
]);
const secretFinding = z.object({
  type: z.string(),
  file: z.string(),
  line: z.number().int().positive(),
  snippet: z.string(),
}).strict();
const dryRunReport = z.object({
  root: z.string(),
  totalFiles: z.number().int().nonnegative(),
  markdownFiles: z.number().int().nonnegative(),
  excludedDirs: z.number().int().nonnegative(),
  excludedFiles: z.number().int().nonnegative(),
  authorityHits: z.record(z.string(), z.number().int().nonnegative()),
  secretFindings: z.number().int().nonnegative(),
  secretDetails: secretFinding.array(),
  safe: z.boolean(),
}).strict();

export const libraryWriteResponses = {
  'library.archive': manifestResult,
  'library.unarchive': manifestResult,
  'library.register': manifestResult,
  'library.bind_dry_run': z.union([dryRunReport, libraryWriteErrorSchema]),
  'library.sensitivity': sensitivityResult,
  'library.rebuild': z.union([
    z
      .object({
        indexed: z.number().int().nonnegative(),
        skipped: z.number().int().nonnegative(),
        blocked: z.boolean(),
        secretFindings: secretFinding.array(),
        rejectedAnchors: z.array(z.string()).optional(),
      })
      .strict(),
    libraryWriteErrorSchema,
  ]),
} as const;
