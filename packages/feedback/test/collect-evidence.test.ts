import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { collectEvidence } from '../src/collect-evidence.js';
import { sanitize } from '../src/sanitize.js';

async function logRoot(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'feedback-evidence-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

const jsonLines = (records: unknown[]) => records.map(row => JSON.stringify(row)).join('\n');
const tripwire = 'event-loop-tripwire.2026-11-23.ndjson';

test('joins Fastify requests by process and reqId, keeps low-level HTTP errors and strips URL and stack secrets', async t => {
  const root = await logRoot(t);
  const time = Date.now();
  const reqId = 'req-1x';
  await writeFile(join(root, 'api.log'), jsonLines([
    { time, pid: 1, reqId, level: 30, req: { method: 'GET', url: 'https://name:secret-canary@private-canary/api/plugins/official.chart/scan?owner=query-canary#fragment-canary', headers: { cookie: 'cookie-canary' } } },
    { time, pid: 2, reqId, level: 30, req: { method: 'POST', url: '/api/success-canary' } },
    { time, pid: 2, reqId, level: 30, res: { statusCode: 200 } },
    { time, pid: 1, reqId, level: 40, pluginId: 'official.chart', reason: 'starting', component: 'plugin-manager',
      err: { type: 'Error', code: 'ERR_OFFLINE', message: 'service not ready token=key-canary',
        stack: 'Error: stack-canary\n    at activate (C:\\Users\\home-canary\\repo\\packages\\api\\src\\index.ts:19:4)\n    at boot (/home/private-canary/worker.js:23:5)\n    at more (extra-canary.js:12:3)' } },
    { time: new Date(time).toISOString(), pid: 1, reqId, level: 30, res: { statusCode: 503 }, responseTime: 51.75, msg: 'request completed' },
    { time, level: 20, method: 'PUT', path: '/api/threads/thread-canary/messages?data=query-canary', statusCode: 400, dur: 40, msg: 'invalid input' },
    { time, level: 30, statusCode: 399, msg: 'redirect-canary' },
  ]));
  const evidence = await collectEvidence(root, time);
  assert.match(evidence, /文件=api\.log/);
  assert.match(evidence, /HTTP>=400=2/);
  assert.match(evidence, /level30=5/);
  const events = evidence.split('\n').slice(1).map(line => JSON.parse(line));
  const failed = events.find(row => row.statusCode === 503);
  assert.equal(failed?.reqId, reqId);
  assert.equal(failed?.method, 'GET');
  assert.equal(failed?.url, '/api/plugins/official.chart/scan');
  assert.equal(failed?.dur, 51.75);
  const warning = events.find(row => row.pluginId === 'official.chart');
  assert.equal(warning.component, 'plugin-manager');
  assert.equal(warning.reason, 'starting');
  assert.equal(warning.code, 'ERR_OFFLINE');
  assert.match(warning.err.message, /service not ready/);
  assert.match(String(warning.err.stack), /activate.*index\.ts:19:4.*boot.*worker\.js:23:5/);
  assert.match(events.find(row => row.statusCode === 400).path, /\/api\/threads\/\[ID\]\/messages/);
  assert.doesNotMatch(evidence, /canary/);
  assert.equal(sanitize(evidence), evidence);
});

test('independent tripwire and API mirror describe one observation, with no raw profile, ID or filesystem paths', async t => {
  const root = await logRoot(t);
  const time = Date.now();
  const report = { kind: 'event_loop_stall', pid: 18, bootId: 'private-canary', episode: '18:25500', observedAt: time - 350,
    phase: 'complete', thresholdMs: 250, durationMs: 716.2, attribution: 'sampled', sampleCount: 11,
    topFrames: [
      { file: 'routes/catalog.ts', function: 'loadCatalog', line: 42, selfSamples: 9, nativeSamples: 1, url: 'private-canary' },
      { file: '/home/private-canary/x.ts', function: 'unexpected', line: 9 },
    ] };
  await writeFile(join(root, tripwire), jsonLines([
    { ...report, time: new Date(report.observedAt).toISOString(), level: 40 },
    { observedAt: time, kind: 'event_loop_observer_gap', reason: 'sampler_not_ready', durationMs: 360 },
    { time, kind: 'event_loop_observer_suppressed', level: 40, droppedRecords: 7 },
  ]));
  await writeFile(join(root, 'api.2026-11-23.1.log'), jsonLines([
    { ...report, time, level: 30, independentRecord: true, msg: 'tripwire' },
    { time, level: 50, msg: 'API_ERROR' },
  ]));
  await writeFile(join(root, 'credentials.ndjson'), jsonLines([{ time, level: 50, msg: 'private-canary' }]));
  const evidence = await collectEvidence(root, time);
  assert.equal(evidence.match(/event_loop_stall/g)?.length, 1);
  assert.match(evidence, /tripwire=3/);
  assert.match(evidence, /routes\/catalog\.ts.*loadCatalog.*42/);
  assert.match(evidence, /"dur":716\.2/);
  assert.match(evidence, /sampler_not_ready/);
  assert.match(evidence, /"droppedRecords":7/);
  assert.match(evidence, /API_ERROR/);
  assert.doesNotMatch(evidence, /canary|18:25500/);
  const selected = await collectEvidence(root, time, root);
  assert.equal(selected.match(/event_loop_stall/g)?.length, 1);
  assert.match(selected, /sampler_not_ready/);
  assert.match(selected, /"source":"project".*API_ERROR/);
  assert.doesNotMatch(selected, /canary|18:25500|"source":"api"/);
});

test('merges a burst but preserves distinct incidents and statuses, bad-line gaps, 30-minute and shorter windows', async t => {
  const root = await logRoot(t);
  const now = Date.now();
  const burst = Array.from({ length: 75 }, (_, index) => ({
    time: now - 5000 + index, reqId: 'req-' + index, level: 30, method: 'GET', url: '/api/messages?page=' + index,
    statusCode: 502, dur: index, msg: 'temporarily down',
  }));
  await writeFile(join(root, 'api.log'), jsonLines([
    { time: now - 1_800_001, level: 50, msg: 'OUTSIDE' },
    { time: now - 1_200_000, level: 40, msg: 'EARLIER' },
    { ...burst[0], time: now - 480_000 },
    ...burst,
    { ...burst[0], time: now, statusCode: 403 },
    { time: now + 1, level: 40, msg: 'FUTURE' },
  ]) + '\n{"msg":"INCOMPLETE"');
  const evidence = await collectEvidence(root, now);
  assert.match(evidence, /覆盖摘要/);
  assert.match(evidence, /EARLIER/);
  assert.doesNotMatch(evidence, /OUTSIDE|FUTURE|INCOMPLETE/);
  assert.match(evidence, /无法解析=1/);
  assert.equal(evidence.match(/"statusCode":502/g)?.length, 2);
  assert.match(evidence, /"count":75/);
  assert.match(evidence, /"statusCode":403/);
  assert.doesNotMatch(await collectEvidence(root, now, undefined, undefined, { windowMs: 900_000 }), /EARLIER/);
});

test('limits UTF-8 output at whole record boundaries and reserves space for rare failures amid warnings', async t => {
  const root = await logRoot(t);
  const time = Date.now();
  const noisy = Array.from({ length: 200 }, (_, i) => ({ time, level: 40, msg: i + '警告'.repeat(50) }));
  await writeFile(join(root, 'api.log'), jsonLines([
    { time, level: 50, msg: 'UNIQUE_FAILURE', err: { stack: 'not-a-frame' } },
    ...noisy,
  ]));
  for (const maxBytes of [2048, 24 * 1024]) {
    const evidence = await collectEvidence(root, time, undefined, undefined, maxBytes === 2048 ? { maxBytes } : {});
    assert.ok(Buffer.byteLength(evidence) <= maxBytes);
    assert.match(evidence, /截断/);
    assert.match(evidence, /UNIQUE_FAILURE/);
    assert.doesNotMatch(evidence, /not-a-frame|�/);
    for (const line of evidence.split('\n').slice(1)) assert.doesNotThrow(() => JSON.parse(line));
  }
});

test('collects a selected project tripwire together with its HTTP failure while keeping the desktop allowlist', async t => {
  const root = await logRoot(t);
  const time = Date.now();
  await writeFile(join(root, tripwire), jsonLines([
    {observedAt:time,kind:'event_loop_stall',phase:'complete',durationMs:775,thresholdMs:250},
  ]));
  await writeFile(join(root,'web.log'),jsonLines([{time,level:30,statusCode:502,reqId:'req-4',msg:'failed'}]));
  const evidence = await collectEvidence(root,time,root);
  assert.match(evidence,/tripwire=1/);
  assert.match(evidence,/event_loop_stall/);
  assert.match(evidence,/HTTP>=400=1/);
  assert.doesNotMatch(await collectEvidence(root,time,root,['main.log','desktop.log']),/event_loop_stall/);
});

test('reports an empty window explicitly and keeps the desktop allowlist independent', async t => {
  const root = await logRoot(t);
  const time = Date.now();
  await writeFile(join(root, tripwire), jsonLines([{ time, level: 40, kind: 'event_loop_stall', reason: 'unexpected' }]));
  await writeFile(join(root, 'api.log'), jsonLines([{ time, level: 50, msg: 'API_ONLY' }]));
  const evidence = await collectEvidence(root, time, root, ['main.log', 'desktop.log']);
  assert.match(evidence, /覆盖摘要/);
  assert.match(evidence, /时间窗内没有匹配日志/);
  assert.doesNotMatch(evidence, /unexpected|API_ONLY/);
});

test('only exposes safe scalar evidence, suppresses raw payloads and aliases private correlation IDs', async t => {
  const root = await logRoot(t);
  const time = Date.now();
  await writeFile(join(root, 'api.log'), jsonLines([
    { time, level: '30', reqId: 'private-request-canary', req: { method: 'GET', url: '/api/projects/index-state?projectPath=project-canary' } },
    { time, level: '40', reqId: 'private-request-canary', msg: 'request failed body={"value":"body-canary"}',
      reason: 'check /Users/private-canary/secret', pluginId: { secret: 'plugin-canary' }, err: { message: 'sk-tenant-canary' } },
    { time, level: '30', reqId: 'private-request-canary', res: { statusCode: '403' } },
    { time, msg: 'unstructured-canary', arbitrary: 'other-canary' },
    { time, level: 50, msg: 'HTTP failed https://user:password@host-canary/api/health?private=key-canary\nBearer token-canary',
      err: { message: 'email-canary@example.com', stack: 'stack-canary' } },
    { time, level: 30, kind: 'event_loop_stall', phase: 'onset', reason: 'sample_pending', independentRecord: false },
  ]));
  const evidence = await collectEvidence(root, time);
  assert.doesNotMatch(evidence, /canary/);
  assert.equal(evidence.match(/"reqId":"r#1"/g)?.length, 2);
  assert.match(evidence, /\/api\/projects\/index-state/);
  assert.match(evidence, /"statusCode":403/);
  assert.match(evidence, /sample_pending/);
});

test('keeps a conflicting top-level message, log msg and nested err.message as distinct fields', async t => {
  const root = await logRoot(t);
  const time = Date.now();
  await writeFile(join(root, 'api.log'), jsonLines([
    { time, pid: 7, reqId: 'req-9', level: 30, req: { method: 'POST', url: '/api/threads/thread-canary/messages' } },
    { time, pid: 7, reqId: 'req-9', level: 50, msg: 'request failed', message: 'pool exhausted',
      err: { type: 'Error', code: 'E_POOL', message: 'upstream refused' } },
    { time, pid: 7, reqId: 'req-9', level: 50, msg: 'same text', message: 'same text' },
  ]));
  const events = (await collectEvidence(root, time)).split('\n').slice(1).map(line => JSON.parse(line));
  const conflicting = events.find(event => event.message === 'request failed');
  assert.equal(conflicting?.topLevelMessage, 'pool exhausted');
  assert.equal(conflicting?.err?.message, 'upstream refused');
  assert.equal(conflicting?.method, 'POST');
  assert.equal(events.filter(event => event.topLevelMessage !== undefined).length, 1);
  assert.doesNotMatch(await collectEvidence(root, time), /canary/);
});
