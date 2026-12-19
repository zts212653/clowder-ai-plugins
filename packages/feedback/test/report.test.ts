import assert from 'node:assert/strict';
import test from 'node:test';
import {diagnosisError, diagnosisErrorFor, diagnosisGaps, inspectReport, parseReport} from '../src/report.js';
import {diagnosticBody} from './diagnosis-content.js';

test('checks unquoted evidence pointers before the first section and accepts a combined counterevidence heading', () => {
  const parse = (preamble: string, body = diagnosticBody) => parseReport('# bug: 入口异常\n\n' + preamble + '\n' + body, 'diagnosis', 2);
  assert.equal(parse('现象与环境 E9'),undefined);
  assert.ok(parse('现象与环境 E2', diagnosticBody.replace('反证 E1','反证/排除依据 E1')));
  assert.ok(parse('现象与环境 E2', diagnosticBody.replace('反证 E1','排除依据／反证 E1')));
  assert.equal(parse('现象与环境 E2', diagnosticBody.replace('反证 E1 仅能确认环境，尚不能排除读取失败。','反证/排除依据 待核实。')),undefined);
});

test('distinguishes field labels from references to evidence in a hypothesis', () => {
  const parse = (text: string) => parseReport('# bug: 刷新没结果\n\n' + diagnosticBody.replace(
    '反证 E1 仅能确认环境，尚不能排除读取失败。', text), 'diagnosis', 2);
  assert.ok(parse('反证：暂无直接反证。应对照 E1 的配置与目录访问记录，以排除读取失败。'));
  assert.ok(parse('反证：尚无反证。若目录为空，读取成功也不会显示条目。'));
  assert.equal(parse('反证：暂无直接反证。'), undefined);
  assert.equal(parse('反证：未见明确反证，待核实。'), undefined);
  assert.equal(parse('目前没有反证，原因待核实。'), undefined);
});

test('confidence before the mechanism is valid, and a second heading cannot supply the first hypothesis fields', () => {
  const parse = (first: string) => parseReport('# bug: 目录刷新\n' + diagnosticBody.replace(/^可能是.*$/m,
    first + '\n### H2 读取超时（置信度：低）\n- 支持证据 E2 描述刷新失败。\n- 反证 E1 无法排除网络故障。'), 'diagnosis', 2);
  const heading = '### H1（置信度：中）';
  const mechanism = '目录索引更新超时';
  const support = '\n- 支持证据 E2 描述操作无结果。';
  const counter = '\n- 反证 E1 无法排除读取失败。';
  assert.ok(parse(heading + mechanism + support + counter));
  assert.ok(parse('### H1：（置信度：中）' + mechanism + support + counter));
  assert.ok(parse(mechanism + '（置信度：低）' + support + counter));
  const prose = diagnosticBody.replace('## 定位线索', '### H2 其它待查\n## 定位线索');
  assert.ok(parseReport('# bug: 目录刷新\n' + prose, 'diagnosis', 2));
  const example = diagnosticBody.replace('## 定位线索', '~~~\n### H1 模板\n~~~\n## 定位线索');
  assert.ok(parseReport('# bug: 目录刷新\n' + example, 'diagnosis', 2));
  assert.equal(parse(heading + support + counter), undefined);
  assert.equal(parse(heading + '待核实' + support + counter), undefined);
  assert.equal(parse(heading + mechanism), undefined);
  assert.equal(parse(heading + mechanism + support), undefined);
  assert.equal(parse('### H1 ' + mechanism + support + counter), undefined);
});

test('a diagnosis needs a falsifiable hypothesis, signals, verification and a specific collection step', () => {
  const parse = (body: string) => parseReport('# bug: 刷新没有结果\n\n' + body, 'diagnosis');
  assert.equal(parse('复现了刷新没有结果，原因待核实。'), undefined);
  for (const [from, to] of [
    ['支持证据 E2 描述操作无结果。', ''],
    ['反证 E1 仅能确认环境，尚不能排除读取失败。', ''],
    ['置信度低。', ''],
    ['## 定位线索', '## 现象'],
    ['可能是目录索引更新超时。', ''],
    ['可能是目录索引更新超时。', '原因待核实。'],
    ['支持证据 E2 描述操作无结果。', '支持证据 E2。'],
    ['支持证据 E2 描述操作无结果。', '支持证据 E2 待补充。'],
    ['支持证据 E2 描述操作无结果。', '支持证据 E2 TBD。'],
    ['支持证据 E2 描述操作无结果。', '支持证据 描述操作无结果。'],
    ['工作区索引。E2 仅描述现象，首次异常时间和 HTTP 状态缺失。', 'E2 有问题。'],
    ['打开目录并刷新，核对索引响应能否在五秒内返回 200。', '如果问题还在就继续观察一下。'],
    ['反证 E1 仅能确认环境，尚不能排除读取失败。', '反证待核实。'],
    ['工作区索引。E2 仅描述现象，首次异常时间和 HTTP 状态缺失。', '线索暂时完全不清楚。'],
    ['打开目录并刷新，核对索引响应能否在五秒内返回 200。', '具体复现步骤也有待确认。'],
    ['缺请求关联。复现时在网络面板按 /api/workspace 过滤，记录 statusCode 和 reqId。', '查看 reqId。'],
    ['打开目录并刷新，核对索引响应能否在五秒内返回 200。', '待核实'],
    ['缺请求关联。复现时在网络面板按 /api/workspace 过滤，记录 statusCode 和 reqId。', '需要更多信息。'],
  ] as const) assert.equal(parse(diagnosticBody.replace(from,to)), undefined, from);
  assert.equal(parse(diagnosticBody.replace(/E[12]/g,'code500')),undefined);
  assert.equal(parseReport('# bug: 刷新\n\n'+diagnosticBody.replace(/E[12]/g,'E5'),'diagnosis',3),undefined);
  assert.equal(parse(diagnosticBody.replace(/缺请求关联。.+$/, '查看控制台')),undefined);
  assert.equal(parse(diagnosticBody.replace('E2 描述', 'E9 描述')),undefined);
  assert.equal(parse(diagnosticBody.replace('E1 仅能', 'E0 仅能')),undefined);
  assert.equal(parse(diagnosticBody.replace('E2 描述', '用户描述').replace('E1 仅能','材料仅能')),undefined);
  const table = diagnosticBody.replace(/^可能是.*$/m, [
    '| 假设 | 支持证据 | 反证 | 置信度 |',
    '| --- | --- | --- | --- |',
    '| 索引更新超时 | E2 操作无结果 | 也可能是读取失败 | 低 |',
  ].join('\n'));
  assert.ok(parse(table));
  assert.ok(parse(table.replace('## 定位线索', '### H2 其他解释\n## 定位线索')));
  assert.ok(parse(diagnosticBody.replace('打开目录并刷新，核对索引响应能否在五秒内返回 200。',
    '重新提交消息，对比日志中同一 reqId 的响应时间和 statusCode 是否与预期一致。')));
  assert.equal(parse(table.replace('E2 操作无结果', '操作无结果').replace('也可能是读取失败','E1 无法排除读取失败')), undefined);
  assert.equal(parse(table.replace('索引更新超时', '待核实')), undefined);
  const fenced = parse(diagnosticBody.replace(/缺请求关联。.+$/, '核对工作区版本。\n\x60\x60\x60sh\ngit rev-parse HEAD\n\x60\x60\x60'));
  assert.ok(fenced?.body.endsWith('\x60\x60\x60'));
  assert.ok(parse(diagnosticBody.replace('置信度低。','\n| 置信度 |\n|---|\n| 中 |')));
  assert.match(parse(diagnosticBody)!.body, /^> \*\*诊断分析稿\*\*/);
  assert.match(parseReport('# bug: 现象\n\n未排查', 'summary')!.body,/摘要稿（未排查）/);
  assert.equal(parseReport('# feat: 希望简化操作\n\n方便使用', 'feature')?.body, '方便使用');
});

test('readable Issue Markdown remains readable and strips only the final Client signature', () => {
  assert.deepEqual(parseReport('# 界面分析完成\n\n## 问题摘要\n已定位。\n\n[伙伴/model🐾]'), {title:'界面分析完成',body:'## 问题摘要\n已定位。'});
  assert.equal(parseReport('普通聊天内容'),undefined);
  assert.equal(parseReport('{"title":"坏报告"}'),undefined);
});

test('a real Client may prepend commentary before the final Issue heading', () => {
  assert.deepEqual(parseReport('我会依据材料整理报告。\n\n# 反馈模板验收\n\n## 问题摘要\n**事实：**合成样例。\n\n[伙伴/model🐾]'),{title:'反馈模板验收',body:'## 问题摘要\n**事实**：合成样例。'});
});

test('keeps a bold numbered mechanism separate from its confidence note and the next claim', () => {
  const parse = (cause: string, counter = 'E1 未能排除权限限制。') => parseReport('# bug: 导出未完成\n' + diagnosticBody.replace(/^可能是.*$/m,
    cause + '\n- 反证与未排除：' + counter +
    '\n**H2（置信度：低）目录不可访问。**\n- 支持证据：E2 描述导出没结果。\n- 反证：E1 没有权限错误。'), 'diagnosis', 2);
  const note = '（置信度：高，机制层）';
  const mechanism = '暂存卷空间不足，写入失败。';
  const support = '\n- 支持证据：E2 记录写入返回 507。';
  assert.ok(parse('**H1' + note + mechanism + '**' + support));
  assert.ok(parse('### 假设 1：' + note + mechanism + support));
  assert.ok(parse('### 假设 A：' + note + mechanism + support));
  assert.equal(parse('### 假设 A：' + note + mechanism), undefined);
  assert.equal(parse('**H1' + note + '**' + support), undefined);
  assert.equal(parse('**H1' + note + mechanism + '**'), undefined);
  assert.equal(parse('**H1' + mechanism + '**' + support), undefined);
  assert.equal(parse('**H1（置信度：高）' + mechanism + '**' + support, ''), undefined);
  assert.equal(parse('**H1' + note + mechanism + '**' + support.replace('E2','E9')), undefined);
});

test('distinguishes a reference in prose from a heading with no space after the number', () => {
  const parse = (cause: string) => parseReport('# bug: 目录未更新\n' +
    diagnosticBody.replace(/^可能是.*$/m, cause), 'diagnosis', 2);
  const facts = '支持证据 E2 描述操作无结果。反证 E1 不能排除读取失败。置信度低。';
  for (const reference of ['H2 描述读取超时。', '假设 2 涉及读取超时。']) {
    assert.ok(parse('### H1 索引更新超时\n' + reference + '\n' + facts));
  }
  for (const heading of ['### H2读取超时', '### 假设 2读取超时', '**H2读取超时**', '__假设 B读取超时__']) {
    assert.equal(parse('### H1 现象待核实\n' + heading + '\n' + facts), undefined);
  }
});

test('a compliant diagnosis and equivalent legal Markdown add no gaps', () => {
  const inspect = (body: string) => inspectReport('# bug: 刷新没有结果\n\n' + body, 'diagnosis', 2);
  assert.deepEqual(inspect(diagnosticBody).gaps, []);
  assert.ok(inspect(diagnosticBody).report);
  const table = diagnosticBody.replace(/^可能是.*$/m, [
    '| 假设 | 支持证据 | 反证 | 置信度 |',
    '| --- | --- | --- | --- |',
    '| 索引更新超时 | E2 操作无结果 | 也可能是读取失败 | 低 |',
  ].join('\n'));
  assert.deepEqual(inspect(table).gaps, []);
  const combined = diagnosticBody.replace('反证 E1', '反证/排除依据 E1');
  assert.deepEqual(inspect(combined).gaps, []);
  assert.deepEqual(inspectReport(JSON.stringify({title:'刷新没有结果',body:diagnosticBody}), 'diagnosis', 2).gaps, []);
  assert.deepEqual(inspectReport('# feat: 希望简化操作\n\n方便使用', 'feature', 2).gaps, []);
  assert.deepEqual(inspectReport('# 现象\n\n未排查', 'summary', 2).gaps, []);
});

test('a rejected diagnosis lists each concrete missing field', () => {
  const inspect = (body: string) => inspectReport('# bug: 刷新没有结果\n\n' + body, 'diagnosis', 2);
  const cases = [
    ['可能是目录索引更新超时。', '', '根因假设'],
    ['支持证据 E2 描述操作无结果。', '', '支持证据'],
    ['反证 E1 仅能确认环境，尚不能排除读取失败。', '', '反证或排除依据'],
    ['置信度低。', '', '置信度'],
    ['## 定位线索', '## 现象', '定位线索'],
    ['打开目录并刷新，核对索引响应能否在五秒内返回 200。', '', '最小复现与验证'],
    ['缺请求关联。复现时在网络面板按 /api/workspace 过滤，记录 statusCode 和 reqId。', '', '取证命令或来源字段动作'],
  ] as const;
  for (const [from, to, label] of cases) {
    const result = inspect(diagnosticBody.replace(from, to));
    assert.equal(result.report, undefined, from);
    assert.ok(result.gaps.some(gap => gap.includes(label)), `${from}: ${result.gaps.join('；')}`);
  }
});

test('an out-of-range evidence number reports the material range without echoing the reply', () => {
  const canary = 'private-reply-canary';
  const result = inspectReport('# bug: 刷新没有结果\n\n' + diagnosticBody.replace(
    '支持证据 E2 描述操作无结果。', `支持证据 E9 描述操作无结果。${canary}`), 'diagnosis', 2);
  assert.equal(result.report, undefined);
  assert.ok(result.gaps.some(gap => gap.startsWith('材料编号超出本次材料范围')));
  assert.ok(result.gaps.every(gap => !gap.includes('E9') && !gap.includes(canary)));
  const error = diagnosisErrorFor(result.gaps);
  assert.match(error, /具体缺项/);
  assert.match(error, /材料编号超出本次材料范围/);
  assert.doesNotMatch(error, /E9|private-reply-canary/);
  assert.deepEqual(diagnosisGaps(diagnosticBody, 2), []);
  assert.equal(diagnosisErrorFor([]), diagnosisError);
});
