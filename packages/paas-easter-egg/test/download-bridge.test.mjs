import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { runInNewContext } from 'node:vm';

const source = await readFile(new URL('../ui/bridge.js', import.meta.url), 'utf8');

for (const error of [undefined, 'plugin frame message download', 'Invalid download filename']) {
  test('download bridge handles ' + (error ?? 'supported Host'), async () => {
    const calls = [];
    let receive;
    const parent = { postMessage(message) {
      if (message.type === 'ready') return;
      calls.push(message);
      const { channel, nonce, requestId } = message;
      const response = error && message.type === 'download' ? { error } : { result: true };
      queueMicrotask(() => receive({ source: parent, data: { channel, nonce, requestId, ...response } }));
    } };
    const bridge = runInNewContext(source + '\n campaignBridge', {
      window: { name: 'nonce', addEventListener(_type, listener) { receive = listener; } },
      parent, setTimeout, clearTimeout,
    });
    const html = '<!doctype html><p>凭证</p>';
    const attempt = bridge.downloadHtml('PW-2026-ABCD.html', html);
    if (error === 'Invalid download filename') await assert.rejects(attempt, /Invalid download filename/);
    else assert.equal(await attempt, !error);
    assert.deepEqual(JSON.parse(JSON.stringify(calls[0].value)), {
      filename: 'PW-2026-ABCD.html', text: html, mediaType: 'text/html; charset=utf-8',
    });
    assert.deepEqual(calls.map(call => call.type),
      error === 'plugin frame message download' ? ['download', 'clipboard.text'] : ['download']);
    if (calls.length === 2) assert.equal(calls[1].value, html);
  });
}
