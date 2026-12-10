import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { type EvidenceSearchDispatch, evidenceSearchResultSchema } from '@clowder-ai/plugin-memory-contract/search';
import type { PluginActionContext } from '@clowder-ai/plugin-sdk';
import Database from 'better-sqlite3';
import { pathToAuthority } from '../src/governance/f163-types.js';
import { EntityRegistryStore } from '../dist/entity/EntityRegistry.js';
import { createOwnedLibraryCatalog } from '../dist/library/owned-library-catalog.js';
import { createOwnedEvidenceSearch } from '../dist/operations/evidence-search.js';
import { SearchOperations } from '../dist/operations/search.js';

const owner = 'alias-owner';
const now = '2026-12-10T00:00:00.000Z';
const actor: PluginActionContext = {
  userId: owner,
  catId: 'user',
  invocationId: 'query',
  threadId: 'default',
  ownerAuthProvenance: 'strict',
  async assertCurrent() {},
};

function fixture(t: TestContext, onThreadRead?: (db: Database.Database) => void) {
  const root = mkdtempSync(join(tmpdir(), 'owned-search-parity-'));
  const docsRoot = join(root, 'docs');
  const library = join(root, 'library');
  mkdirSync(docsRoot);
  mkdirSync(library);
  const db = new Database(join(root, 'evidence.sqlite'));
  t.after(() => {
    db.close();
    rmSync(root, { recursive: true, force: true });
  });
  db.exec(readFileSync(new URL('./fixtures/compatible-evidence-v84.sql', import.meta.url), 'utf8'));
  writeFileSync(
    join(library, 'collections.json'),
    JSON.stringify([
      {
        id: 'research:archive',
        kind: 'research',
        displayName: 'Closed',
        root: join(docsRoot, 'archive'),
        sensitivity: 'public',
        status: 'archived',
      },
    ]),
  );
  const catalog = createOwnedLibraryCatalog(
    {
      db,
      data: { dataDir: root, projectIndex: { docsRoot, ownerUserId: owner }, eventDbPath: ':memory:' },
    },
    { projectDisplayName: 'Parity' },
  );
  assert.ok(catalog);
  const search = createOwnedEvidenceSearch({
    db,
    catalog,
    threads: {
      async list() {
        onThreadRead?.(db);
        return [];
      },
    },
  });
  const query = (text: string, options: EvidenceSearchDispatch['input']['options'] = {}, caller = actor) =>
    search(
      {
        operation: 'search.evidence',
        input: {
          query: text,
          options: {
            dimension: 'project',
            mode: 'lexical',
            includeExpansion: false,
            limit: 10,
            ...options,
          },
        },
      },
      caller,
    ).then((value) => evidenceSearchResultSchema.parse(value));
  const add = (
    anchor: string,
    title: string,
    summary: string,
    options?: { authority?: string; path?: string; kind?: string },
  ) => {
    db.prepare(
      'INSERT INTO evidence_docs(anchor,kind,status,title,summary,source_path,authority,updated_at) VALUES (?,?,?,?,?,?,?,?)',
    ).run(
      anchor,
      options?.kind ?? 'feature',
      'active',
      title,
      summary,
      options?.path ?? 'default.md',
      options?.authority ?? 'observed',
      now,
    );
  };
  const passage = (anchor: string, passageId: string, content: string) =>
    db
      .prepare('INSERT INTO evidence_passages(doc_anchor,passage_id,content,position,created_at) VALUES (?,?,?,0,?)')
      .run(anchor, passageId, content, now);
  const index = () =>
    db.exec(
      "INSERT INTO evidence_fts(evidence_fts) VALUES('rebuild'); INSERT INTO passage_fts(passage_fts) VALUES('rebuild')",
    );
  return { db, add, passage, index, query };
}

test('entity alias summary and raw keep owner, thread, archive and residual-term admission', async (t) => {
  let invalidate = false;
  const { db, add, passage, index, query } = fixture(t, (db) => {
    if (invalidate) db.prepare("UPDATE entity_registry SET status='archived' WHERE entity_id='copper'").run();
  });
  const registry = new EntityRegistryStore(db);
  registry.upsert([
    {
      entityId: 'copper',
      type: 'concept',
      canonicalName: 'Copper Signal',
      aliases: ['Qalbar'],
      visibilityScope: 'private:' + owner,
      provenance: [{ source: 'seed', threadId: 'secret-foreign-thread', messageId: 'secret-message' }],
      updatedAt: now,
    },
    {
      entityId: 'private-face',
      type: 'concept',
      canonicalName: 'Private Face',
      aliases: ['GhostNick'],
      visibilityScope: 'private:someone-else',
      provenance: [],
      updatedAt: now,
    },
  ]);
  add('signal-doc', 'Copper Signal', 'Signal dossier');
  add('signal-archived', 'Copper Signal', 'Closed record', { path: 'archive/rules.md' });
  add('thread-foreign', 'Copper Signal', 'Protected conversation', { kind: 'thread', path: 'threads/foreign' });
  add('private-doc', 'Private Face', 'Other owner');
  passage('signal-doc', 'related', 'Copper Signal rules cover an alloy.');
  passage('signal-doc', 'unrelated', 'Copper Signal rules discuss cables.');
  passage('signal-archived', 'hidden', 'Copper Signal rules cover an alloy.');
  passage('thread-foreign', 'foreign', 'Copper Signal rules cover an alloy.');
  index();
  registry.refreshMentions(['signal-doc', 'signal-archived', 'thread-foreign', 'private-doc']);

  const summary = await query('Qalbar');
  assert.deepEqual(
    summary.results.map(({ anchor, matchReason }) => [anchor, matchReason]),
    [['signal-doc', 'entity:copper']],
  );
  const raw = await query('Qalbar alloy', { depth: 'raw' });
  assert.equal(raw.results[0]?.anchor, 'signal-doc');
  assert.equal(raw.results[0]?.matchReason, 'entity:copper');

  const docMatches = summary.results[0]?.entityMatches;
  assert.ok(docMatches?.length);
  assert.ok(!JSON.stringify(docMatches).includes('secret-'));
  assert.deepEqual(
    raw.results[0]?.entityMatches?.flatMap(({ passageId }) => passageId ?? []),
    ['related'],
  );
  assert.deepEqual(
    raw.results[0]?.passages?.map(({ passageId }) => passageId),
    ['related'],
  );
  assert.ok(raw.results.every(({ anchor }) => anchor === 'signal-doc'));
  assert.deepEqual((await query('GhostNick')).results, []);
  assert.deepEqual(
    (await query('Qalbar', {}, { ...actor, ownerAuthProvenance: 'compatibility_fallback' })).results,
    [],
  );
  assert.deepEqual((await query('Qalbar', { threadId: 'foreign' })).results, []);
  invalidate = true;
  assert.deepEqual((await query('Qalbar')).results, []);
});

test('authority boosting considers candidates before truncation and preserves an exact match', async (t) => {
  const { add, index, query } = fixture(t);
  const previous = process.env.F163_AUTHORITY_BOOST;
  t.after(() => {
    if (previous === undefined) delete process.env.F163_AUTHORITY_BOOST;
    else process.env.F163_AUTHORITY_BOOST = previous;
  });
  add('observed', 'First note', 'Boostneedle witness');
  add('constitutional', 'Other note', 'Boostneedle witness', { authority: 'constitutional' });
  add('pin-exact', 'Exact record', 'Pin-exact context');
  add('pin-strong', 'Other record', 'Pin-exact context', { authority: 'constitutional' });
  index();
  process.env.F163_AUTHORITY_BOOST = 'off';
  assert.equal((await query('Boostneedle', { limit: 1 })).results[0]?.anchor, 'observed');
  process.env.F163_AUTHORITY_BOOST = 'shadow';
  assert.equal((await query('Boostneedle', { limit: 1 })).results[0]?.anchor, 'observed');
  process.env.F163_AUTHORITY_BOOST = 'on';
  assert.equal((await query('Boostneedle', { limit: 1 })).results[0]?.anchor, 'constitutional');
  assert.equal((await query('pin-exact', { limit: 1 })).results[0]?.anchor, 'pin-exact');
});

test('private Evidence preserves the F163 compression-off search baseline', async (t) => {
  const { db, add, index, query } = fixture(t);
  const key = 'F163_COMPRESSION';
  const previous = process.env[key];
  t.after(() => {
    if (previous === undefined) delete process.env[key];
    else process.env[key] = previous;
  });
  add('backstop', 'Backstop reference', 'Frostneedle source');
  add('visible', 'Current reference', 'Frostneedle current');
  db.exec("UPDATE evidence_docs SET activation = 'backstop' WHERE anchor = 'backstop'");
  index();
  process.env[key] = 'off';
  const off = await query('Frostneedle');
  assert.deepEqual(off.results.map(({ anchor }) => anchor).sort(), ['backstop', 'visible']);
  assert.equal(off.governance?.flags.compression, 'off');
  assert.equal((await query('Frostneedle current')).governance?.variantId, off.governance?.variantId);
  process.env[key] = 'apply';
  assert.deepEqual((await query('Frostneedle')).results.map(({ anchor }) => anchor), ['visible']);
});

test('scoped raw queries include the primary conversation without unrelated cross-posts', async (t) => {
  const { db, add, passage, index } = fixture(t);
  add('thread-main', 'Frostneedle release', 'Detailed plan', { kind: 'thread' });
  add('thread-cross-post', 'Other release', 'Separate plan', { kind: 'thread' });
  add('session-other', 'Other archive', 'Separate plan', { kind: 'session' });
  passage('thread-main', 'primary-message', 'Frostneedle release implementation');
  passage('thread-cross-post', 'quoted-message', 'Cross-post from Frostneedle release, with heliofoil details');
  passage('session-other', 'archive-message', 'Frostneedle release comparison only in assemblyarchive');
  index();
  const search = new SearchOperations(db, undefined, async () => {});
  const scoped = await search.query({ query: 'Frostneedle release', options: { scope: 'threads', depth: 'raw' } });
  assert.deepEqual(scoped.hits.map(({ anchor }) => anchor), ['thread-main']);
  assert.deepEqual(scoped.hits[0]?.passages?.map(({ passageId }) => passageId), ['primary-message']);
  const unscoped = await search.query({ query: 'Frostneedle release', options: { depth: 'raw' } });
  assert.ok(unscoped.hits.some(({ anchor }) => anchor === 'thread-cross-post'));
  const passageOnly = await search.query({ query: 'heliofoil', options: { scope: 'threads', depth: 'raw' } });
  assert.deepEqual(passageOnly.hits.map(({ anchor }) => anchor), ['thread-cross-post']);
  const wrongKind = await search.query({ query: 'assemblyarchive', options: { scope: 'threads', depth: 'raw' } });
  assert.deepEqual(wrongKind.hits, []);
  const exact = await search.query({ query: 'Frostneedle release', options: { scope: 'threads', threadId: 'cross-post', depth: 'raw' } });
  assert.deepEqual(exact.hits.map(({ anchor }) => anchor), ['thread-cross-post']);
});

test('F163 derives indexed authority consistently for POSIX, Windows and document anchors', () => {
  for (const [path, expected] of [
    ['docs/lessons-learned.md', 'constitutional'],
    ['docs/SOP.md', 'constitutional'],
    ['cat-cafe-skills\\refs\\shared-rules.md', 'constitutional'],
    ['doc:decisions/009.md', 'validated'],
    ['features\\assets\\F088\\acceptance-criteria.md', 'validated'],
    ['docs/architecture/memory-system-overview.md', 'validated'],
    ['docs\\discussions\\feature/README.md', 'candidate'],
    ['docs/research/review.md', 'candidate'],
    ['plans/retrieval.md', 'candidate'],
    ['random/file.md', 'observed'],
  ]) {
    assert.equal(pathToAuthority(path), expected, path);
  }
});
