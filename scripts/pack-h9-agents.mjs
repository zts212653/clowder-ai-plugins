import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const destination = resolve(process.argv[2] ?? 'agent-archives');
const npm = process.env.npm_execpath;
assert.ok(npm, 'Run npm run pack:h9-agents from the plugin repository.');
const packages = [
  ['agent-dsh', '0.1.0-alpha.7', 'sha512-85yFe1vPDWdeMMwt4WSk1lENfQ0Yao0rIjL4VLtyrxxMQq82sKFvqkvsN9d73YWoxl9S/yCMeKIWbDTn+LzvMg=='],
  ['agent-codex/candidates/app-server-v2', '0.1.0-alpha.15', 'sha512-VDZFDSVStuuDI3Ar4qTjpGKM6IcqhWcB73d/3cSUJoCi6NpK4YgtRjyqBeJcRCrE0ypxIuvXOLvSzcICMwTPgQ=='],
  ['agent-claude-code/candidates/sdk-v2', '0.1.0-alpha.9', 'sha512-/aNqlUA4MJ895vWmT1gKyTtOkgcZUPtov1fJMorkQ14/kfejJVlQStoq3cfDT6BaSg+Ed5xlF0ynRCux0ytimA=='],
  ['agent-agy', '0.1.0-alpha.4', 'sha512-DYQtrZuirXlde2L/T6hB981ckpSrYPkFalZzZXDHgcjMkakvgRV9Mkqc/O/s6wCHWGRMzX3UwBjUyiSnrH35YQ=='],
  ['agent-kimi', '0.1.0-alpha.4', 'sha512-CrAXkXE/aGzFsPKwKeiFtAXU5otQytJfbzTXveMBMrmceuhUHmpNQNbfnPGscgAINdsTlicroCBtSJSfrqm6Ug=='],
  ['agent-opencode/candidates/run-json-v2', '0.1.0-alpha.1', 'sha512-TL49D8APoD4fGpUW21dXrP37S9THNCbCikYNLnNm0nlrj6CU/jKAbnGNmbjv8eNXuPi7WfsGW35L6yQrk1hqYg=='],
];
const staging = mkdtempSync(join(tmpdir(), 'clowder-agent-pack-'));
try {
  const verified = packages.map(([directory, version, expected]) => {
    const cwd = join(root, 'packages', directory);
    const manifest = JSON.parse(readFileSync(join(cwd, 'package.json'), 'utf8'));
    assert.equal(manifest.version, version, directory);
    if (manifest.scripts.build) {
      execFileSync(process.execPath, [npm, 'run', 'build'], { cwd, stdio: 'inherit' });
    }
    const output = execFileSync(process.execPath, [npm, 'pack', '--ignore-scripts', '--json', '--pack-destination', staging], { cwd, encoding: 'utf8' });
    const [{ filename }] = JSON.parse(output);
    const archive = join(staging, basename(filename));
    const sri = 'sha512-' + createHash('sha512').update(readFileSync(archive)).digest('base64');
    assert.equal(sri, expected, filename);
    return { archive, filename, sri };
  });
  mkdirSync(destination, { recursive: true });
  for (const { archive, filename, sri } of verified) {
    copyFileSync(archive, join(destination, filename));
    console.log(filename, sri);
  }
} finally {
  rmSync(staging, { recursive: true, force: true });
}
