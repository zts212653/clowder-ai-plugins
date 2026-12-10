import { createHash } from 'node:crypto';
import { writeOpportunityLineageV1Schema } from '@clowder-ai/plugin-memory-contract/people';
import type Database from 'better-sqlite3';
import { z } from 'zod';

const terminalOutcome = z.enum(['propose', 'defer', 'abstain', 'expired']);
const invalidationReason = z.enum(['source_corrected', 'source_forgotten', 'scope_revoked', 'superseded']);
type TerminalOutcome = z.infer<typeof terminalOutcome>;
type InvalidationReason = z.infer<typeof invalidationReason>;
const generationSchema = writeOpportunityLineageV1Schema.shape.generation;
const timestamp = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const legacyTimestamp = z
  .string()
  .regex(/^(0|[1-9]\d*)$/)
  .transform(Number)
  .pipe(timestamp)
  .optional();
const legacyGeneration = z
  .string()
  .regex(/^g:[1-9]\d*$/)
  .transform((field) => Number(field.slice(2)))
  .pipe(generationSchema);
const legacyHashesSchema = z.record(z.string(), z.record(z.string(), z.string()));
type Scope = { ownerUserId: string; dedupeLineage: string };
type Fact = { generation: number; value: TerminalOutcome | InvalidationReason; recordedAt: number | null };

function readLegacyTerminalFacts(ownerUserId: string, value: unknown) {
  const hashes = legacyHashesSchema.parse(value);
  const prefix = `person-memory:write-opportunity-terminal:${encodeURIComponent(ownerUserId)}:`;
  return Object.entries(hashes)
    .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
    .flatMap(([key, hash]) => {
      if (!key.startsWith(prefix)) throw new Error('legacy_terminal_import_owner_mismatch');
      const encoded = key.slice(prefix.length);
      const lineage = decodeURIComponent(encoded);
      if (!lineage || encodeURIComponent(lineage) !== encoded) throw new Error('legacy_terminal_import_invalid_key');
      const fields = Object.keys(hash).sort();
      if (fields.some((field) => field.endsWith(':at') && !Object.hasOwn(hash, field.slice(0, -3))))
        throw new Error('legacy_terminal_import_unbound_timestamp');
      return fields
        .filter((field) => !field.endsWith(':at'))
        .map((field) => {
          const generation = field === 'invalidated' ? 0 : legacyGeneration.parse(field);
          const outcome = generation === 0 ? invalidationReason.parse(hash[field]) : terminalOutcome.parse(hash[field]);
          const recordedAt = legacyTimestamp.parse(hash[`${field}:at`]) ?? null;
          return { lineage, generation, outcome, recordedAt };
        });
    });
}

export function createWriteOpportunityTerminalLedger(db: Database.Database) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS write_opportunity_terminal_facts (
      owner_user_id TEXT NOT NULL,
      dedupe_lineage TEXT NOT NULL,
      generation INTEGER NOT NULL,
      value TEXT NOT NULL,
      recorded_at INTEGER,
      PRIMARY KEY (owner_user_id, dedupe_lineage, generation)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS write_opportunity_terminal_imports (
      owner_user_id TEXT PRIMARY KEY,
      sha256 TEXT NOT NULL
    ) STRICT;
  `);
  const load = db.prepare<[string, string], Fact>(`
    SELECT generation, value, recorded_at AS recordedAt FROM write_opportunity_terminal_facts
    WHERE owner_user_id = ? AND dedupe_lineage = ? ORDER BY generation
  `);
  const find = db
    .prepare<[string, string, number], TerminalOutcome>(`
    SELECT value FROM write_opportunity_terminal_facts WHERE owner_user_id = ? AND dedupe_lineage = ? AND generation = ?
  `)
    .pluck();
  const insert = db.prepare<[string, string, number, Fact['value'], number | null]>(`
    INSERT OR IGNORE INTO write_opportunity_terminal_facts
    (owner_user_id, dedupe_lineage, generation, value, recorded_at) VALUES (?, ?, ?, ?, ?)
  `);
  const removeLineage = db.prepare(
    'DELETE FROM write_opportunity_terminal_facts WHERE owner_user_id=? AND dedupe_lineage=?',
  );
  const hasFacts = db.prepare<[string]>(
    'SELECT 1 FROM write_opportunity_terminal_facts WHERE owner_user_id = ? LIMIT 1',
  );
  const previousImport = db
    .prepare<[string], string>('SELECT sha256 FROM write_opportunity_terminal_imports WHERE owner_user_id = ?')
    .pluck();
  const saveImport = db.prepare<[string, string]>(
    'INSERT INTO write_opportunity_terminal_imports (owner_user_id, sha256) VALUES (?, ?)',
  );

  return {
    purgeFromPersonClosure(ownerUserId: string, lineage: string) {
      if (!db.inTransaction) throw new Error('Person forget requires the private SQLite transaction');
      removeLineage.run(ownerUserId, lineage);
    },
    recordTerminal: db.transaction((scope: Scope, generation: number, outcome: TerminalOutcome, recordedAt: number) => {
      generationSchema.parse(generation);
      const { ownerUserId, dedupeLineage } = scope;
      if (insert.run(ownerUserId, dedupeLineage, generation, outcome, recordedAt).changes)
        return { status: 'recorded' } as const;
      const existing = find.get(ownerUserId, dedupeLineage, generation);
      if (existing === outcome) return { status: 'replayed' } as const;
      return { status: 'generation_conflict', existing } as const;
    }).immediate,
    recordInvalidated(scope: Scope, reason: InvalidationReason, recordedAt: number) {
      return insert.run(scope.ownerUserId, scope.dedupeLineage, 0, reason, recordedAt).changes
        ? 'recorded'
        : 'replayed';
    },
    readLineageStates(ownerUserId: string, dedupeLineages: readonly string[]) {
      return new Map(
        [...new Set(dedupeLineages)].map((lineage) => {
          const facts = load.all(ownerUserId, lineage);
          const invalidation = facts.find((fact) => fact.generation === 0);
          const existing = facts.filter((fact) => fact.generation > 0);
          return [
            lineage,
            {
              ...(invalidation && { invalidatedReason: invalidation.value as InvalidationReason }),
              terminalGenerations: new Map(
                existing.map(({ generation, value }) => [generation, value as TerminalOutcome]),
              ),
            },
          ] as const;
        }),
      );
    },
    importLegacy: db.transaction((ownerUserId: string, value: unknown) => {
      const facts = readLegacyTerminalFacts(ownerUserId, value);
      const hash = createHash('sha256').update(JSON.stringify(facts)).digest('hex');
      const previous = previousImport.get(ownerUserId);
      if (previous === hash) return { status: 'replayed', count: facts.length } as const;
      if (previous || hasFacts.get(ownerUserId)) throw new Error('legacy_terminal_import_target_not_empty');
      for (const { lineage, generation, outcome, recordedAt } of facts) {
        insert.run(ownerUserId, lineage, generation, outcome, recordedAt);
      }
      saveImport.run(ownerUserId, hash);
      return { status: 'imported', count: facts.length } as const;
    }).immediate,
  };
}
