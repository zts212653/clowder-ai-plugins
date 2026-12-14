import { strict as assert } from 'node:assert';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { credentialHtml, publicText } from '../dist/credential-html.js';
import { panelHtml } from '../dist/panel-html.js';

const html = await readFile(new URL('../dist/panel.html', import.meta.url), 'utf8');
const css = await readFile(new URL('../dist/credential.css', import.meta.url), 'utf8');

test('credential escapes every user field and strips recognizable private locators and credentials', () => {
  const text = '<img onerror="boom"> & \' <script>alert(1)</script>';
  const result = credentialHtml({
    id: 'paas-' + '1'.repeat(32), createdAt: 100, issuedAt: 200, theme: 'warm', recipientHandle: text,
    userGoal: text, seats: [{ catId: 'internal-member', role: 'architect', blessing: text }],
  });
  assert.equal(result.match(/&lt;img onerror=&quot;boom&quot;&gt; &amp; &#39;/g).length, 4);
  assert.match(result, /<title>Clowder AI 入席凭证 · &lt;img onerror=&quot;boom&quot;&gt; &amp; &#39;/);
  assert.doesNotMatch(result, /<script|internal-member|<img onerror/);
  for (const sensitive of ['C:\\private\\data', '/home/name/repo', 'git@example.internal:team/repo.git',
    'https://repo.internal/team/repo', '/Users/example/project', 'file:///tmp/example',
    'api_key=secret-value', 'password: example', 'secret = another', 'token=private', 'Bearer a-credential', '密钥：abc',
    '-----BEGIN OPENSSH PRIVATE KEY-----', 'sk-example12345', 'ghp_example12345',
    'github_pat_example12345', 'AIzaExample12345', 'AKIAEXAMPLE12345']) {
    assert.equal(publicText(sensitive), '〔内容已隐藏〕', sensitive);
  }
  assert.equal(publicText('欢迎内部称呼', ['内部称呼']), '欢迎成员');
});

test('ordinary technical references and Chinese wording remain intact', () => {
  const text = '在家里用 Node.js 查看 https://github.com/nodejs/node 的提交 ' + 'a12b'.repeat(10);
  assert.equal(publicText(text), text);
});

test('assets and styles are inline, with campaign fonts and red lines enforced', async () => {
  const panel = panelHtml(html, '"><img src="https://invalid.example">');
  assert(!panel.includes('<img src="https:'));
  assert.match(panel, /data-thread="&quot;&gt;&lt;img/);
  for (const reference of panel.matchAll(/<(?:img|script|link)\b[^>]*?\b(?:src|href)="([^"]+)"/g)) {
    assert.match(reference[1], /^data:image\/(svg\+xml|png);base64,/);
  }
  assert.match(panel, /default-src 'none'/);
  assert.match(panel, /connect-src 'none'/);
  assert.match(panel, /<main class="workbench-stage"[^>]*>[\s\S]*?<div id="preview">/);
  assert.match(panel, /<footer class="workbench-actions">[\s\S]*?id="download"[^>]*>下载 HTML 凭证/);
  assert.doesNotMatch(panel, /活动奖品|保温随行杯|晴雨折叠伞|选做不限题|fonts\.googleapis|@import/i);
  const forbidden = [
    '/' + 'clowder' + '-party', '#' + '猫群' + '集结', 'AI 工程实践' + '精华合集', '官方限定' + '纪念徽章',
    'PaaS 限定' + '猫猫周边加码池', '团队活跃' + '彩蛋', 'Microsoft' + ' YaHei', '微' + '软雅黑',
    'system' + '-ui', 'ui-sans' + '-serif', '宪' + '宪', '砚' + '砚', '烁' + '烁',
  ];
  for (const word of forbidden) assert(!panel.includes(word) && !css.includes(word), word);
  const svg = await readFile(new URL('../assets/logo.svg', import.meta.url), 'utf8');
  assert.doesNotMatch(svg, /<script|<foreignObject|(?:src|href)\s*=\s*["'](?!data:|#)/i);
});

test('gold edition credential HTML enforces CSP, escapes XSS payloads, and uses no forbidden strings', () => {
  const payload = '<img onerror="xss"> & \' <script>alert(1)</script>';
  const goldHtml = credentialHtml({
    id: 'paas-' + 'a'.repeat(32), createdAt: 100, issuedAt: 200, theme: 'white', edition: 'gold',
    recipientHandle: payload, userGoal: payload,
    seats: [{ catId: 'cat-1', role: 'architect', breed: '布偶猫 · Ragdoll', blessing: payload }],
  });
  assert.match(goldHtml, /default-src 'none'/);
  assert.match(goldHtml, /data-edition="gold"/);
  assert.match(goldHtml, /✦ 鎏金限定/);
  assert.equal(goldHtml.match(/&lt;img onerror=&quot;xss&quot;&gt; &amp; &#39;/g).length, 4);
  assert.doesNotMatch(goldHtml, /<script|<img onerror/);
  for (const word of ['Microsoft YaHei', '微软雅黑', 'system-ui', 'ui-sans-serif']) {
    assert(!goldHtml.includes(word), word);
  }
});

test('exported ticket keeps its public number and fingerprint, with three distinct offline mascots', () => {
  const result = credentialHtml({
    id: 'paas-' + 'a'.repeat(32), createdAt: Date.UTC(2026, 11, 12), issuedAt: Date.UTC(2026, 11, 12, 1),
    recipientHandle: '探索者', userGoal: '共同愿景', theme: 'white',
    seats: [
      { catId: 'private-one', role: 'architect', breed: '布偶猫 · Ragdoll', blessing: '寄语一' },
      { catId: 'private-two', role: 'reviewer', breed: '缅因猫 · Maine Coon', blessing: '寄语二' },
      { catId: 'private-three', role: 'designer', breed: '暹罗猫 · Siamese', blessing: '寄语三' },
    ],
  });
  assert.match(result, /<article class="voucher voucher-card"/);
  assert.match(result, /NO\. CLW-2026-AAAAAAAA/);
  assert.match(result, /class="voucher-kicker">PASSKEY · \/PaaS-clowder-ai/);
  assert.match(result, /class="voucher-headline">欢迎入席，/);
  assert.match(result, /class="vision voucher-quote-box"/);
  assert.match(result, /class="signatures-grid" data-seats="3"/);
  assert.match(result, /<footer class="voucher-stub">[\s\S]*?<code>PW-2026-AAAAAAAA<\/code>[\s\S]*?<code>[A-F0-9]{12}<\/code>/);
  for (const breed of ['ragdoll', 'maine', 'siamese']) assert.match(result, new RegExp('class="signature sig-cell sig-' + breed + '"'));
  const images = [...result.matchAll(/<img src="([^"]+)"/g)].map((match) => match[1]);
  assert.equal(new Set(images).size, 4);
  assert.match(images[0], /^data:image\/svg\+xml;base64,/);
  for (const data of images.slice(1)) assert.match(data, /^data:image\/png;base64,/);
  assert.match(result, /default-src 'none'; img-src data:; style-src 'unsafe-inline'/);
  assert.doesNotMatch(result, /<script|<link\b|https?:|private-(?:one|two|three)|@import/i);
});
