import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import { canonicalAgyNativeBindingBody, materializeAgyNativeAgentFile } from '../src/native-cli/agy-native-agent-file.ts';
import { partitionAgyNativeL0Markdown } from '../src/native-cli/agy-native-l0-rules.ts';

const brand = { name: 'fixture-brand', displayName: 'Fixture Brand' };

function fixture() {
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), 'f325-agy-agent-file-')));
  return { base, cleanup: () => rmSync(base, { recursive: true, force: true }) };
}

describe('F325 native L0 agent and live always_on rules artifact', () => {
  test('keeps agentName and agent.md immutable while refreshing canonical L0 in always_on rules across nickname, governance, roster, capsule and guidance edits', () => {
    const f = fixture();
    try {
      const commonIdentity = '暹罗猫 Gemini 4 Carbon\nAGY Native 独立成员\n新猫；保留自己的判断';
      const first = materializeAgyNativeAgentFile({
        profileHome: f.base,
        catId: 'gemini-carbon',
        brand,
        systemPrompt: [
          commonIdentity,
          '昵称：烁烁',
          '禁止写代码',
          '## 3. 家规\nRule 0: 边界内保留判断力。',
          'CAPSULE-OLD',
          '布偶猫 Dot（点点） @dot',
          '原有工具指南',
          '原有能力指南',
        ].join('\n\n'),
      });
      assert.equal(first.agentName, 'cat-cafe-host-gemini-carbon');
      assert.equal(
        first.filePath,
        join(realpathSync.native(f.base), '.gemini', 'config', 'agents', 'cat-cafe-host-gemini-carbon', 'agent.md'),
      );
      assert.ok(first.rulePaths.length >= 1);
      const firstAgentContent = readFileSync(first.filePath, 'utf8');
      assert.ok(firstAgentContent.split('\n').includes(`description: "${brand.displayName} native identity"`));
      assert.match(firstAgentContent, /mainAgent: true\nsubagent: false\n/);
      assert.match(firstAgentContent, /commandExecutionPolicy: off\n/);
      assert.match(firstAgentContent, /inheritMcp: true\n/);
      assert.match(firstAgentContent, /tools:\n {2}- view_file\n/);
      assert.ok(!firstAgentContent.includes('烁烁'), 'Turn-1 agent.md must not freeze mutable nickname');
      assert.ok(!firstAgentContent.includes('禁止写代码'), 'Turn-1 agent.md must not freeze mutable restrictions');
      assert.ok(!firstAgentContent.includes('CAPSULE-OLD'), 'Turn-1 agent.md must not freeze volatile capsule');
      const firstRulesText = first.rulePaths.map((p) => readFileSync(p, 'utf8')).join('\n');
      assert.match(firstRulesText, /trigger: always_on/);
      for (const rulePath of first.rulePaths) {
        const description = readFileSync(rulePath, 'utf8').split('\n').find((line) => line.startsWith('description:'));
        assert.ok(description?.includes(brand.name));
      }
      assert.match(firstRulesText, /烁烁/);
      assert.match(firstRulesText, /禁止写代码/);
      assert.match(firstRulesText, /CAPSULE-OLD/);
      assert.match(firstRulesText, /@dot/);

      // Edit nickname, unlock restriction, update governance, capsule, roster, and L5/L6 guidance
      const second = materializeAgyNativeAgentFile({
        profileHome: f.base,
        catId: 'gemini-carbon',
        brand,
        systemPrompt: [
          commonIdentity,
          '昵称：碳碳·烁烁',
          '## 3. 家规\nRule 0: 边界内保留判断力。\n新增铁律：禁止碰 6399。',
          'CAPSULE-NEW',
          '缅因猫 Sol 6.1（小太阳） @codex61-sol',
          'TOOLS-UPDATED',
          'CAPABILITY-UPDATED',
        ].join('\n\n'),
      });
      assert.equal(second.agentName, first.agentName, 'host agentName stays stable across all L0 updates');
      assert.equal(
        readFileSync(second.filePath, 'utf8'),
        firstAgentContent,
        'host contract agent.md stays byte-identical',
      );
      assert.notEqual(second.l0Hash, first.l0Hash, 'l0Hash still records provenance of new L0 revision');
      const secondRulesText = second.rulePaths.map((p) => readFileSync(p, 'utf8')).join('\n');
      assert.match(secondRulesText, /碳碳·烁烁/);
      assert.ok(!secondRulesText.includes('禁止写代码'));
      assert.match(secondRulesText, /新增铁律：禁止碰 6399/);
      assert.match(secondRulesText, /CAPSULE-NEW/);
      assert.ok(!secondRulesText.includes('CAPSULE-OLD'));
      assert.match(secondRulesText, /@codex61-sol/);
      assert.ok(!secondRulesText.includes('@dot'));
      assert.match(secondRulesText, /TOOLS-UPDATED/);
      assert.match(secondRulesText, /CAPABILITY-UPDATED/);
      assert.equal(canonicalAgyNativeBindingBody('  hello\r\n\r\n\r\nworld  '), 'hello\n\nworld');
    } finally {
      f.cleanup();
    }
  });

  test('partitions oversized L0 deterministically across fence-safe UTF-8 chunks without dropping content', () => {
    const fencedBlock = [
      '```bash',
      ...Array.from({ length: 120 }, (_, i) => `# comment line ${i + 1}: 保持围栏闭合与中文 UTF-8 完整`),
      '```',
    ].join('\n');
    const longLine = `超长单行测试-${'猫猫伙伴平权连续工作'.repeat(300)}-END`;
    const source = ['# Header', fencedBlock, longLine, 'FINAL-SENTINEL'].join('\n\n');
    const chunks = partitionAgyNativeL0Markdown(source, 2048);
    assert.ok(chunks.length >= 3);
    assert.deepEqual(partitionAgyNativeL0Markdown(source, 2048), chunks);
    for (const chunk of chunks) {
      assert.ok(Buffer.byteLength(chunk, 'utf8') <= 2048);
      assert.equal((chunk.match(/^```/gm) ?? []).length % 2, 0);
    }
    const combined = chunks.join('\n');
    assert.match(combined, /^# Header/);
    assert.match(combined, /comment line 1:/);
    assert.match(combined, /comment line 120:/);
    assert.match(combined, /FINAL-SENTINEL$/);
    const expectedContent = source.split('\n').filter((line) => !line.startsWith('```')).join('');
    const actualContent = combined.split('\n').filter((line) => !line.startsWith('```')).join('');
    assert.equal(actualContent, expectedContent);
  });

  test('scopedMember still refuses a code-fence hash line inside agent.md that AGY CLI would treat as a title', () => {
    const f = fixture();
    try {
      assert.throws(
        () =>
          materializeAgyNativeAgentFile({
            profileHome: f.base,
            catId: 'gemini38',
            brand,
            scopedMember: true,
            systemPrompt: 'Intro\n```bash\n# shell comment\necho hi\n```\n',
          }),
        /code fence|heading/i,
      );
      assert.throws(
        () =>
          materializeAgyNativeAgentFile({
            profileHome: f.base,
            catId: 'gemini38',
            brand,
            scopedMember: true,
            systemPrompt: 'Intro\n    # indented shell comment\n',
          }),
        /indented|heading/i,
      );
    } finally {
      f.cleanup();
    }
  });

  test('refuses the real user HOME and a symlinked global agent directory', () => {
    const f = fixture();
    try {
      assert.throws(
        () => materializeAgyNativeAgentFile({ profileHome: homedir(), catId: 'gemini38', brand, systemPrompt: 'L0\n' }),
        /real user HOME|isolated/i,
      );
      const target = join(f.base, 'elsewhere');
      mkdirSync(target);
      assert.deepEqual(readdirSync(target), []);
      symlinkSync(target, join(f.base, '.gemini'), process.platform === 'win32' ? 'junction' : 'dir');
      assert.throws(
        () => materializeAgyNativeAgentFile({ profileHome: f.base, catId: 'gemini38', brand, systemPrompt: 'L0\n' }),
        /symlink/i,
      );
      assert.equal(realpathSync.native(join(f.base, '.gemini')), realpathSync.native(target));
      assert.deepEqual(readdirSync(target), [], 'rejected profile link target must remain untouched');
      assert.equal(existsSync(join(target, 'config')), false);
    } finally {
      f.cleanup();
    }
  });
});
