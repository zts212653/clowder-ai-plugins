import test from 'node:test';
import assert from 'node:assert/strict';
import { diagnosisErrorFor, diagnosisGaps, inspectReport } from '../dist/report.js';

// The intern build reuses the public report parser. This fixture stays
// independent of the public package build and covers the CodeHub hand-off copy.
const diagnosticBody = [
  '## 根因假设清单',
  '### H1 工作区索引刷新超时',
  '支持证据 E2：刷新后 5 秒仍无结果，E1 记录同一时间窗。',
  '反证 E1：仅确认环境，尚不能排除前端未发起请求。',
  '置信度：低。',
  '',
  '## 定位线索',
  '子系统：工作区索引刷新接口。最早相关事件时间缺失；E2 描述点击刷新无结果，错误码缺失。',
  '',
  '## 最小复现与验证方法',
  '打开工作区并点击刷新，观察网络面板 /api/workspace/refresh 是否返回 200；若无请求则支持前端未刷新。',
  '',
  '## 证据缺口与下一步取证',
  '缺少请求关联。复现时在网络面板按 /api/workspace 过滤，记录 statusCode 和 reqId。',
].join('\n');

test('the intern copy accepts a compliant diagnosis with no gaps', () => {
  const result = inspectReport('# bug: 工作区刷新超时\n\n' + diagnosticBody, 'diagnosis', 2);
  assert.ok(result.report);
  assert.deepEqual(result.gaps, []);
  assert.deepEqual(diagnosisGaps(diagnosticBody, 2), []);
});

test('the intern copy reports a concrete missing field and keeps the draft out of the error', () => {
  const content = '# bug: 工作区刷新超时\n\n' + diagnosticBody
    .replace('置信度：低。', '置信度：待核实。private-intern-canary');
  const result = inspectReport(content, 'diagnosis', 2);
  assert.equal(result.report, undefined);
  assert.ok(result.gaps.some(gap => gap.includes('置信度')));
  const error = diagnosisErrorFor(result.gaps);
  assert.match(error, /具体缺项/);
  assert.match(error, /置信度/);
  assert.doesNotMatch(error, /private-intern-canary|工作区索引刷新接口/);
});

test('the intern copy reports an out-of-range evidence number without echoing it', () => {
  const canary = 'private-intern-reply';
  const content = '# bug: 工作区刷新超时\n\n' + diagnosticBody
    .replace('支持证据 E2：', `支持证据 E9：${canary} `);
  const result = inspectReport(content, 'diagnosis', 2);
  assert.equal(result.report, undefined);
  assert.ok(result.gaps.some(gap => gap.startsWith('材料编号超出本次材料范围')));
  const error = diagnosisErrorFor(result.gaps);
  assert.match(error, /材料编号超出本次材料范围/);
  assert.doesNotMatch(error, /E9|private-intern-reply/);
});
