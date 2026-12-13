import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { parse } from 'yaml';
import { createQuickPhrases } from '../src/phrases.ts';

test('the add dialog offers a translated submit action for a required phrase', async () => {
  const read = async (path) => parse(await readFile(new URL('../console/' + path, import.meta.url), 'utf8'));
  const dialog = (await read('pdl.yaml')).views['dlg.quickPhrases.add'];
  assert.equal(dialog.ok, 't:quickPhrases.save');
  assert.equal(dialog.okAct, 'plugin');
  assert.equal(dialog.okArgs.request, 'add');
  assert.equal(dialog.fields.find((field) => field.arg === 'text').req, true);
  for (const lang of ['zh', 'en']) assert.ok((await read('i18n/' + lang + '.yaml')).save);
});

function fixture(phrases = []) {
  const entries = new Map();
  let revision = 0;
  if (phrases.length) entries.set(`quick-phrases:${Buffer.from('owner-a').toString('base64url')}`, { revision: ++revision, value: phrases });
  const storage = {
    async get(key) {
      return structuredClone(entries.get(key));
    },
    async compareAndSet(key, expected, value) {
      if ((entries.get(key)?.revision ?? null) !== expected) return { applied: false };
      entries.set(key, { revision: ++revision, value: structuredClone(value) });
      return { applied: true };
    },
  };
  const invoke = (method, { userId = 'owner-a', body, query, active = true } = {}) =>
    createQuickPhrases(storage)({ request: { method, body, query } }, active ? {
      kind: 'owner-http-request',
      userId,
      operation: method === 'GET' ? 'read' : 'write',
      async assertCurrent() {},
    } : undefined);
  const list = async (query, userId) => {
    const result = await invoke('GET', { query, userId });
    assert.equal(result.status, 200);
    return JSON.parse(result.body);
  };
  return { invoke, list, storage };
}

test('adding a phrase clears the previous search and returns to the first page', async () => {
  const { invoke, list } = fixture();
  await invoke('POST', { body: { text: 'previous' } });
  for (const text of ['new phrase', 'new phrase']) {
    const result = await invoke('POST', { body: { text } });
    const { act, args } = JSON.parse(result.body);
    assert.equal(act, 'plugSet');
    const query = { q: 'previous', page: 2, [args.k]: args.v, ...args.also };
    assert.equal(query.page, 1);
    assert.equal(query.q, '');
    assert.equal((await list(query)).items[0].text, text);
  }
});

test('saved text survives handler recreation, searches case-insensitively and pages newest-first', async () => {
  const { invoke, list } = fixture();
  for (let index = 1; index <= 6; index++) {
    const saved = await invoke('POST', { body: { text: `Review 任务 ${index}` } });
    assert.equal(saved.status, 200);
  }
  assert.deepEqual((await list({})).items.map(({ text }) => text), [6, 5, 4, 3, 2].map((i) => `Review 任务 ${i}`));
  const last = await list({ page: '2' });
  assert.deepEqual(last.items.map(({ text }) => text), ['Review 任务 1']);
  assert.equal(last.totalPages, 2);
  assert.equal((await list({ q: 'review 任务 3' })).items[0].text, 'Review 任务 3');

  await invoke('POST', { body: { text: 'Review 任务 6' } });
  assert.equal((await list({})).totalPages, 2);
  assert.equal((await list({ page: '2' })).items.length, 1);

  assert.equal((await invoke('DELETE', { body: { id: last.items[0].id } })).status, 200);
  const clamped = await list({ page: '2' });
  assert.equal(clamped.page, 1);
  assert.equal(clamped.totalPages, 1);
  assert.equal(clamped.items.length, 5);
});

test('only the authenticated owner can see and delete a saved phrase', async () => {
  const { invoke, list } = fixture();
  await invoke('POST', { body: { text: '  第一行\n第二行  ' } });
  const [saved] = (await list({})).items;
  assert.equal(saved.text, '  第一行\n第二行  ');
  assert.deepEqual((await list({}, 'owner-b')).items, []);
  assert.equal((await invoke('DELETE', { userId: 'owner-b', body: { id: saved.id } })).status, 200);
  assert.deepEqual((await list({})).items, [saved]);
  assert.equal((await invoke('GET', { active: false })).status, 403);
  assert.equal((await invoke('POST', { body: { text: ' \n ' } })).status, 400);
});

test('successful selections persist and rank by count before searching and paging', async () => {
  const { invoke, list, storage } = fixture();
  for (let index = 1; index <= 6; index++) {
    await invoke('POST', { body: { text: `Review ${index}` } });
  }
  const [oldest] = (await list({ page: '2' })).items;
  const [newest, second] = (await list({})).items;
  assert.equal((await invoke('POST', { body: { id: oldest.id } })).status, 200);
  assert.equal((await invoke('POST', { body: { id: second.id } })).status, 200);
  assert.equal((await invoke('POST', { body: { id: oldest.id } })).status, 200);
  assert.deepEqual((await list({})).items.map(({ text }) => text), ['Review 1', 'Review 5', 'Review 6', 'Review 4', 'Review 3']);
  assert.deepEqual((await list({ page: '2' })).items.map(({ text }) => text), ['Review 2']);
  assert.deepEqual((await list({ q: 'REVIEW' })).items.map(({ id }) => id).slice(0, 3), [oldest.id, second.id, newest.id]);
  assert.equal((await list({})).items[0].useCount, 2);
  assert.equal((await list({})).items[0].useCount, 2);
  await invoke('POST', { body: { text: oldest.text } });
  assert.equal((await list({})).items[0].useCount, 2);
  await invoke('POST', { body: { id: newest.id } });
  assert.deepEqual((await list({})).items.map(({ id }) => id).slice(0, 3), [oldest.id, newest.id, second.id]);

  const recreated = createQuickPhrases(storage);
  const result = await recreated({ request: { method: 'GET', query: {} } }, {
    kind: 'owner-http-request', userId: 'owner-a', operation: 'read', async assertCurrent() {},
  });
  assert.equal(JSON.parse(result.body).items[0].useCount, 2);
  assert.equal((await invoke('DELETE', { body: { id: oldest.id } })).status, 200);
  assert.equal((await list({})).items[0].id, newest.id);
});

test('legacy phrases start at zero and selection cannot write another owner or unknown phrase', async () => {
  const id = '00000000-0000-4000-8000-000000000001';
  const { invoke, list } = fixture([{ id, text: 'Existing phrase' }]);
  assert.equal((await list({})).items[0].text, 'Existing phrase');
  assert.equal((await invoke('POST', { body: { id }, userId: 'owner-b' })).status, 404);
  assert.equal((await invoke('POST', { body: { id }, active: false })).status, 403);
  assert.equal((await invoke('POST', { body: { id: 'invalid' } })).status, 400);
  assert.equal((await invoke('POST', { body: { id: '00000000-0000-4000-8000-000000000002' } })).status, 404);
  assert.equal((await invoke('POST', { body: { id } })).status, 200);
  assert.equal((await list({})).items[0].useCount, 1);
  assert.deepEqual((await list({}, 'owner-b')).items, []);
});

test('a selection re-reads a competing revision and increments only once', async () => {
  const id = '00000000-0000-4000-8000-000000000001';
  const { storage, list } = fixture([{ id, text: 'Existing phrase', useCount: 3 }]);
  let writes = 0;
  const handle = createQuickPhrases({
    ...storage,
    async compareAndSet(key, revision, value) {
      writes++;
      if (writes === 1) {
        const competitor = value.map((phrase) =>
          phrase.id === id ? { ...phrase, useCount: 10 } : phrase);
        assert.equal((await storage.compareAndSet(key, revision, competitor)).applied, true);
        return { applied: false };
      }
      return storage.compareAndSet(key, revision, value);
    },
  });
  const result = await handle({ request: { method: 'POST', body: { id } } }, {
    kind: 'owner-http-request', userId: 'owner-a', operation: 'write', async assertCurrent() {},
  });
  assert.equal(result.status, 200);
  assert.equal(writes, 2);
  assert.equal((await list({})).items[0].useCount, 11);
});

test('a selection still inserts its text after three unapplied CAS attempts (the count is a receipt), without losing data', async () => {
  const id = '00000000-0000-4000-8000-000000000001';
  const { storage, list } = fixture([{ id, text: 'Existing phrase', useCount: 3 }]);
  let writes = 0;
  const handle = createQuickPhrases({
    ...storage,
    async compareAndSet() {
      writes++;
      return { applied: false };
    },
  });
  const result = await handle({ request: { method: 'POST', body: { id } } }, {
    kind: 'owner-http-request', userId: 'owner-a', operation: 'write', async assertCurrent() {},
  });
  assert.equal(result.status, 200);
  assert.deepEqual(JSON.parse(result.body), { ok: true, act: 'insert', args: { into: 'chat-input', text: 'Existing phrase' } });
  assert.equal(writes, 3);
  assert.equal((await list({})).items[0].useCount, 3);
});

test('a selection still inserts its text when recording its use fails in storage, but not when the request is cancelled', async () => {
  const id = '00000000-0000-4000-8000-000000000001';
  const { storage, list } = fixture([{ id, text: 'Existing phrase', useCount: 3 }]);
  const owner = (assertCurrent = async () => {}) => ({ kind: 'owner-http-request', userId: 'owner-a', operation: 'write', assertCurrent });
  const pick = (store, context = owner()) => createQuickPhrases(store)({ request: { method: 'POST', body: { id } } }, context);
  const insert = { ok: true, act: 'insert', args: { into: 'chat-input', text: 'Existing phrase' } };
  let writes = 0;
  const failedWrite = await pick({ ...storage, async compareAndSet() { writes++; throw new Error('storage unavailable'); } });
  assert.equal(failedWrite.status, 200);
  assert.deepEqual(JSON.parse(failedWrite.body), insert);
  assert.equal(writes, 1, 'a failed write may have landed, so it is not retried');
  let reads = 0;
  const failedReread = await pick({
    async get(key) { if (++reads > 2) throw new Error('storage unavailable'); return storage.get(key); },
    async compareAndSet() { return { applied: false }; },
  });
  assert.deepEqual(JSON.parse(failedReread.body), insert);
  let checks = 0;
  await assert.rejects(pick(storage, owner(async () => { if (++checks > 1) throw new Error('request cancelled'); })), /request cancelled/);
  assert.equal((await list({})).items[0].useCount, 3);
});

test('ordinary save keeps its single CAS attempt and reports 409 on conflict', async () => {
  const { storage, list } = fixture();
  let writes = 0;
  const handle = createQuickPhrases({
    ...storage,
    async compareAndSet() {
      writes++;
      return { applied: false };
    },
  });
  const result = await handle({ request: { method: 'POST', body: { text: 'New phrase' } } }, {
    kind: 'owner-http-request', userId: 'owner-a', operation: 'write', async assertCurrent() {},
  });
  assert.equal(result.status, 409);
  assert.equal(writes, 1);
  assert.deepEqual((await list({})).items, []);
});

test('a selection records use before returning one public insert action with the stored text', async () => {
  const { invoke, list, storage } = fixture();
  await invoke('POST', { body: { text: 'Receipt phrase' } });
  const [item] = (await list({})).items;
  assert.equal('onInserted' in item, false);
  const result = await invoke('POST', { body: { id: item.id } });
  assert.equal(result.status, 200);
  assert.deepEqual(JSON.parse(result.body), {
    ok: true, act: 'insert', args: { into: 'chat-input', text: 'Receipt phrase' },
  });
  assert.equal((await list({})).items[0].useCount, 1);
  const stored = await storage.get(`quick-phrases:${Buffer.from('owner-a').toString('base64url')}`);
  assert.equal('act' in stored.value[0], false);
  const failed = await invoke('POST', { body: { id: item.id }, userId: 'other-owner' });
  assert.equal(failed.status, 404);
  assert.equal('act' in JSON.parse(failed.body), false);
});

test('invalid persisted counts are rejected at the storage boundary', async () => {
  for (const useCount of [-1, 1.5, 'two']) {
    const { invoke } = fixture([{ id: '00000000-0000-4000-8000-000000000001', text: 'Existing phrase', useCount }]);
    assert.equal((await invoke('GET')).status, 500);
  }
});

test('saving and recording usage are mutually exclusive POST operations', async () => {
  const id = '00000000-0000-4000-8000-000000000001';
  const existing = { id, text: 'Existing phrase', useCount: 2 };
  const { invoke, list } = fixture([existing]);
  assert.equal((await invoke('POST', { body: { id, text: 'A new phrase' } })).status, 400);
  assert.equal((await invoke('POST', { body: { id: null, text: 'A new phrase' } })).status, 400);
  assert.deepEqual((await list({})).items, [existing]);
});

test('the edit dialog opens on the selected phrase and submits both its id and its required text', async () => {
  const read = async (path) => parse(await readFile(new URL('../console/' + path, import.meta.url), 'utf8'));
  const { views, requests } = await read('pdl.yaml');
  const row = views['quickPhrases.pop'].blocks[0].blocks.find((block) => block.type === 'list').row;
  const edit = row.cols.find(({ control }) => control.act === 'dialog').control;
  assert.deepEqual(edit.args, { kind: 'quickPhrases.edit', id: '@id', text: '@text' });
  const dialog = views['dlg.quickPhrases.edit'];
  assert.equal(dialog.fields[0].value, '$.text');
  assert.equal(dialog.fields[0].req, true);
  assert.equal(dialog.fields[0].arg, 'text');
  assert.equal(dialog.ok, 't:quickPhrases.save');
  assert.equal(dialog.okAct, 'plugin');
  assert.deepEqual(dialog.okArgs, { request: 'edit', id: '$.id' });
  assert.deepEqual(requests.edit, { path: 'phrases', method: 'PATCH', body: { id: '@id', text: '@text' } });
  for (const lang of ['zh', 'en']) assert.ok((await read('i18n/' + lang + '.yaml')).edit);
});

test('only an owner can edit a phrase, keeping its id, usage and neighbours', async () => {
  const id = '00000000-0000-4000-8000-000000000001';
  const original = { id, text: 'First', useCount: 3 };
  const other = { id: '00000000-0000-4000-8000-000000000002', text: 'Second', useCount: 1 };
  const { invoke, list, storage } = fixture([original, other]);
  const text = '新用语\n"C:\\Users\\example" <保留> & @text';
  const body = { id, text };
  assert.equal((await invoke('PATCH', { body, userId: 'other' })).status, 404);
  assert.equal((await invoke('PATCH', { body: { text } })).status, 400);
  for (const value of [null, '  ', 123, 'x'.repeat(100001)]) {
    assert.equal((await invoke('PATCH', { body: { id, text: value } })).status, 400);
  }
  assert.equal((await invoke('PATCH', { body: { id, text: other.text } })).status, 409);
  assert.deepEqual((await list()).items, [original, other]);
  assert.equal((await invoke('PATCH', { body })).status, 200);
  assert.deepEqual((await list()).items, [{ ...original, text }, other]);
  storage.compareAndSet = async () => ({ applied: false });
  assert.equal((await invoke('PATCH', { body: { id, text: 'Conflict' } })).status, 409);
  assert.deepEqual((await list()).items, [{ ...original, text }, other]);
});
