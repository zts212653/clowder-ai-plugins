import { z } from 'zod';

export const libraryCollectionSensitivity = z.enum(['public', 'internal', 'private', 'restricted']);
export const libraryCollectionManifestSchema = z.object({
  id: z.string().min(1),
  kind: z.string(),
  displayName: z.string(),
  sensitivity: libraryCollectionSensitivity,
  status: z.string().optional(),
}).passthrough();

const collectionId = z.string().min(1);
const empty = z.object({}).strict();

export const libraryReadDispatchSchema = z.discriminatedUnion('operation', [
  z.object({ operation: z.literal('library.catalog'), input: empty }).strict(),
  z.object({ operation: z.literal('library.read'), input: z.object({ collectionId }).strict() }).strict(),
  z.object({
    operation: z.literal('library.documents'),
    input: z.object({ collectionId, offset: z.number().int().min(0).max(1_000_000) }).strict(),
  }).strict(),
  z.object({ operation: z.literal('library.page_overview'), input: empty }).strict(),
  z.object({ operation: z.literal('library.feed'), input: empty }).strict(),
]);

export type LibraryReadDispatch = z.infer<typeof libraryReadDispatchSchema>;
export const libraryReadOperations = libraryReadDispatchSchema.options.map((schema) => schema.shape.operation.value);

export interface LibraryCollectionReadMount {
  readonly manifest: z.infer<typeof libraryCollectionManifestSchema>;
  /** Host-resolved existing data path, unavailable for a store without a persistent database. */
  readonly sqlitePath?: string;
  readonly defaultTarget: boolean;
}

export interface LibraryReadSourcePort {
  mounts(input: { operation: LibraryReadDispatch['operation']; collectionId?: string }): Promise<readonly LibraryCollectionReadMount[]>;
}

export const libraryReadErrorSchema = z.object({ status: z.union([z.literal(404), z.literal(503)]), error: z.string() }).strict();
