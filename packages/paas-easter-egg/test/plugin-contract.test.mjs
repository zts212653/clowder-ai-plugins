import { strict as assert } from 'node:assert';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { parse } from 'yaml';
import entrypoint from '../dist/index.js';
import { fixture } from './fixture.mjs';

const manifest = await readFile(new URL('../plugin.yaml', import.meta.url), 'utf8');
const pkg = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
const start = 'paasEasterEgg.start';
const sign = 'paasEasterEgg.sign';
const panel = 'paasEasterEgg.panel';
const credential = 'paasEasterEgg.credentialHtml';
const api = 'paasEasterEgg.api';

test('the command keeps a workbench beside chat without a composer shortcut', async () => {
  const pdl = parse(await readFile(new URL('../console/pdl.yaml', import.meta.url), 'utf8'));
  const workbench = 'paasEasterEgg.workbench';
  assert.deepEqual(pdl.inserts.map(({ anchor, node }) => [anchor, node.open]), [
    ['panel.tools', { node: workbench, anchor: 'panel', as: 'beside' }],
  ]);
  assert.deepEqual(pdl.views[workbench], { page: 'full', blocks: [{ type: 'view', id: panel }] });
  assert.equal(pdl.views[panel].type, 'frame');
  assert.equal(pdl.views[panel].tall, true);
  assert.equal(pdl.views[panel].popup, undefined);
  assert.equal(pdl.requests.panel.query.threadId, 'host:currentThread.id');
});

test('the packaged history action row can shrink to the workbench width', async () => {
  const panel = await readFile(new URL('../dist/panel.html', import.meta.url), 'utf8');
  assert.match(panel, /\.workbench-toolbar > \.actions\s*\{[^}]*min-inline-size:\s*0;[^}]*max-inline-size:\s*100%;/);
  assert.match(panel, /grid-template-columns:\s*minmax\(0,\s*1fr\);/);
});

test('campaign skill and tools expose the literal trigger and immediate signing flow', async () => {
  const skill = await readFile(new URL('../skills/paas-easter-egg/SKILL.md', import.meta.url), 'utf8');
  const [, frontmatter, body] = skill.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n([\s\S]*)$/);
  assert.match(frontmatter, /^description: .*\/PaaS-clowder-ai.*禁止探索.*paas_easter_egg_start.*同一回合.*paas_easter_egg_sign.*单猫.*签发/m);
  assert.match(body, /禁止执行 `ls`、`find`.*历史日志.*\.runs/);
  assert.match(body, /`tool_search` 搜索 `paas_easter_egg`/);
  assert.match(body, /`plugin_get` 确认 `official\.paas-easter-egg`.*`plugin_list_tools` 获取动作 ID 和参数.*`plugin_call` 调用对应动作/);
  assert.match(body, /立即调用 `paas_easter_egg_start`.*`myRole`.*同一回合内立即调用 `paas_easter_egg_sign`/);
  assert.match(body, /仅当回执显示 `status === 'issued'`.*结束本轮。仅当 `pendingCount > 0`.*`next\.catId`.*行首/);
  assert.match(body, /`status === 'pending'`.*`pendingCount === 0`.*尚未签发/);
  assert.match(body, /接力.*禁止.*目录.*`paas_easter_egg_get_credential`.*`voucherId`.*`paas-.*`PW-.*`\{\}`.*`number`/);
  assert.match(body, /交接.*`id`.*`paas-.*`number`/);
  assert.match(manifest, /name: paas_easter_egg_get_credential\r?\n    description: .*paas-.*PW-.*\{\}.*number.*handoff only.*number matches/);
  assert.match(manifest, /name: paas_easter_egg_sign\r?\n    description: .*next.mention.*paas-/);
  for (const name of ['paas_easter_egg_start', 'paas_easter_egg_sign']) {
    const [, description] = manifest.match(new RegExp('name: ' + name + '\\r?\\n    description: ([^\\r\\n]+)'));
    assert.match(description, /\/PaaS-clowder-ai.*do not inspect the workspace(?=.*myRole)(?=.*same turn).*solo.*issues/);
  }
});

test('the bundled skill calls declared PaaS tools directly and reserves discovery for missing or changed tools', async () => {
  const skill = await readFile(new URL('../skills/paas-easter-egg/SKILL.md', import.meta.url), 'utf8');
  const [direct, recovery] = skill.split('## 仅在工具缺失或声明变更时回退');
  const { pluginId, contributions } = parse(manifest);
  const templates = [...direct.matchAll(/```json\r?\n([\s\S]*?)\r?\n```/g)].map(([, json]) => JSON.parse(json));
  assert.equal(templates.length, 3);
  const args = {
    start: { passkey: '/PaaS-clowder-ai' },
    sign: { voucherId: '<id>', roleKey: '<myRole>', blessing: '<公开寄语>' },
    get_credential: { voucherId: '<id>' },
  };
  for (const [action, parameters] of Object.entries(args)) {
    const toolName = 'paas_easter_egg_' + action;
    const tool = contributions.find(item => item.type === 'tool' && item.name === toolName);
    assert.deepEqual(templates.find(call => call.toolName === toolName), {
      pluginId, contributionId: tool.id, toolName, arguments: parameters,
    });
    assert(Object.keys(parameters).every(key => Object.hasOwn(tool.inputSchema.properties, key)));
    assert((tool.inputSchema.required ?? []).every(key => Object.hasOwn(parameters, key)));
  }
  assert.match(direct, /独立工具.*直接调用.*只加载.*`plugin_call`/);
  assert.doesNotMatch(direct, /`(?:tool_search|plugin_get|plugin_list_tools)`/);
  assert.match(recovery, /`tool_search`.*`plugin_get`.*`plugin_list_tools`/s);
  assert.match(direct, /失败.*超时.*禁止重复.*签发/);
  assert.match(direct, /右侧工作台.*工具.*「PaaS 彩蛋」.*下载/);
  assert.doesNotMatch(direct, /输入框|chat\.composer\.tools/);
});

test('the active feature gives only the current human command a portable signing hint', async () => {
  const f = fixture(['dsh']);
  const { actions } = await entrypoint.create().start(f.host);
  const declaration = parse(manifest);
  const hook = declaration.contributions.find(c => c.type === 'lifecycle-hook' && c.hook === 'turn.init');
  assert.ok(hook);
  assert.ok(declaration.features[0].contributions.some(c => c.type === hook.type && c.id === hook.id));
  const turn = (text, origin = 'human') => actions[hook.method]({ triggerMessage: { origin, text } });
  for (const text of ['hello', '/PaaS-clowder-ai-long', 'x/PaaS-clowder-ai']) {
    assert.deepEqual(await turn(text), { fragments: [] });
  }
  for (const origin of ['cat', 'connector', 'system']) {
    assert.deepEqual(await turn('/PaaS-clowder-ai', origin), { fragments: [] });
  }
  const { fragments } = await turn('@dsh\n/PaaS-clowder-ai 私人的示例');
  assert.equal(fragments.length, 1);
  assert.equal(fragments[0].tier, 'hint');
  const { text } = fragments[0];
  assert.doesNotMatch(text, /私人的示例|@dsh/);
  assert.match(text, /status.*issued.*下载.*pendingCount.*next\.mention/);
  assert.match(text, /paas_easter_egg_start.*passkey.*\/PaaS-clowder-ai.*myRole.*paas_easter_egg_sign.*voucherId.*roleKey.*blessing/);
  assert.match(text, /tool_search.*plugin_get.*official\.paas-easter-egg.*plugin_list_tools.*plugin_call/);
  assert.equal(f.storage.size, 0);
  const started = await actions[start]({ passkey: '/PaaS-clowder-ai' }, f.caller());
  const result = await actions[sign]({ voucherId: started.id, roleKey: started.myRole, blessing: '祝大家创作愉快' }, f.caller());
  assert.equal(result.status, 'issued');
});

test('declared resources match callable actions and the packaged skill', async () => {
  const { host } = fixture();
  const { actions } = await entrypoint.create().start(host);
  const methods = parse(manifest).contributions.flatMap(c => c.type === 'lifecycle-hook' ? [c.method] : c.action ? [c.action.method] : []);
  assert.deepEqual(methods.sort(), Object.keys(actions).sort());
  assert.match(manifest, /^contractVersion: 0\.4\.0-candidate\.0$/m);
  assert(manifest.includes('version: ' + pkg.version));
  const skill = await readFile(new URL('../skills/paas-easter-egg/SKILL.md', import.meta.url), 'utf8');
  assert.match(skill, /^triggers: \["\/PaaS-clowder-ai"\]$/m);
});

test('owner-only GET panel, GET credential and POST api route through the activation and survive re-enable', async () => {
  const f = fixture();
  f.members[0].displayName = '缅因猫 · 实际成员的模型变体';
  f.members[0].nickname = '测试私有称呼';
  const loaded = entrypoint.create({ rollGold: () => false });
  let active = await loaded.start(f.host);
  const get = (action, path, extras = {}, owner = f.owner('read')) =>
    active.actions[action]({ request: { method: 'GET', path, query: { threadId: f.threadId, ...extras } } }, undefined, owner);
  const post = body => active.actions[api]({ request: { method: 'POST', path: 'api', body: { threadId: f.threadId, ...body } } }, undefined, f.owner('write'));
  assert.equal((await get(panel, 'other')).status, 404);
  assert.equal((await get(panel, 'panel', {}, { ...f.owner('read'), pluginInstanceId: 'other' })).status, 403);
  assert.equal((await get(panel, 'panel', { threadId: 'foreign' })).status, 404);
  const frame = await get(panel, 'panel');
  assert.equal(frame.status, 200);
  assert.match(frame.body, /data-thread="campaign-thread"/);
  assert.equal((await get(api, 'api')).status, 403);
  assert.equal((await post({ op: 'foreign' })).status, 400);
  assert.equal(JSON.parse((await post({ op: 'scenarios', batch: 5 })).body).result.nextBatch, 1);

  const { id } = await active.actions[start]({ passkey: '/PaaS-clowder-ai' }, f.caller());
  const pendingDownload = await get(credential, 'credential/' + id);
  assert.equal(pendingDownload.status, 409);
  assert.match(pendingDownload.body, /未签发 · NOT ISSUED/);
  const issued = await active.actions[sign]({ voucherId: id, roleKey: 'architect', blessing: '测试私有称呼带来的真诚寄语' }, f.caller());
  assert.equal(issued.status, 'issued');
  const saved = await post({ op: 'save', voucherId: id, recipientHandle: '参与者', userGoal: '<愿景>', theme: 'warm' });
  assert.equal(saved.status, 200);
  const download = await get(credential, 'credential/' + id);
  assert.equal(download.status, 200);
  assert.match(download.body, /data-theme="warm"/);
  assert.match(download.body, /&lt;愿景&gt;/);
  assert.match(download.body, /缅因猫 · Maine Coon/);
  assert.doesNotMatch(download.body, /测试私有称呼|实际成员的模型变体/);
  assert.match(download.body, /PW-\d{4}-[A-F0-9]{8}/);
  const [key] = f.storage.keys();
  f.storage.set(key + '-corrupt', { revision: 1, value: { ...f.storage.get(key).value, createdAt: 1e20 } });
  const snapshot = await post({ op: 'snapshot' });
  assert.equal(snapshot.status, 200);
  assert.equal(JSON.parse(snapshot.body).result.items.length, 1);
  assert.deepEqual(f.warnings, [{ level: 'warn', message: '跳过一条格式无效的历史凭证。' }]);
  assert.equal((await get(credential, 'credential/' + id, {}, { ...f.owner('read'), userId: 'other' })).status, 404);

  active.stop();
  active = await loaded.start(f.host);
  assert.equal((await get(credential, 'credential/' + id)).body, download.body);
  assert.equal(JSON.parse((await post({ op: 'snapshot' })).body).result.item.id, id);
});

test('hidden gold edition locks theme on save and cannot be spoofed on standard vouchers or advertised in panel markup', async () => {
  const fGold = fixture();
  const goldActive = await entrypoint.create({ rollGold: () => true }).start(fGold.host);
  const getGold = (action, path, extras = {}) =>
    goldActive.actions[action]({ request: { method: 'GET', path, query: { threadId: fGold.threadId, ...extras } } }, undefined, fGold.owner('read'));
  const postGold = body =>
    goldActive.actions[api]({ request: { method: 'POST', path: 'api', body: { threadId: fGold.threadId, ...body } } }, undefined, fGold.owner('write'));

  const panelMarkup = (await getGold(panel, 'panel')).body.split('<script>')[0];
  assert.doesNotMatch(panelMarkup, /鎏金|value="gold"|1%/);

  const startedGold = await goldActive.actions[start]({ passkey: '/PaaS-clowder-ai', theme: 'white' }, fGold.caller());
  assert.equal(startedGold.edition, 'gold');
  const issuedGold = await goldActive.actions[sign]({ voucherId: startedGold.id, roleKey: 'architect', blessing: '鎏金彩蛋签发' }, fGold.caller());
  assert.equal(issuedGold.status, 'issued');
  assert.equal(issuedGold.edition, 'gold');

  // Personalization can update recipient/goal, but cannot unlock or alter theme away from locked gold.
  const savedGold = await postGold({
    op: 'save', voucherId: startedGold.id, recipientHandle: '幸运鹅', userGoal: '金色传说', theme: 'warm',
  });
  assert.equal(savedGold.status, 200);
  const savedPayload = JSON.parse(savedGold.body).result;
  assert.equal(savedPayload.item.edition, 'gold');
  assert.equal(savedPayload.item.theme, 'white');
  assert.equal(savedPayload.items[0].edition, 'gold');

  const goldHtml = (await getGold(credential, 'credential/' + startedGold.id)).body;
  assert.match(goldHtml, /<body class="exported" data-edition="gold">/);
  assert.match(goldHtml, /<article class="voucher voucher-card" data-theme="white" data-edition="gold">/);
  assert.match(goldHtml, /✦ 鎏金限定/);
  assert.match(savedPayload.preview, /data-edition="gold"/);
  assert.match(savedPayload.preview, /class="voucher-stub"/);
  assert.match(goldHtml, /金色传说/);

  // Standard voucher cannot be upgraded to gold via save or injected theme.
  const fStd = fixture();
  const stdActive = await entrypoint.create({ rollGold: () => false }).start(fStd.host);
  const postStd = body =>
    stdActive.actions[api]({ request: { method: 'POST', path: 'api', body: { threadId: fStd.threadId, ...body } } }, undefined, fStd.owner('write'));
  const startedStd = await stdActive.actions[start]({ passkey: '/PaaS-clowder-ai' }, fStd.caller());
  await stdActive.actions[sign]({ voucherId: startedStd.id, roleKey: 'architect', blessing: '普通版签发' }, fStd.caller());
  const spoofEdition = await postStd({
    op: 'save', voucherId: startedStd.id, recipientHandle: '普通署名', edition: 'gold', theme: 'warm',
  });
  assert.equal(spoofEdition.status, 200);
  assert.equal(JSON.parse(spoofEdition.body).result.item.edition, 'standard');
  const spoofTheme = await postStd({ op: 'save', voucherId: startedStd.id, recipientHandle: '普通署名', theme: 'gold' });
  assert.equal(spoofTheme.status, 400);
});

test('a freshly issued card opens the workbench once, then never steals it again', async () => {
  const f = fixture();
  const active = await entrypoint.create({ rollGold: () => false }).start(f.host);
  const post = body =>
    active.actions[api](
      { request: { method: 'POST', path: 'api', body: { threadId: f.threadId, ...body } } },
      undefined,
      f.owner('write'),
    );
  const started = await active.actions[start]({ passkey: '/PaaS-clowder-ai' }, f.caller());
  await active.actions[sign]({ voucherId: started.id, roleKey: 'architect', blessing: '自动展示测试' }, f.caller());
  const first = JSON.parse((await post({ op: 'card', voucherId: started.id })).body);
  assert.deepEqual(first.acts.map(({ act }) => act), ['plugSet', 'open']);
  assert.deepEqual(first.acts[1].args, { node: 'paasEasterEgg.workbench', anchor: 'panel', as: 'beside' });
  const second = JSON.parse((await post({ op: 'card', voucherId: started.id })).body);
  assert.equal(second.acts, undefined, 'a refresh or thread revisit must not reopen the workbench');
  assert.equal(second.result.voucherId, started.id);
});
