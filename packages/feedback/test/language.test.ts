import assert from 'node:assert/strict';
import { readdir } from 'node:fs/promises';
import test from 'node:test';
import { localize, localizeResult, panelLanguage } from '../src/language.js';
import { english, englishPatterns } from '../src/messages-en.js';
import { cjk, cjkLiterals } from './cjk-literals.js';

test('the panel language follows the primary Accept-Language tag and defaults to Chinese', () => {
  for (const value of ['en', 'en-US', 'EN', ' en-GB ', 'en,zh-CN;q=0.8', 'en;q=0.9', ['en'], ['en-US', 'zh-CN']]) {
    assert.equal(panelLanguage(value), 'en', JSON.stringify(value));
  }
  for (const value of ['zh-CN', 'zh-CN,en;q=0.9', 'zh', undefined, null, '', [], [42], 42, {}, 'english', 'fr-FR', '*', ['zh-CN', 'en']]) {
    assert.equal(panelLanguage(value), 'zh', JSON.stringify(value));
  }
});

test('panel results translate the backend status text the panel shows and never the report content', () => {
  const result = {
    message: '截图已添加到 Issue。',
    journal: { safeError: '提交结果尚未核实。请先核对远端；不会自动重发。', report: { title: '截图已添加到 Issue。', body: '未命名会话' } },
    analysis: { error: '分析已停止或失败；草稿已保留，请打开分析对话查看。', progress: 'Agent 正在分析问题与诊断资料', material: 'E1 环境\n未能核实', title: '分析请求已发送，等待 Agent 开始' },
    items: [{ title: '未命名会话', linkedThreadLabel: '未命名会话' }, { title: 'bug: 导出', linkedThreadLabel: '导出问题' }],
    feedback: [{ title: 'bug: 导出', linkedThreadLabel: '未命名会话' }],
  };
  const original = structuredClone(result);
  assert.equal(localizeResult(result, 'zh'), result);
  const translated = localizeResult(result, 'en') as typeof result;
  assert.deepEqual(result, original, 'the stored result object is not changed');
  assert.equal(translated.message, 'Screenshots added to the Issue.');
  assert.equal(translated.journal.safeError, 'The submission result hasn’t been verified. Check the destination first; it won’t be resent automatically.');
  assert.equal(translated.analysis.error, 'The analysis stopped or failed. Your draft is kept; open the analysis conversation to check.');
  assert.equal(translated.analysis.progress, 'The Agent is analyzing the problem and diagnostics.');
  assert.deepEqual(translated.journal.report, original.journal.report);
  assert.equal(translated.analysis.material, original.analysis.material);
  assert.equal(translated.analysis.title, original.analysis.title);
  assert.deepEqual(translated.items, [{ title: '未命名会话', linkedThreadLabel: 'Untitled conversation' }, original.items[1]]);
  assert.equal(translated.feedback[0]!.linkedThreadLabel, 'Untitled conversation');
  assert.equal(localizeResult(null, 'en'), null);
  assert.equal(localize('目标平台返回 HTTP 502', 'en'), 'The destination returned HTTP 502.');
  assert.equal(localize('目标平台返回 HTTP 502', 'zh'), '目标平台返回 HTTP 502');
  assert.equal(localize('fetch failed', 'en'), 'fetch failed');
});

/**
 * Chinese in src/ that stays Chinese in the English UI: it is written into Issues, reports, conversations or the
 * Agent's material, or it belongs to a settings action that receives no panel request.
 */
const maintainerFiles: Record<string, string> = {
  'recipe.ts': 'analysis prompt sent to the Agent',
  'diagnostic-environment.ts': 'environment facts (E1) in the analysis material',
  'collect-evidence.ts': 'log coverage notes in the analysis material',
  'evidence-summary.ts': 'log coverage notes in the analysis material',
  'records.ts': 'legacy migration matches stored Chinese material and titles the migrated report',
  'report.ts': 'Markdown normalization of the report text',
  'sanitize.ts': 'placeholders written into the report text',
};
const maintainerText: Record<string, string[]> = {
  'index.ts': [
    // feedback.check answers the Settings test button, which sends no panel request or Accept-Language.
    '目标配置有效。启用后从左栏底部打开问题反馈；自动提交会在确认前核验身份与附件通路。',
  ],
  'service.ts': [
    // Report text assembled from the linked conversation; it becomes the Issue body.
    '\n（原话已截断，可回到关联会话查看）', '本次读取范围内没有你的文字。', '\n（分析摘录已截断）',
    '## 我的原话\n\n${}${}\n\n## 已有分析\n\n${}${}', '\n\n（本页另有 ${} 条原话未带入）', '\n\n## 我的补充\n\n${}',
    '${}\n\n## 会话中的分析\n\n${}',
    // Material for the summarizing Agent.
    '草稿类型：${}\n\n${}${}', '\n（仅提供脱敏摘录，完整补充留在草稿）',
    // Receipt posted into the linked conversation, not the panel.
    '问题反馈已投递 · Issue #${}\n${}',
  ],
  'analysis.ts': [
    // Title of the analysis conversation that carries the Chinese prompt.
    '反馈分析', '问题反馈：${}',
    // Analysis material and prompt for the Agent.
    '当前实例 API 日志', '当前桌面启动日志（main.log / desktop.log）', '所选项目 logs 目录（可选来源）',
    '此来源不存在；覆盖存在缺口。', '无法读取此来源；覆盖存在缺口。',
    '功能建议未采集故障日志。', '此次没有采集日志材料。', '随包排查指南（仅供推理）\n${}\n\n',
    'E1 环境\n${}${}\n\n${}E2 用户现象\n${}\n${}\n\n${}',
    '\nHost 成员快照：共 ${}，可用 ${}。仅表示注册状态，不证明本次投递成功。',
    '\n[用户原文已截断，完整内容保留在草稿]',
    '\n\n请结合本会话中已有的相关结论和历史反馈，标明适用范围。只在反馈报告里保留必要事实，不引用私聊、内部会话链接或会话 ID。',
  ],
  // Header of the screenshot comment on the Issue.
  'providers.ts': ['截图\n\n${}'],
  // Fallback Issue title.
  'config.ts': ['反馈'],
};
// The stale check below covers src/messages-en.ts only. Legacy entries for text earlier releases stored are
// checked against their cited release commit in test/legacy-messages.test.ts.
const catalogFiles = new Set(['language.ts', 'messages-en.ts', 'messages-legacy-en.ts']);

test('every Chinese message the panel can show has English, and the English catalog has no stale entries', async () => {
  const source = new URL('../src/', import.meta.url);
  const files = (await readdir(source)).filter(file => file.endsWith('.ts') && !catalogFiles.has(file));
  const seen = new Set<string>();
  const missing: string[] = [];
  for (const file of files) {
    const literals = await cjkLiterals(new URL(file, source));
    if (file in maintainerFiles) continue;
    const kept = new Set(maintainerText[file] ?? []);
    for (const { line, text, kind } of literals) {
      seen.add(text);
      if (kind === 'regex' || kept.has(text)) continue;
      const translated = localize(text.replaceAll('${}', '0'), 'en');
      if (cjk.test(translated)) missing.push(`${file}:${line} ${JSON.stringify(text)}`);
    }
  }
  assert.deepEqual(missing, [], 'translate in src/messages-en.ts, or list it above as maintainer text with the reason');
  for (const [file, texts] of Object.entries(maintainerText)) {
    for (const text of texts) assert.ok(seen.has(text), `${file}: maintainer text no longer in source: ${JSON.stringify(text)}`);
  }
  for (const [chinese, translation] of english) {
    assert.ok(seen.has(chinese), `stale English entry: ${JSON.stringify(chinese)}`);
    assert.doesNotMatch(translation, cjk, translation);
  }
  for (const [pattern] of englishPatterns) {
    assert.ok([...seen].some(text => pattern.test(text.replaceAll('${}', '0'))), `stale English pattern: ${pattern}`);
  }
});
