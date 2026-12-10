import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test, { type TestContext } from 'node:test';
import { isTurnInitResult, type TurnInitPayload } from '@clowder-ai/plugin-contract';
import type { PluginMessage, PluginThreadHost } from '@clowder-ai/plugin-sdk';
import Database from 'better-sqlite3';
import { createEntityNudgeHooks } from '../src/entity-nudge/entity-nudge-hooks.js';
import { EntityRegistryStore } from '../src/entity/EntityRegistry.js';
import { createPreparedCueTools } from '../src/operations/cue-tools.js';
import { createPersonEntityCueSource } from '../src/operations/people-entity-cue-source.js';
import { createPrivatePeopleRead } from '../src/operations/people-read.js';
import { createAsrPersonMemoryPresentation } from '../src/people/asr-person-memory-presentation.js';
import { createPrivatePeopleStore } from '../src/people/people-private-store.js';
import { PersonMemoryRecallService } from '../src/people/PersonMemoryRecallService.js';
import { createWorkspacePersonResolver } from '../src/people/WorkspacePersonResolver.js';

const owner = 'owner';
const catId = 'codex';
const threadId = 'current-thread';
const triggerId = 'current-message';
const provenance = { kind: 'message', threadId: 'history-thread', messageId: 'original' };
const approved = { kind: 'card_approval', authorizedAt: 50, candidateId: 'person_candidate_fixture', draftId: 'person_draft_fixture' };

async function fixture(t: TestContext, entities: readonly { name: string; private?: true; authored?: true }[]) {
  const db = new Database(':memory:');
  t.after(() => db.close());
  db.exec(readFileSync(new URL('./fixtures/compatible-evidence-v84.sql', import.meta.url), 'utf8'));
  let tail = Promise.resolve();
  const runWrite = <T>(operation: () => T | Promise<T>) => {
    const result = tail.then(operation);
    tail = result.then(() => undefined, () => undefined);
    return result;
  };
  const storage = { db, runWrite };
  const store = createPrivatePeopleStore(db, runWrite);
  const registry = new EntityRegistryStore(db);
  const access = store.forOwner(owner, async () => {});
  const entityIdFor = (name: string) => 'person:' + name.toLowerCase();
  const personIdFor = (name: string) => 'person_' + name.toLowerCase();
  for (const { name, private: owned, authored } of entities) {
    const entityRef = entityIdFor(name);
    registry.upsert([{
      entityId: entityRef, type: 'person', canonicalName: name, aliases: [name],
      status: 'active', visibilityScope: 'workspace', updatedAt: '2026-11-15T00:00:00Z',
      provenance: authored ? [{ source: 'authored', sourcePath: 'reading/' + name + '.md', note: 'Read permission and purpose' }] : [],
    }]);
    if (!owned) continue;
    const personId = personIdFor(name);
    const data = { ownerUserId: owner, personId, materializedBy: approved, sourceRefs: [provenance] };
    const relationshipId = 'relationship_' + name.toLowerCase();
    access.writeValue({ family: 'person', id: personId }, JSON.stringify({
      ...data, displayName: name, privateAliases: [name], status: 'active', createdAt: 50,
      workspaceEntityLink: { state: 'linked', entityRef, checkedAt: 50 },
    }));
    access.writeValue({ family: 'relationship', id: relationshipId }, JSON.stringify({
      ...data, relationshipId, status: 'current', createdAt: 50,
      transitions: [{ status: 'current', recordedAt: 50, materializedBy: approved, sourceRefs: [provenance] }],
    }));
    access.writeValue({ family: 'workspaceEntityPerson', id: entityRef }, personId);
    access.addMember({ family: 'personRelationships', id: personId }, relationshipId, 50);
  }

  const content = entities.map(({ name }) => name).join(' ');
  let scope = { ownerUserId: owner, threadId, catId, invocationId: 'turn-one', sessionEpoch: 1 };
  let onInspect = async () => {};
  let originalReadable = true;
  let triggerReadable = true;
  const source = {
    async caller() {
      return { userId: owner, threadId, invocationId: scope.invocationId, viewer: { type: 'cat' as const, catId },
        triggerMessageId: triggerId };
    },
    async assertCurrent() {},
  };
  const history: NonNullable<PluginThreadHost['history']> = async (threadId, request) => {
    await onInspect();
    assert.ok(request.kind === 'inspect');
    const id = request.messageId;
    const permitted = id === triggerId ? triggerReadable : id === provenance.messageId && originalReadable;
    const message: PluginMessage | null = permitted ? {
      id, threadId, userId: owner, catId: null, from: { kind: 'user', userId: owner },
      content: id === triggerId ? content : 'Original relationship source', timestamp: 100, mentions: [],
      sourceRevision: 'message:' + id + ':v1',
    } : null;
    return { kind: 'inspect', published: true, message };
  };
  const personCue = createPersonEntityCueSource((userId) => new PersonMemoryRecallService(
    createPrivatePeopleRead(store.forOwner(userId, source.assertCurrent)), createWorkspacePersonResolver(registry),
  ), history);
  const tools = await createPreparedCueTools(storage, source, { personCue });
  const hooks = createAsrPersonMemoryPresentation(source, undefined, createEntityNudgeHooks(storage, source, tools.entityCue));
  const caller = () => ({ ...scope, userId: owner, originTriggerMessageId: triggerId, assertCurrent: source.assertCurrent });
  const turn = (): TurnInitPayload => ({
    ...scope, triggerMessage: { id: triggerId, text: content, origin: 'human' }, recentMessageRefs: [],
    presentationBudget: { maxChars: 7000, maxFragments: 3 }, presentation: { phase: 'prepare_presentation', attemptRef: 'attempt' },
  });
  return {
    tools, hooks, caller, turn,
    async offer() {
      const initial = await hooks.init(turn(), caller());
      assert.ok(isTurnInitResult(initial));
      return initial.presentationPlan?.offers[0];
    },
    revalidate(ref: string) {
      return hooks.init({ ...turn(), presentation: undefined, turnSignals: {
        lifecycleValidation: { fragments: [{ id: ref, presentationKey: ref, opaqueRefs: [ref] }] },
      } }, caller());
    },
    drill(handle: string) {
      return tools.dispatch({ operation: 'cue.drill', input: { handle, requestId: 'drill-one' } }, undefined, caller());
    },
    delivered() {
      return db.prepare("SELECT entity_id FROM entity_nudge_events WHERE outcome = 'delivered' ORDER BY entity_id").pluck().all();
    },
    episode() {
      return db.prepare("SELECT consumption_outcome FROM memory_cue_events ORDER BY rowid").pluck().all();
    },
    setInspect(fn: typeof onInspect) { onInspect = fn; },
    hideOriginal() { originalReadable = false; },
    hideTrigger() { triggerReadable = false; },
    freshTurn() { scope = { ...scope, invocationId: scope.invocationId + '-next' }; },
    retire(name: string) {
      db.prepare("UPDATE entity_registry SET status='retired', updated_at='new-revision' WHERE entity_id=?").run(entityIdFor(name));
    },
  };
}

test('private and authored Entity reading consume one three-entity allowance and support same-turn drill', async (t) => {
  const f = await fixture(t, [
    { name: 'Alba', private: true, authored: true }, { name: 'Beryl', private: true },
    { name: 'Cleo', private: true, authored: true }, { name: 'Dahlia', private: true },
  ]);
  const offer = await f.offer();
  assert.ok(offer?.revalidate);
  const text = offer.envelope.segments.pointer ?? '';
  const pointers = [...text.matchAll(/<recall-opportunity-pointer/g)];
  assert.equal(pointers.length, 3);
  assert.ok(text.includes('.md'));
  assert.doesNotMatch(text, /Original relationship source|person_alba/);
  const handle = text.match(/"handle":"([^"]+)"/)?.[1];
  assert.ok(handle);
  assert.deepEqual(f.episode(), []);
  assert.equal((await f.drill(handle)).status, 409);
  const ref = offer.opaqueRef;
  const live = await f.revalidate(ref);
  assert.ok(isTurnInitResult(live) && live.fragments[0]?.id === ref);
  const { ownerUserId, threadId, catId, invocationId, sessionEpoch } = f.turn();
  const settle = { ownerUserId, threadId, catId, invocationId, sessionEpoch, phase: 'settle_presentation' as const, attemptRef: 'attempt',
    deliveredRefs: [ref], delivery: { generationId: 'sha256:' + 'a'.repeat(64), occurredAt: Date.now() } };
  assert.deepEqual(await f.hooks.init(settle, f.caller()), { settledRefs: [ref] });
  assert.equal((await f.drill(handle)).status, 'ok');
  assert.deepEqual(await f.hooks.init(settle, f.caller()), { settledRefs: [ref] });
  assert.equal(f.delivered().length, 3);
  assert.deepEqual(f.episode(), ['presented', 'presented', 'presented', 'drilled']);
  f.hideOriginal();
  assert.equal((await f.drill(handle)).status, 404);
});

test('retirement during provider revalidation retracts both read paths and accrues no cooldown', async (t) => {
  const f = await fixture(t, [{ name: 'Amber', private: true, authored: true }]);
  const offer = await f.offer();
  assert.ok(offer);
  assert.match(offer.envelope.segments.pointer ?? '', /Amber\.md/);
  f.setInspect(async () => {
    await new Promise<void>((resolve) => setImmediate(resolve));
    f.retire('Amber');
  });
  assert.deepEqual(await f.revalidate(offer.opaqueRef), { fragments: [] });
  await f.hooks.ended({ ...f.turn(), status: 'completed', userMessageRef: triggerId, deliveredReceipts: [] }, f.caller());
  assert.deepEqual(f.episode(), []);
});

test('strictly unavailable trigger suppresses the private cue without hiding authored reading', async (t) => {
  const f = await fixture(t, [{ name: 'Albion', private: true, authored: true }, { name: 'Becker', private: true }]);
  f.hideTrigger();
  const result = await f.hooks.init(f.turn(), f.caller());
  assert.ok(isTurnInitResult(result));
  assert.equal(result.presentationPlan, undefined);
  assert.match(result.fragments[0]?.text ?? '', /Albion\.md/);
  assert.doesNotMatch(result.fragments[0]?.text ?? '', /Becker|<recall-opportunity-pointer/);
});

test('unprojectable People leave the three readable Entity positions available', async (t) => {
  const f = await fixture(t, [
    { name: 'Amaia' }, { name: 'Barnet' }, { name: 'Cato' },
    { name: 'Dale', authored: true }, { name: 'Eden', authored: true },
    { name: 'Finn', authored: true }, { name: 'Grove', authored: true },
  ]);
  const initial = await f.hooks.init(f.turn(), f.caller());
  assert.ok(isTurnInitResult(initial));
  const text = initial.fragments[0]?.text ?? '';
  assert.doesNotMatch(text, /Amaia|Barnet|Cato/);
  assert.equal(new Set(text.match(/reading\/\w+\.md/g)).size, 3);
});
