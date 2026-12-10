import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import {
  evidenceCoverageResultSchema,
  type EvidenceSearchDispatch,
  evidenceSearchResultSchema,
} from '@clowder-ai/plugin-memory-contract/search';
import type { PluginActionContext, PluginThreadHost } from '@clowder-ai/plugin-sdk';
import Database from 'better-sqlite3';
import { createOwnedLibraryCatalog } from '../dist/library/owned-library-catalog.js';
import { createOwnedEvidenceSearch } from '../dist/operations/evidence-search.js';

const schema = readFileSync(new URL('./fixtures/compatible-evidence-v84.sql', import.meta.url), 'utf8');
const updatedAt = '2026-12-09T00:00:00.000Z';
const owner = 'search-owner';
const actor: PluginActionContext = {
  userId: owner,
  catId: 'user',
  invocationId: 'test',
  threadId: 'default',
  ownerAuthProvenance: 'strict',
  async assertCurrent() {},
};

test('federates evidence across private installations and never delivers an archived or unauthorized result', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'owned-evidence-search-'));
  const docsRoot = join(root, 'docs');
  const library = join(root, 'library');
  const globalDbPath = join(root, 'global_knowledge.sqlite');
  mkdirSync(docsRoot);
  mkdirSync(library);
  const stores: Database.Database[] = [];
  t.after(() => {
    for (const db of stores) db.close();
    rmSync(root, { recursive: true, force: true });
  });
  const mount = (path: string) => {
    mkdirSync(dirname(path), { recursive: true });
    const db = new Database(path);
    db.exec(schema);
    stores.push(db);
    return db;
  };
  const insert = (db: Database.Database, anchor: string, title: string, sourcePath: string, kind = 'feature') =>
    db
      .prepare(`INSERT INTO evidence_docs(anchor,kind,status,title,summary,keywords,source_path,source_hash,updated_at)
      VALUES (?,?,'active',?,'needle summary','["needle"]',?,'hash',?)`)
      .run(anchor, kind, title, sourcePath, updatedAt);
  const home = mount(join(root, 'evidence.sqlite'));
  insert(home, 'F123', 'Project needle', 'features/F123.md');
  insert(home, 'F124', 'Hidden nested archived needle', 'nested/hidden.md');
  insert(home, 'thread-mine', 'Owner needle thread', 'threads/mine', 'thread');
  insert(home, 'thread-foreign', 'Foreign needle thread', 'threads/foreign', 'thread');
  const global = mount(globalDbPath);
  insert(global, 'method-1', 'Global needle', 'methods/example.md');
  const manifests = ['vault', 'secured', 'archived', 'missing'].map((name) => ({
    id: 'research:' + name,
    kind: 'research',
    displayName: name,
    root: name === 'archived' ? join(docsRoot, 'nested') : join(root, name),
    sensitivity: name === 'secured' ? 'private' : 'public',
    status: name === 'archived' ? 'archived' : 'active',
    ...(name === 'secured' ? { ownerUserId: owner } : {}),
  }));
  const copyCatalog = () => writeFileSync(join(library, 'collections.json'), JSON.stringify(manifests));
  copyCatalog();
  for (const [name, anchor] of [
    ['vault', 'vault-1'],
    ['secured', 'private-1'],
    ['archived', 'archive-1'],
  ] as const) {
    const db = mount(join(library, 'research-' + name, 'evidence.sqlite'));
    if (name === 'vault') for (let i = 0; i < 26; i++) insert(db, 'distilled:' + i, 'needle', 'distilled/' + i + '.md');
    insert(db, anchor, name + ' searchable needle', 'articles/protected.md');
    db.prepare(`INSERT INTO evidence_passages(doc_anchor,passage_id,content,position,created_at)
      VALUES (?,'paragraph','A raw needle passage',0,?)`).run(anchor, updatedAt);
    db.exec("INSERT INTO passage_fts(passage_fts) VALUES('rebuild')");
  }
  for (const db of stores) db.exec("INSERT INTO evidence_fts(evidence_fts) VALUES('rebuild')");
  const catalog = createOwnedLibraryCatalog(
    {
      db: home,
      data: {
        dataDir: root,
        projectIndex: { docsRoot, ownerUserId: owner },
        eventDbPath: ':memory:',
        globalDbPath,
      },
    },
    { projectDisplayName: 'Project' },
  );
  assert.ok(catalog);
  let dropThreadOnRecheck = false;
  let threadReads = 0;
  const threads: Pick<PluginThreadHost, 'list'> = {
    async list({ threadIds } = {}) {
      return (
        threadIds?.flatMap((id) =>
          id === 'mine' && (!dropThreadOnRecheck || ++threadReads === 1)
            ? [
                {
                  id,
                  createdBy: owner,
                  deepLinkUrl: '/threads/mine',
                  title: 'Owner thread',
                  createdAt: 0,
                  lastActiveAt: 0,
                  preferredCats: [],
                  featureRefs: [],
                },
              ]
            : [],
        ) ?? []
      );
    },
  };
  const search = createOwnedEvidenceSearch({ catalog, db: home, threads });
  const call = async (options: EvidenceSearchDispatch['input']['options'], caller = actor) =>
    evidenceSearchResultSchema.parse(
      await search({ operation: 'search.evidence', input: { query: 'needle', options } }, caller),
    );

  const defaultSearch = await call({ scope: 'docs', explain: true });
  assert.deepEqual(defaultSearch.sources, ['project', 'global']);
  assert.deepEqual(
    defaultSearch.results.map(({ anchor }) => anchor),
    ['F123', 'method-1'],
  );
  assert.ok(defaultSearch.deprecationWarnings?.length);
  const result = defaultSearch.results[0];
  assert.equal(result?.summary, 'needle summary');
  assert.equal(result?.matchReason, 'title');
  assert.equal(result?.rankingFactors?.bm25Score, 1);
  assert.deepEqual(result?.readRef, {
    kind: 'file',
    path: 'docs/features/F123.md',
    startLine: 1,
    endLine: 120,
  });
  assert.equal(result?.sourceHash, 'hash');

  const wide = await call({ dimension: 'library', scope: 'docs', limit: 5 });
  assert.ok(wide.results.some(({ anchor }) => anchor === 'vault-1'));
  assert.deepEqual(
    wide.collectionGroups?.map(({ collectionId, status }) => [collectionId, status]),
    [
      ['project:cat-cafe', 'ok'],
      ['global:methods', 'ok'],
      ['research:vault', 'ok'],
      ['research:missing', 'skipped'],
    ],
  );
  const explicit = await call({
    dimension: 'collection',
    collections: ['research:secured', 'research:vault', 'research:archived'],
  });
  assert.deepEqual(
    explicit.collectionGroups?.map(({ collectionId }) => collectionId),
    ['research:secured', 'research:vault'],
  );
  const hidden = explicit.results.find(({ anchor }) => anchor === 'private-1');
  assert.deepEqual(hidden, {
    anchor: 'private-1',
    kind: 'feature',
    title: '[redacted — private collection]',
    updatedAt,
    status: 'active',
  });
  const compatibility = await call(
    { dimension: 'collection', collections: ['research:secured'] },
    { ...actor, ownerAuthProvenance: 'compatibility_fallback' },
  );
  assert.deepEqual(compatibility.results, []);

  const raw = await call({
    dimension: 'collection',
    collections: ['research:vault'],
    depth: 'raw',
  });
  assert.deepEqual(
    raw.results[0]?.passages?.map(({ passageId, content }) => [passageId, content]),
    [['paragraph', 'A raw needle passage']],
  );
  assert.deepEqual(raw.results[0]?.readRef, {
    kind: 'file',
    path: 'cat-cafe://collection/research%3Avault/articles/protected.md',
    startLine: 1,
    endLine: 120,
  });
  const scoped = await call({ scope: 'threads' });
  assert.deepEqual(scoped.sources, ['project']);
  assert.deepEqual(
    scoped.results.map(({ anchor }) => anchor),
    ['thread-mine'],
  );
  assert.deepEqual((await call({ threadId: 'foreign' })).results, []);
  dropThreadOnRecheck = true;
  assert.deepEqual((await call({ threadId: 'mine' })).results, []);

  const archived = manifests.find(({ id }) => id === 'research:vault');
  assert.ok(archived);
  archived.status = 'archived';
  copyCatalog();
  const afterArchive = await call({ dimension: 'library' });
  assert.ok(!afterArchive.results.some(({ anchor }) => anchor === 'vault-1'));
  assert.ok(!afterArchive.collectionGroups?.some(({ collectionId }) => collectionId === 'research:vault'));
});

test('default expansion retains keyword, exact thread and L0 hints behind the same catalog boundary', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'owned-evidence-expansion-'));
  const docsRoot = join(root, 'docs');
  const library = join(root, 'library');
  const db = new Database(join(root, 'evidence.sqlite'));
  for (const folder of [docsRoot, library, join(root, 'scripts'), join(root, 'packages', 'shared', 'src')])
    mkdirSync(folder, { recursive: true });
  t.after(() => {
    db.close();
    rmSync(root, { recursive: true, force: true });
  });
  writeFileSync(
    join(root, 'scripts', 'compile-system-prompt-l0.mjs'),
    "import { captureL0Input } from '@cat-cafe/shared/l0-input-capture';\n",
  );
  writeFileSync(
    join(root, 'packages', 'shared', 'src', 'l0-input-capture.ts'),
    [
      'export const L0_SECTION_TEMPLATES = {',
      "  L3_CONTENT: 'l3-routing-rules.md',",
      "  L4_CONTENT: 'l4-iron-laws.md',",
      '};',
    ].join('\n'),
  );
  writeFileSync(
    join(library, 'collections.json'),
    JSON.stringify([
      {
        id: 'research:archived',
        kind: 'research',
        displayName: 'Archive',
        root: join(docsRoot, 'archive'),
        sensitivity: 'public',
        status: 'archived',
      },
    ]),
  );
  db.exec(schema);
  const insert =
    db.prepare(`INSERT INTO evidence_docs(anchor,kind,status,title,summary,keywords,source_ids,source_path,updated_at)
    VALUES (?,?,'active',?,?,?,?,?,?)`);
  insert.run(
    'l3-routing-rules.md',
    'feature',
    'Routing rules',
    'See thread_foreign',
    '["routing"]',
    '["thread_mine"]',
    'features/F123.md',
    updatedAt,
  );
  insert.run(
    'guide',
    'feature',
    'Routing guide',
    'Another routing document',
    null,
    null,
    'guides/routing.md',
    updatedAt,
  );
  insert.run(
    'nested',
    'feature',
    'Archived routing evidence',
    'routing hidden',
    null,
    null,
    'archive/hidden.md',
    updatedAt,
  );
  insert.run(
    'doc:docs/team/cat-dossier',
    'research',
    'Cat dossier',
    'Dossier',
    null,
    null,
    'team/cat-dossier.md',
    updatedAt,
  );
  insert.run(
    'thread-thread_mine',
    'thread',
    'Owned thread',
    'Owned source',
    null,
    null,
    'threads/thread_mine',
    updatedAt,
  );
  insert.run(
    'thread-thread_foreign',
    'thread',
    'Foreign thread',
    'Protected source',
    null,
    null,
    'threads/thread_foreign',
    updatedAt,
  );
  db.exec("INSERT INTO evidence_fts(evidence_fts) VALUES('rebuild')");
  const catalog = createOwnedLibraryCatalog(
    {
      db,
      data: {
        dataDir: root,
        projectIndex: { docsRoot, ownerUserId: owner },
        eventDbPath: ':memory:',
      },
    },
    { projectDisplayName: 'Project' },
  );
  assert.ok(catalog);
  const search = createOwnedEvidenceSearch({
    db,
    catalog,
    projectRoot: root,
    threads: {
      async list({ threadIds } = {}) {
        return (
          threadIds?.flatMap((id) =>
            id === 'thread_mine'
              ? [
                  {
                    id,
                    createdBy: owner,
                    deepLinkUrl: '/threads/thread_mine',
                    title: 'Owned thread',
                    createdAt: 0,
                    lastActiveAt: 0,
                    preferredCats: [],
                    featureRefs: [],
                  },
                ]
              : [],
          ) ?? []
        );
      },
    },
  });
  const call = async (options: EvidenceSearchDispatch['input']['options'] = {}) =>
    evidenceSearchResultSchema.parse(
      await search(
        {
          operation: 'search.evidence',
          input: {
            query: 'l3-routing-rules.md',
            options: { limit: 1, ...options },
          },
        },
        actor,
      ),
    );
  const top = await call();
  assert.deepEqual(
    top.results.map(({ anchor }) => anchor),
    ['l3-routing-rules.md'],
  );
  assert.deepEqual(
    top.expansionHints?.map(({ anchor, provenance }) => [anchor, provenance.source]),
    [
      ['guide', 'frontmatter-alias'],
      ['thread-thread_mine', 'source-thread'],
      ['doc:docs/team/cat-dossier', 'convention-edge'],
      ['l4-iron-laws.md', 'convention-edge'],
    ],
  );
  assert.deepEqual(top.expansionHints?.[1]?.targetRef, {
    kind: 'thread',
    threadId: 'thread_mine',
  });
  assert.equal(top.expansionMeta?.sourceRevision, 'f332-discovery-v1');
  assert.equal(top.expansionMeta?.presented, 4);
  assert.equal(top.expansionMeta?.sourceThread.probed, 2);
  assert.ok(!JSON.stringify(top.expansionHints).includes('foreign'));
  assert.ok(!top.expansionHints?.some(({ anchor }) => anchor === 'nested'));
  const scoped = await call({
    scope: 'docs',
    dimension: 'collection',
    collections: ['project:cat-cafe'],
  });
  assert.deepEqual(
    scoped.expansionHints?.map(({ anchor }) => anchor),
    ['guide'],
  );
  assert.equal(scoped.expansionMeta?.conventionEdge.attempted, false);
  assert.equal((await call({ includeExpansion: false })).expansionMeta?.gateReason, 'opt_out');
  assert.equal(
    (await call({ threadId: 'thread_mine', includeExpansion: false })).expansionMeta?.gateReason,
    'exact_thread_filter',
  );
  const coverageRequest = {
    scope: 'all' as 'all' | 'docs' | 'threads',
    mode: 'lexical' as const,
    limit: 5,
    offset: 0,
  };
  const callCoverage = async (request = coverageRequest) =>
    evidenceCoverageResultSchema.parse(
      await search.coverage(
        {
          operation: 'search.evidence_coverage',
          input: { query: 'l3-routing-rules.md', options: request },
        },
        actor,
      ),
    );
  const coverage = await callCoverage();
  assert.deepEqual(
    coverage.matrix.map(({ anchor, matchType }) => [anchor, matchType]),
    [
      ['l3-routing-rules.md', 'direct'],
      ['guide', 'alias'],
      ['thread-thread_mine', 'source-thread'],
      ['doc:docs/team/cat-dossier', 'convention'],
      ['l4-iron-laws.md', 'convention'],
    ],
  );
  const firstPage = await callCoverage({ ...coverageRequest, limit: 2 });
  const secondPage = await callCoverage({
    ...coverageRequest,
    limit: 3,
    offset: 2,
  });
  assert.equal(firstPage.contract.response.drillDown?.params.coverage_offset, '2');
  assert.deepEqual([...firstPage.matrix, ...secondPage.matrix], coverage.matrix);
  const docsOnly = await callCoverage({ ...coverageRequest, scope: 'docs' });
  assert.deepEqual(
    docsOnly.matrix.map(({ anchor }) => anchor),
    ['l3-routing-rules.md', 'guide'],
  );
  assert.equal(docsOnly.bySource.conventionGraph.cap, 0);

  insert.run('f163-rule', 'feature', 'Guide rule', 'A guide convention', null, null, 'conventions/rule.md', updatedAt);
  insert.run('f163-hidden', 'feature', 'Guide hidden', 'A guide convention', null, null, 'archive/rule.md', updatedAt);
  db.exec("UPDATE evidence_docs SET activation='always_on', authority='constitutional' WHERE anchor LIKE 'f163-%'");
  db.exec("INSERT INTO evidence_fts(evidence_fts) VALUES('rebuild')");
  const savedRerank = process.env.F163_RETRIEVAL_RERANK;
  const savedAlwaysOn = process.env.F163_ALWAYS_ON_INJECTION;
  t.after(() => {
    if (savedRerank === undefined) delete process.env.F163_RETRIEVAL_RERANK;
    else process.env.F163_RETRIEVAL_RERANK = savedRerank;
    if (savedAlwaysOn === undefined) delete process.env.F163_ALWAYS_ON_INJECTION;
    else process.env.F163_ALWAYS_ON_INJECTION = savedAlwaysOn;
  });
  const governed = async () =>
    evidenceSearchResultSchema.parse(
      await search(
        {
          operation: 'search.evidence',
          input: {
            query: 'guide',
            options: {
              dimension: 'project',
              limit: 5,
              includeExpansion: false,
              salience: {
                activeFeatureIds: ['F999'],
                truthSourceRef: null,
                recentArtifactRefs: [],
              },
            },
          },
        },
        actor,
      ),
    );
  process.env.F163_RETRIEVAL_RERANK = 'shadow';
  process.env.F163_ALWAYS_ON_INJECTION = 'shadow';
  const shadow = await governed();
  assert.equal(shadow.results[0]?.anchor, 'guide');
  assert.equal(shadow.governance?.rerank?.after[0], 'f163-rule');
  assert.deepEqual(shadow.governance?.injectionSources, ['f163-rule']);
  process.env.F163_RETRIEVAL_RERANK = 'on';
  const applied = await governed();
  assert.equal(applied.results[0]?.anchor, 'f163-rule');
  assert.ok(applied.governance?.boostSource.includes('retrieval_rerank'));
  assert.deepEqual(applied.governance?.injectionSources, ['f163-rule']);
});
