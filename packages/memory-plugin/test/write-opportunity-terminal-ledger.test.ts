import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import Database from 'better-sqlite3';
import { createWriteOpportunityTerminalLedger } from '../src/people/write-opportunity-terminal-ledger.js';

const owner = 'fixture:owner';
const unrelatedOwner = 'fixture:other';
const lineage = 'reflex:fixture/subject';
const scope = { ownerUserId: owner, dedupeLineage: lineage };
const key = (userId: string, id: string) =>
  `person-memory:write-opportunity-terminal:${encodeURIComponent(userId)}:${encodeURIComponent(id)}`;
const historical = {
  [key(owner, lineage)]: {
    'g:1': 'propose',
    'g:1:at': '4',
    'g:4294967295': 'expired',
    'g:4294967295:at': '20',
    invalidated: 'source_corrected',
    'invalidated:at': '31',
  },
};

test('C2 terminal hash survives cold SQLite reopen, retains times and cannot be replaced by replay', (t) => {
  const directory = mkdtempSync(join(import.meta.dirname, 'synthetic-terminal-'));
  const file = join(directory, 'people.sqlite');
  const initial = new Database(file);
  const before = structuredClone(historical);
  const importer = createWriteOpportunityTerminalLedger(initial);
  assert.deepEqual(importer.importLegacy(owner, historical), { status: 'imported', count: 3 });
  assert.deepEqual(historical, before);
  initial.close();

  const db = new Database(file, { fileMustExist: true });
  t.after(() => db.close());
  const ledger = createWriteOpportunityTerminalLedger(db);
  assert.deepEqual(
    ledger.readLineageStates(owner, [lineage, 'unknown', lineage]),
    new Map([
      [
        lineage,
        {
          invalidatedReason: 'source_corrected',
          terminalGenerations: new Map([
            [1, 'propose'],
            [4294967295, 'expired'],
          ]),
        },
      ],
      ['unknown', { terminalGenerations: new Map() }],
    ]),
  );
  assert.deepEqual(ledger.readLineageStates(unrelatedOwner, [lineage]).get(lineage), {
    terminalGenerations: new Map(),
  });
  assert.deepEqual(
    db.prepare('SELECT recorded_at FROM write_opportunity_terminal_facts ORDER BY generation').pluck().all(),
    [31, 4, 20],
  );
  assert.equal(ledger.recordInvalidated(scope, 'scope_revoked', 40), 'replayed');
  assert.deepEqual(ledger.recordTerminal(scope, 1, 'propose', 50), { status: 'replayed' });
  assert.deepEqual(ledger.recordTerminal(scope, 1, 'defer', 51), {
    status: 'generation_conflict',
    existing: 'propose',
  });
  assert.deepEqual(ledger.recordTerminal(scope, 2, 'defer', 52), { status: 'recorded' });
  assert.deepEqual(ledger.importLegacy(owner, historical), { status: 'replayed', count: 3 });
  assert.throws(
    () =>
      ledger.importLegacy(owner, {
        [key(owner, lineage)]: { ...historical[key(owner, lineage)], 'g:1': 'defer' },
      }),
    /legacy_terminal_import_target_not_empty/,
  );
  assert.equal(ledger.readLineageStates(owner, [lineage]).get(lineage)?.terminalGenerations.get(2), 'defer');
});

test('import is owner-bound and rejects damaged input before a retryable atomic handoff', (t) => {
  const db = new Database(':memory:');
  t.after(() => db.close());
  const ledger = createWriteOpportunityTerminalLedger(db);
  assert.throws(
    () =>
      ledger.importLegacy(owner, {
        ...historical,
        [key(unrelatedOwner, 'foreign')]: { 'g:2': 'abstain', 'g:2:at': '9' },
      }),
    /legacy_terminal_import_owner_mismatch/,
  );
  assert.throws(
    () =>
      ledger.importLegacy(owner, {
        ...historical,
        [key(owner, 'malformed')]: { 'g:2:at': '9' },
      }),
    /legacy_terminal_import_unbound_timestamp/,
  );
  assert.equal(db.prepare('SELECT count(*) FROM write_opportunity_terminal_facts').pluck().get(), 0);
  assert.equal(db.prepare('SELECT count(*) FROM write_opportunity_terminal_imports').pluck().get(), 0);
  assert.deepEqual(ledger.importLegacy(owner, historical), { status: 'imported', count: 3 });
  assert.deepEqual(ledger.recordTerminal({ ...scope, ownerUserId: unrelatedOwner }, 1, 'abstain', 1), {
    status: 'recorded',
  });
  assert.throws(
    () =>
      ledger.importLegacy(unrelatedOwner, {
        [key(unrelatedOwner, lineage)]: { 'g:1': 'abstain' },
      }),
    /legacy_terminal_import_target_not_empty/,
  );
});
