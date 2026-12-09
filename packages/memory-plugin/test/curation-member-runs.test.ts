import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import Database from 'better-sqlite3';
import { generateLunaOverview } from '../src/curation/luna.js';
import { curationMemberRuns } from '../src/curation/member-runs.js';

test('Curation uses neutral member execution with local opening context and exact provider resume identity', async () => {
  const target = { threadId: 'source-thread', catId: 'curator' };
  const identity = 'curator:model:account:f321-luna-overview-v3:workspace';
  let currentContext: string | null = 'local profile capsule';
  const observed: unknown[] = [];
  const adapter = curationMemberRuns(
    {
      async describe(input) {
        assert.deepEqual(input, { catId: target.catId });
        return { available: true, modelLabel: 'Display model' };
      },
      async resolve(input) {
        assert.deepEqual(input, target);
        return { identity, modelId: 'native-model' };
      },
      async run(input) {
        observed.push(input);
        return {
          text: 'Source-backed summary',
          modelId: 'served-model',
          success: true,
          sessionId: 'next',
        };
      },
    },
    async (catId) => {
      assert.equal(catId, target.catId);
      return { capsule: currentContext, pointers: currentContext ? 'Read the owned Profile URI' : undefined };
    },
  );
  assert.deepEqual(await adapter.describeMember({ catId: target.catId }), {
    curationAvailable: true,
    modelLabel: 'Display model',
  });
  const scope = { threadId: target.threadId, curatorCatId: target.catId };
  assert.deepEqual(await adapter.resolveProvider(scope), {
    identity,
    modelId: 'native-model',
  });
  const request = {
    providerIdentity: identity,
    prompt: 'source text',
    instructions: 'read only',
  };
  const result = await adapter.invokeNative({
    ...scope,
    ...request,
    sessionId: 'prior',
  });
  assert.equal(result.sessionId, 'next');
  assert.equal(result.modelId, 'served-model');
  currentContext = null;
  await adapter.invokeNative({ ...scope, ...request });
  assert.deepEqual(observed, [
    {
      ...target,
      ...request,
      sessionId: 'prior',
      instructions: 'read only\n\nRead the owned Profile URI',
      openingContext: 'local profile capsule',
    },
    { ...target, ...request, openingContext: null },
  ]);
});

test('the admitted Codex identity resumes a historical overview only while its sources remain readable', async (t) => {
  const db = new Database(':memory:');
  t.after(() => db.close());
  const owner = 'synthetic-owner';
  const threadId = 'synthetic-thread';
  const catId = 'codex';
  const modelId = 'fixture-model';
  const account = 'fixture-account';
  const projectRoot = 'C:\\fixture project';
  const providerIdentity = 'codex-read-only:' + JSON.stringify([catId, modelId, account, projectRoot]);
  const oldIdentity = [catId, modelId, account, 'f321-luna-overview-v3', projectRoot].join(':');
  const previousSummary = 'Prior decision （来源：' + threadId + '#old-message）';
  const summaryRevision = createHash('sha256').update(previousSummary).digest('hex');
  const observedSessions: (string | undefined)[] = [];
  let oldMessageReadable = true;
  const member = curationMemberRuns(
    {
      async describe() {
        return { available: true, modelLabel: 'Fixture' };
      },
      async resolve(input) {
        assert.deepEqual(input, { threadId, catId });
        return { identity: providerIdentity, modelId };
      },
      async run(input) {
        assert.equal(input.providerIdentity, providerIdentity);
        assert.equal(input.openingContext, 'Plugin-owned profile');
        observedSessions.push(input.sessionId);
        return {
          text: '# Updated decision\nCurrent fact [sources: new-message]',
          modelId,
          success: true,
          sessionId: 'next',
        };
      },
    },
    async () => ({ capsule: 'Plugin-owned profile' }),
  );
  const run = () =>
    generateLunaOverview({
      db,
      owner,
      curatorCatId: catId,
      source: {
        ...member,
        async hasReadableSource(input) {
          assert.equal(input.threadId, threadId);
          return input.messageId === 'new-message' || (oldMessageReadable && input.messageId === 'old-message');
        },
      },
      threadId,
      previousSummary,
      messages: [
        {
          id: 'new-message',
          heading: 'New message',
          parts: [{ heading: 'Body', text: 'Current fact' }],
        },
      ],
      takeSession: async () => ({
        sessionId: 'historical-native',
        providerIdentity: oldIdentity,
        summaryRevision,
      }),
      now: () => 1,
      reportUsage() {},
    });
  const migrated = await run();
  assert.equal(migrated?.curationState.providerIdentity, JSON.stringify(['f321-luna-overview-v3', providerIdentity]));
  assert.equal(migrated?.curationState.sessionId, 'next');
  oldMessageReadable = false;
  assert.equal((await run())?.curationState.sessionId, 'next');
  assert.deepEqual(observedSessions, ['historical-native', undefined]);
});
