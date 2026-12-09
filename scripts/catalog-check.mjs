import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  getCatalogPlugin,
  listCatalogPlugins,
  searchCatalogPlugins,
  validateManifest,
  validatePluginCatalog,
} from '../packages/plugin-contract/dist/index.js';
import { parse } from 'yaml';
import {
  assertCatalogBuiltinDependencyLayout,
  assertPublisherShrinkwrap,
  canOmitCatalogPublisherShrinkwrap,
} from './catalog-package-shrinkwrap.mjs';
import { assertStaticPackageDependencies } from './catalog-static-package.mjs';
import { assertPackedRuntimeEntrypoints } from './catalog-runtime-entrypoints.mjs';


const catalog = JSON.parse(await readFile(new URL('../catalog/candidate.json', import.meta.url), 'utf8'));
const validation = validatePluginCatalog(catalog);
assert.equal(validation.valid, true, validation.valid ? undefined : JSON.stringify(validation.errors));
if (!validation.valid) process.exit(1);

assert.deepEqual(
  listCatalogPlugins(validation.catalog).map((entry) => entry.pluginId),
  [
    'dev.clowder.genoffice-docx',
    'dev.clowder.video-analysis',
    'dev.clowder.video-generation',
    'dev.clowder.xiangqi',
    'official.agent-a2a',
    'official.agent-agy',
    'official.agent-claude-code',
    'official.agent-codex',
    'official.agent-dsh',
    'official.agent-kimi',
    'official.agent-opencode',
    'official.collective-connector',
    'official.companion',
    'official.companion.personal-chrome',
    'official.connector.dingtalk',
    'official.connector.feishu',
    'official.connector.telegram',
    'official.connector.wecom-agent',
    'official.connector.wecom-bot',
    'official.connector.weixin',
    'official.connector.xiaoyi',
    'official.enterprise-workflow',
    'official.feedback',
    'official.feishu-meeting-intake',
    'official.github-operations',
    'official.memory',
    'official.quick-phrases',
    'official.storage-governance',
    'official.wechat-visible-reader',
    'official.weixin-mp',
  ],
);
assert.deepEqual(
  searchCatalogPlugins(validation.catalog, 'zhipu').map((entry) => entry.pluginId),
  ['dev.clowder.video-analysis'],
);
assert.equal(
  getCatalogPlugin(validation.catalog, 'dev.clowder.video-analysis')?.artifact.packageName,
  '@clowder-ai/video-analysis',
);

let videoAnalysisChecks = 0;
let videoGenerationChecks = 0;
let enterpriseWorkflowChecks = 0;
let wechatVisibleReaderChecks = 0;
let weixinMpChecks = 0;
let connectorChecks = 0;

async function verifyCatalogEntry(catalogEntry) {
  const version = getCatalogPlugin(validation.catalog, catalogEntry.pluginId);
  assert.ok(version);
  const temporaryDirectory = await mkdtemp(join(tmpdir(), 'clowder-catalog-pack-'));
  try {
    const packed = spawnSync(
      process.execPath,
      ['scripts/pack-publish-artifact.mjs', version.artifact.provenance.sourceDirectory, temporaryDirectory],
      { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 },
    );
    assert.equal(
      packed.status,
      0,
      [packed.stdout, packed.stderr].filter(Boolean).join('\n'),
    );
    const [artifact] = JSON.parse(packed.stdout);
    assert.equal(artifact.name, version.artifact.packageName);
    assert.equal(artifact.version, version.version);
    // Report every stale field in one run: integrity and shasum both come
    // from CI-packed bytes, so a pin refresh needs both actuals at once.
    const staleFields = [];
    if (artifact.integrity !== version.artifact.integrity) {
      staleFields.push(`integrity\n+ actual - expected\n\n+ '${artifact.integrity}'\n- '${version.artifact.integrity}'`);
    }
    if (artifact.shasum !== version.artifact.shasum) {
      staleFields.push(`shasum\n+ actual - expected\n\n+ '${artifact.shasum}'\n- '${version.artifact.shasum}'`);
    }
    assert.equal(staleFields.length, 0, staleFields.join('\n\n---\n\n'));
    const registryFilename = `${version.artifact.packageName.split('/').at(-1)}-${version.version}.tgz`;
    assert.ok(version.artifact.tarballUrl.endsWith(`/${registryFilename}`));

    const unpackedDirectory = join(temporaryDirectory, 'unpacked');
    await mkdir(unpackedDirectory);
    const unpacked = spawnSync(
      'tar',
      ['-xzf', join(temporaryDirectory, artifact.filename), '-C', unpackedDirectory],
      { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 },
    );
    assert.equal(unpacked.status, 0, [unpacked.stdout, unpacked.stderr].filter(Boolean).join('\n'));
    const manifest = parse(
      await readFile(join(unpackedDirectory, 'package', version.manifestPath), 'utf8'),
    );
    const manifestValidation = validateManifest(manifest);
    assert.equal(
      manifestValidation.valid,
      true,
      manifestValidation.valid ? undefined : JSON.stringify(manifestValidation.errors),
    );
    if (!manifestValidation.valid) process.exit(1);
    assert.equal(manifestValidation.manifest.pluginId, catalogEntry.pluginId);
    assert.equal(manifestValidation.manifest.version, version.version);
    assert.equal(manifestValidation.manifest.contractVersion, version.contractVersion);
    assert.equal(manifestValidation.manifest.name, catalogEntry.name);
    assert.deepEqual(manifestValidation.manifest.description, catalogEntry.description);
    // GitHub is the catalog icon for packages without a manifest icon.
    assert.deepEqual(manifestValidation.manifest.icon ?? 'github', catalogEntry.icon);

    assertPackedRuntimeEntrypoints(manifestValidation.manifest, artifact.files);
    assertCatalogBuiltinDependencyLayout(manifestValidation.manifest, artifact.files);

    if (catalogEntry.pluginId.startsWith('official.connector.')) {
      connectorChecks += 1;
      const descriptions = typeof catalogEntry.description === 'string'
        ? [catalogEntry.description]
        : [catalogEntry.description.default, ...Object.values(catalogEntry.description.translations)];
      assert.ok(
        descriptions.every(description => [...description].length <= 100),
        `${catalogEntry.pluginId} Agent introductions must not exceed 100 characters per locale`,
      );
      assert.equal(manifestValidation.manifest.runtime.transport, 'builtin');
      assert.equal(
        manifestValidation.manifest.runtime.entrypoint,
        'dist/plugin-entrypoint.js',
      );
      assert.ok(
        artifact.files.some((file) => file.path === 'README.md'),
        `packed ${catalogEntry.pluginId} artifact is missing README.md`,
      );
      const connectorReadme = await readFile(
        join(unpackedDirectory, 'package', 'README.en.md'),
        'utf8',
      );
      assert.match(
        connectorReadme,
        /The Host-loadable builtin runtime is implemented in this package/u,
        `packed ${catalogEntry.pluginId} README must describe its completed builtin runtime`,
      );
      assert.doesNotMatch(
        connectorReadme,
        /standalone runtime|implementation work in C1/iu,
        `packed ${catalogEntry.pluginId} README contains stale runtime status`,
      );
    }

    if (catalogEntry.pluginId === 'dev.clowder.video-analysis') {
      videoAnalysisChecks += 1;
      const descriptions = typeof catalogEntry.description === 'string'
        ? [catalogEntry.description]
        : [catalogEntry.description.default, ...Object.values(catalogEntry.description.translations)];
      assert.ok(
        descriptions.every(description => [...description].length <= 100),
        'video-analysis Agent introductions must not exceed 100 characters per locale',
      );
      assert.ok(
        artifact.files.some((file) => file.path === 'README.md'),
        'packed video-analysis artifact is missing README.md',
      );
      for (const member of ['protocols/gemini.yaml', 'protocols/zhipu.yaml']) {
        assert.ok(
          artifact.files.some((file) => file.path === member),
          `packed video-analysis artifact is missing ${member}`,
        );
      }
      assert.match(
        await readFile(join(unpackedDirectory, 'package', 'README.md'), 'utf8'),
        /^# 视频分析\n/m,
      );
    }

    if (catalogEntry.pluginId === 'dev.clowder.video-generation') {
      videoGenerationChecks += 1;
      const descriptions = typeof catalogEntry.description === 'string'
        ? [catalogEntry.description]
        : [catalogEntry.description.default, ...Object.values(catalogEntry.description.translations)];
      assert.ok(
        descriptions.every(description => [...description].length <= 100),
        'video-generation Agent introductions must not exceed 100 characters per locale',
      );
      for (const member of ['README.md', 'protocols/jimeng.yaml', 'protocols/kling.yaml', 'protocols/zhipu.yaml']) {
        assert.ok(
          artifact.files.some((file) => file.path === member),
          `packed video-generation artifact is missing ${member}`,
        );
      }
      assert.match(
        await readFile(join(unpackedDirectory, 'package', 'README.md'), 'utf8'),
        /^# 视频与图片生成\n/m,
      );
    }

    if (catalogEntry.pluginId === 'official.weixin-mp') {
      weixinMpChecks += 1;
      const descriptions = typeof catalogEntry.description === 'string'
        ? [catalogEntry.description]
        : [catalogEntry.description.default, ...Object.values(catalogEntry.description.translations)];
      assert.ok(
        descriptions.every(description => [...description].length <= 100),
        'weixin-mp Agent introductions must not exceed 100 characters per locale',
      );
      for (const member of [
        'README.md',
        'dist/plugin-entrypoint.js',
        'limbs/weixin-mp.yml',
        'skills/weixin-mp/SKILL.md',
      ]) {
        assert.ok(
          artifact.files.some((file) => file.path === member),
          `packed weixin-mp artifact is missing ${member}`,
        );
      }
      assert.match(
        await readFile(join(unpackedDirectory, 'package', 'README.md'), 'utf8'),
        /^# 微信公众号\n/m,
      );
    }

    if (catalogEntry.pluginId === 'official.enterprise-workflow') {
      enterpriseWorkflowChecks += 1;
      const descriptions = typeof catalogEntry.description === 'string'
        ? [catalogEntry.description]
        : [catalogEntry.description.default, ...Object.values(catalogEntry.description.translations)];
      assert.ok(
        descriptions.every(description => [...description].length <= 100),
        'enterprise-workflow Agent introductions must not exceed 100 characters per locale',
      );
      for (const member of [
        'README.md',
        'dist/plugin-entrypoint.js',
        'skills/enterprise-workflow/SKILL.md',
      ]) {
        assert.ok(
          artifact.files.some((file) => file.path === member),
          `packed enterprise-workflow artifact is missing ${member}`,
        );
      }
      assert.match(
        await readFile(join(unpackedDirectory, 'package', 'README.md'), 'utf8'),
        /^# 企业工作流\n/m,
      );
    }

    if (catalogEntry.pluginId === 'official.wechat-visible-reader') {
      wechatVisibleReaderChecks += 1;
      const descriptions = typeof catalogEntry.description === 'string'
        ? [catalogEntry.description]
        : [catalogEntry.description.default, ...Object.values(catalogEntry.description.translations)];
      assert.ok(
        descriptions.every(description => [...description].length <= 100),
        'wechat-visible-reader Agent introductions must not exceed 100 characters per locale',
      );
      for (const member of [
        'README.md',
        'dist/plugin-entrypoint.js',
        'limbs/wechat-visible-reader.yml',
        'native/WeChatReaderModels.swift',
        'native/WeChatReaderCore.swift',
        'native/WeChatVisibleReader.swift',
      ]) {
        assert.ok(
          artifact.files.some((file) => file.path === member),
          `packed wechat-visible-reader artifact is missing ${member}`,
        );
      }
      assert.match(
        await readFile(join(unpackedDirectory, 'package', 'README.md'), 'utf8'),
        /^# 微信可见内容读取\n/m,
      );
    }

    // Installation consumes the Chinese default; the independent English file must
    // survive the same pack boundary. Compare bytes so source-only translations
    // or a stale staged README cannot pass catalog verification.
    for (const [filename, other] of [
      ['README.md', 'README.en.md'], ['README.en.md', 'README.md'],
    ]) {
      assert.ok(artifact.files.some(file => file.path === filename),
        `packed ${catalogEntry.pluginId} is missing ${filename}`);
      const packedReadme = await readFile(join(unpackedDirectory, 'package', filename), 'utf8');
      const sourceReadme = await readFile(new URL(`../${version.artifact.provenance.sourceDirectory}/${filename}`, import.meta.url), 'utf8');
      assert.equal(packedReadme, sourceReadme, `${catalogEntry.pluginId} ${filename} must match source bytes`);
      assert.ok(!packedReadme.startsWith('---\n'), `${filename} must not expose internal frontmatter`);
      assert.ok(packedReadme.includes(`](${other})`), `${filename} must link its parallel document`);
    }

    const contributions = manifestValidation.manifest.contributions ?? [];
    const packageJson = JSON.parse(
      await readFile(join(unpackedDirectory, 'package', 'package.json'), 'utf8'),
    );
    const staticSurfaces = contributions.length > 0 &&
      contributions.every(entry => ['content-editor-provider', 'content-preview-provider', 'desktop-window'].includes(entry.type));
    const runtimeDependencies = Object.keys({
      ...packageJson.dependencies, ...packageJson.optionalDependencies,
    }).length > 0;
    const bundledDependencies = packageJson.bundledDependencies;
    const builtin = manifestValidation.manifest.runtime.transport === 'builtin';
    if (Array.isArray(bundledDependencies) && bundledDependencies.length > 0) {
      const declaredDependencies = Object.keys(packageJson.dependencies ?? {}).sort();
      assert.deepEqual(
        [...bundledDependencies].sort(),
        declaredDependencies,
        'bundled runtime must name every declared direct dependency exactly once',
      );
      if (!builtin) assert.equal(
        artifact.files.some(file => file.path === 'npm-shrinkwrap.json'), false,
        'materialized bundled archives must not expose workspace install metadata',
      );
      for (const dependency of declaredDependencies) {
        const dependencyManifest = `node_modules/${dependency}/package.json`;
        assert.ok(
          artifact.files.some(file => file.path === dependencyManifest),
          `packed bundled runtime is missing ${dependencyManifest}`,
        );
        const installed = JSON.parse(
          await readFile(join(unpackedDirectory, 'package', dependencyManifest), 'utf8'),
        );
        assert.equal(installed.name, dependency);
        assert.equal(
          installed.version,
          packageJson.dependencies[dependency],
          `${dependency} must retain its exact declared identity in the bundled archive`,
        );
      }
      const installedTree = spawnSync('npm', ['ls', '--omit=dev', '--all', '--depth=100'], {
        cwd: join(unpackedDirectory, 'package'),
        encoding: 'utf8',
        maxBuffer: 16 * 1024 * 1024,
      });
      assert.equal(
        installedTree.status,
        0,
        [installedTree.stdout, installedTree.stderr].filter(Boolean).join('\n'),
      );
    }
    // Catalog builtin runtimes are materialized by the Host from their publisher
    // lock even when an offline consumer can use the bundled node_modules.
    const bundled = Array.isArray(bundledDependencies) && bundledDependencies.length > 0;
    const hasShrinkwrap = artifact.files.some(file => file.path === 'npm-shrinkwrap.json');
    const dependencyFreeBuiltin = !hasShrinkwrap && canOmitCatalogPublisherShrinkwrap(manifest, packageJson);
    if ((!bundled && (!staticSurfaces || runtimeDependencies) && !dependencyFreeBuiltin) || (builtin && runtimeDependencies)) {
      assert.ok(
        hasShrinkwrap,
        'packed artifact is missing npm-shrinkwrap.json',
      );
      assert.doesNotMatch(JSON.stringify(packageJson), /"workspace:/u);
      const shrinkwrap = JSON.parse(
        await readFile(join(unpackedDirectory, 'package', 'npm-shrinkwrap.json'), 'utf8'),
      );
      assertPublisherShrinkwrap(packageJson, shrinkwrap, { builtin });
    } else if (!bundled && staticSurfaces) {
      const packageJson = JSON.parse(await readFile(join(unpackedDirectory, 'package', 'package.json'), 'utf8'));
      assertStaticPackageDependencies(packageJson, contributions);
      assert.equal(manifestValidation.manifest.runtime.transport, 'builtin');
      for (const entry of contributions) {
        const bytes = await readFile(join(unpackedDirectory, 'package', entry.surface.entrypoint));
        assert.equal(entry.surface.integrity, 'sha256-' + createHash('sha256').update(bytes).digest('base64'));
      }
    } else if (dependencyFreeBuiltin) {
      assert.doesNotMatch(JSON.stringify(packageJson), /"workspace:/u);
    }

    if (typeof catalogEntry.icon !== 'string') {
      assert.ok(
        artifact.files.some((file) => file.path === catalogEntry.icon.src),
        `packed artifact is missing declared icon ${catalogEntry.icon.src}`,
      );
      const icon = await readFile(
        join(unpackedDirectory, 'package', catalogEntry.icon.src),
        'utf8',
      );
      if (catalogEntry.icon.type === 'svg') {
        assert.match(icon, /^<svg\b/);
        assert.doesNotMatch(
          icon,
          /<script\b|<foreignObject\b|\bon[a-z]+\s*=|(?:href|src)\s*=\s*["']https?:/i,
        );
      }
    }
  } finally {
    await rm(temporaryDirectory, { recursive: true, force: true });
  }

}

// Aggregate per-entry failures instead of failing fast: a stale pin surfaces
// every affected plugin in one run, so one CI cycle is enough to refresh them.
const entryFailures = [];
for (const entry of listCatalogPlugins(validation.catalog)) {
  try {
    await verifyCatalogEntry(entry);
  } catch (error) {
    entryFailures.push(`[${entry.pluginId}] ${error.message}`);
  }
}
if (entryFailures.length > 0) {
  assert.fail(
    `catalog verification failed for ${entryFailures.length} plugin(s):\n\n${entryFailures.join('\n\n---\n\n')}`,
  );
}
assert.equal(videoAnalysisChecks, 1, 'video-analysis package-owned metadata checks must run exactly once');
assert.equal(videoGenerationChecks, 1, 'video-generation package-owned metadata checks must run exactly once');
assert.equal(
  enterpriseWorkflowChecks,
  1,
  'enterprise-workflow package-owned metadata checks must run exactly once',
);
assert.equal(
  wechatVisibleReaderChecks,
  1,
  'wechat-visible-reader package-owned metadata checks must run exactly once',
);
assert.equal(weixinMpChecks, 1, 'weixin-mp package-owned metadata checks must run exactly once');
assert.equal(connectorChecks, 7, 'connector package-owned metadata checks must run exactly once');

console.log('candidate catalog validation, list/search/get, and exact packed artifact: ok');
