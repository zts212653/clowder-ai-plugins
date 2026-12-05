import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const destination = resolve(process.argv[2] ?? 'agent-archives');
const npm = process.env.npm_execpath;
assert.ok(npm, 'Run npm run pack:h9-agents from the plugin repository.');
const packages = [
  [
    'agent-agy',
    '0.1.0-alpha.6',
    'sha512-lzv3Fq0jx4oAvViU3bUiAGEztGMHMkHWnSZsNc8vOFQkVC549RVnBvhYDhnoBNvNGNZtREdn1tE7ayrivVeRyQ==',
    'sha512-puzfP5CgK9ylEftzQZSZwVg2lrUG2jnNe+Qwcbfldteutzcb93ACvmJtrTOO9x2W1Z8ekszHuDaWFLtL8jHbGw==',
  ],
  [
    'agent-claude-code',
    '0.1.0-alpha.3',
    'sha512-+eQA6quQQzKb7EACNmWBYX2eU5EzBPsnE6u5irFLVSrxc/Le3lFnezcjUbF0WL8N4Q6++rjjC8L9RX922XvzkA==',
    'sha512-7kKnTk/dvf/moNKRQ1YP9X8zykF4FV09yp6y15wD9aieGfFS97VSA4J6J7/TNgrU4IqKutJ9qJ2QX+xMmKit+g==',
  ],
  [
    'agent-codex',
    '0.1.0-alpha.4',
    'sha512-/YBb6y2khZ2y8I/v7iMH4iDND0jd6+nImOLBwLdaamTVIerOOLxMtSxAajgam6sYhE4xw9wL//YsarATXfZ5vg==',
    'sha512-pLsN3cwEFESc1frId9D3OMJ6Lb3J0lvdPgViwUqIFs0GgJUmpuGFlc7gY4K76zwl85Ku7UnkqLuEAUc3LsyVuA==',
  ],
  [
    'agent-dsh',
    '0.1.0-alpha.9',
    'sha512-N/VpR/scCscT1ezJ61yQ3LF1K0k7F36AW892BQFnpD1cXNiEN9bMiWslX4DacVh/B9LniUWzS1eRacXj03wkwA==',
    'sha512-sLuY5Z85E75/aJMKechAA8tUDPHrEibQKXM+n1O7eqIJ64EdxrAla07i5Kq4aRUxF45L11GTVDwC/RPLTaQWZQ==',
  ],
  [
    'agent-kimi',
    '0.1.0-alpha.5',
    'sha512-QIdp2St30y/uCDD+leBAE7D/Wzw74WsDVMThM8CuaJ0FY0ConhFjC7eeWqFsNNUryqizo+WSXYHWZzZLUPDgTA==',
    'sha512-56FnpqZGDgsSCWiHlE83Icu1FFoZ3f54O5Ke/gVcTmN7bhbWRiOnqEWWbCUWXY90Mf39Jre3if/llKGYpT6RwQ==',
  ],
  [
    'agent-opencode',
    '0.1.0-alpha.3',
    'sha512-aNjrwoFJgRZhkWJsvqmtmYCBeLhChjF7/G+Z/7HCEXIgAwqJPPEvcra9SGqNrZ59MbBeGXIp4VrL/VEp5KBU6g==',
    'sha512-S0tY9ETr/U7/IPX8RJHrfHCnNHOj2DMRdlb8lRB1uyuogq31BxP4HtnN+RMAFFqsmB0KA5EhlM2TylbOUHn6Uw==',
  ],
  [
    'agent-codex/candidates/app-server-v2',
    '0.1.0-alpha.15',
    'sha512-VDZFDSVStuuDI3Ar4qTjpGKM6IcqhWcB73d/3cSUJoCi6NpK4YgtRjyqBeJcRCrE0ypxIuvXOLvSzcICMwTPgQ==',
    'sha512-6cLpss8vd/Awm6KkSLOS9yr9in8sB1UFa7l5FPDaguVDUcnA8wK64nJ4kUlQIZsInAnFlOWYL5pPYz0uy+BJGg==',
  ],
  [
    'agent-opencode/candidates/run-json-v2',
    '0.1.0-alpha.2',
    'sha512-YM4uLtK1WGflKWbR2TnaAT+QsZDzQtFR4Ktzqe60wHzq42k/T9OFsu0n6lCzwnCpOtK/BMbeQyDia/kbBNyZJg==',
    'sha512-09k86EyxSFIGX8kwOcQrzCa3sJM2+wkTQ032TiQm1WHGZK0aO4iYZUxsHabMmI+vrfftaQ/CLn0cpI6vzRcNEA==',
  ],
  [
    'agent-claude-code/candidates/sdk-v2',
    '0.1.0-alpha.9',
    'sha512-/aNqlUA4MJ895vWmT1gKyTtOkgcZUPtov1fJMorkQ14/kfejJVlQStoq3cfDT6BaSg+Ed5xlF0ynRCux0ytimA==',
    'sha512-ownaVrIafB9FCFQo3RvTTaM85raHEZtSeGri4IY6OzEseLAT6VpT+pj0G2BNFpa99yI1sP7YLK5htmj0UoQkjw==',
  ],
];

function canonicalContentDigest(packageRoot) {
  const hash = createHash('sha512');
  function walk(directory, prefix) {
    const entries = readdirSync(directory, { withFileTypes: true }).sort((a, b) =>
      a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
    for (const entry of entries) {
      const memberPath = join(directory, entry.name);
      const relative = prefix ? prefix + '/' + entry.name : entry.name;
      if (entry.isDirectory()) {
        walk(memberPath, relative);
      } else {
        if (!entry.isFile()) throw new Error('Unexpected archive member type: ' + relative);
        const bytes = readFileSync(memberPath);
        hash.update(JSON.stringify([relative, bytes.length]) + '\n');
        hash.update(bytes);
      }
    }
  }
  walk(packageRoot, '');
  return 'sha512-' + hash.digest('base64');
}
const staging = mkdtempSync(join(tmpdir(), 'clowder-agent-pack-'));
try {
  const verified = packages.map(([directory, version, expectedArchive, expectedContent]) => {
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
    const unpacked = mkdtempSync(join(staging, 'unpacked-'));
    execFileSync('tar', ['-xf', archive, '-C', unpacked]);
    const contentSri = canonicalContentDigest(join(unpacked, 'package'));
    assert.equal(contentSri, expectedContent, filename);
    return { archive, filename, sri, contentSri, archiveMatches: sri === expectedArchive };
  });
  mkdirSync(destination, { recursive: true });
  for (const { archive, filename, sri, contentSri, archiveMatches } of verified) {
    copyFileSync(archive, join(destination, filename));
    console.log(filename, sri, contentSri);
    if (!archiveMatches) console.log('  Archive compression differs. Verified identical package content.');
  }
} finally {
  rmSync(staging, { recursive: true, force: true });
}
