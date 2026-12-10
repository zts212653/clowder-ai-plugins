import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import Database from 'better-sqlite3';
import { MemoryCueEpisodeStore } from '../src/cue/MemoryCueEpisodeStore.js';
import type { MatterMemoryService } from '../src/matters/MatterMemoryService.js';
import { createMatterCueProjection } from '../src/operations/matter-cue-display.js';

test('Matter Cue display joins actual private drilled receipts and never opens a private carrier source', async (t) => {
  const db = new Database(':memory:');
  db.exec(readFileSync(new URL('./fixtures/compatible-evidence-v84.sql', import.meta.url), 'utf8'));
  t.after(() => db.close());
  const scope = { ownerUserId: 'owner', threadId: 'shared', invocationId: 'exact' };
  const consumerCatId = 'codex';
  const matterId = 'some matter';
  const pageRevision = 3;
  const entries = [
    { entryId: 'a', entryRevision: 'a-revision' },
    { entryId: 'b', entryRevision: 'b-revision' },
  ];
  const ledger = new MemoryCueEpisodeStore(db);
  const [first] = ledger.appendMatterRead({
    scope,
    consumerCatId,
    details: { matterId, pageRevision, entries: [entries[0]!] },
  });
  assert.ok(first);
  ledger.appendMatterRead({ scope, consumerCatId, details: { matterId, pageRevision, entries: [entries[1]!] } });
  let reads = 0;
  let disposition: 'current' | 'changed' | 'not_available' = 'current';
  const matter: Pick<MatterMemoryService, 'readReceipt'> = {
    async readReceipt(owner, cat, receipt, publicReply) {
      reads++;
      assert.deepEqual(
        [owner, cat, receipt, publicReply],
        [scope.ownerUserId, consumerCatId, { matterId, pageRevision, entries }, true],
      );
      if (disposition !== 'current') return { status: disposition };
      return {
        status: 'current',
        page: {
          matter: {
            matterId,
            title: 'Public summary title',
            description: 'private unrevealed body candidate',
            revision: pageRevision,
            status: 'active',
            createdAt: 1,
            updatedAt: 2,
          },
          entries: [],
        },
      };
    },
  };
  const input = {
    scope,
    consumerCatId,
    cueId: first.cueId,
    revision: first.sourceRevision,
    anchor: first.sourceAnchor,
    publicReply: true,
  };
  const project = createMatterCueProjection(ledger, matter);
  assert.deepEqual(await project({ ...input, publicReply: false }), {
    status: 'not_available',
    invalidationReason: 'scope_revoked',
  });
  assert.deepEqual(await project({ ...input, cueId: 'another-cue' }), { status: 'not_available' });
  assert.deepEqual(await project({ ...input, scope: { ...scope, invocationId: 'different-turn' } }), {
    status: 'not_available',
  });
  assert.deepEqual(await project({ ...input, consumerCatId: 'another-cat' }), { status: 'not_available' });
  assert.equal(reads, 0);
  assert.deepEqual(await project(input), {
    status: 'metadata',
    view: {
      kind: 'matter',
      title: 'Public summary title',
      href: '/memory?matter=some%20matter',
    },
  });
  disposition = 'changed';
  assert.deepEqual(await project(input), { status: 'not_available', invalidationReason: 'source_corrected' });
  disposition = 'not_available';
  assert.deepEqual(await project(input), { status: 'not_available', invalidationReason: 'scope_revoked' });
});
