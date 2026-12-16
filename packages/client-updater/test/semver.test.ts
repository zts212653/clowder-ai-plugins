import assert from 'node:assert/strict';
import test from 'node:test';
import {
  compareSemver,
  highestVersion,
  isNewerVersion,
  isPrereleaseVersion,
  isSameVersion,
  isSemver,
  isWithinShellRange,
  normalizeReleaseTag,
} from '../src/semver.js';

test('accepts strict semver and rejects v-prefixed or malformed versions', () => {
  for (const value of ['1.2.3', '0.0.0', '1.2.3-beta.1', '1.2.3+build.5', '2.0.0-rc.1+sha.abc']) {
    assert.equal(isSemver(value), true, value);
  }
  for (const value of ['v1.2.3', '1.2', '01.2.3', '1.02.3', '1.2.03', '1.2.3-01', '1.2.3-', '', 'latest']) {
    assert.equal(isSemver(value), false, value);
  }
});

test('normalizes only a single optional release-tag v prefix', () => {
  assert.equal(normalizeReleaseTag('v1.2.3'), '1.2.3');
  assert.equal(normalizeReleaseTag('V1.2.3-beta.2'), '1.2.3-beta.2');
  assert.equal(normalizeReleaseTag('1.2.3'), '1.2.3');
  assert.equal(normalizeReleaseTag('release-v1.2.3'), null);
  assert.equal(normalizeReleaseTag('vv1.2.3'), null);
  assert.equal(normalizeReleaseTag(undefined), null);
});

test('orders stable, prerelease and build metadata by semver precedence', () => {
  assert.equal(compareSemver('1.2.3', '1.2.4'), -1);
  assert.equal(compareSemver('2.0.0', '1.9.9'), 1);
  assert.equal(compareSemver('1.2.3+build.1', '1.2.3+build.2'), 0);
  assert.equal(compareSemver('1.2.3-alpha', '1.2.3-alpha.1'), -1);
  assert.equal(compareSemver('1.2.3-alpha.2', '1.2.3-alpha.10'), -1);
  assert.equal(compareSemver('1.2.3-beta', '1.2.3-rc.1'), -1);
  assert.equal(compareSemver('1.2.3-rc.1', '1.2.3'), -1);
  assert.equal(compareSemver('1.2.3-alpha.1', '1.2.3-alpha.beta'), -1);
  assert.equal(compareSemver('1.2.3-alpha.beta', '1.2.3-alpha.1'), 1);
  assert.equal(compareSemver('bad', '1.2.3'), null);
});

test('detects prerelease versions for stable-channel filtering', () => {
  assert.equal(isPrereleaseVersion('1.2.3-beta.1'), true);
  assert.equal(isPrereleaseVersion('1.2.3'), false);
  assert.equal(isPrereleaseVersion('1.2.3+build.5'), false);
  assert.equal(isPrereleaseVersion('v1.2.3'), false);
});

test('compares shell compatibility inclusively and guards inverted ranges', () => {
  assert.equal(isWithinShellRange('2.0.0', '2.0.0', '2.9.9'), true);
  assert.equal(isWithinShellRange('2.9.9', '2.0.0', '2.9.9'), true);
  assert.equal(isWithinShellRange('3.0.0', '2.0.0', '2.9.9'), false);
  assert.equal(isWithinShellRange('1.9.9', '2.0.0', '2.9.9'), false);
  assert.equal(isWithinShellRange('2.5.0', '2.9.9', '2.0.0'), false);
  assert.equal(isWithinShellRange('nope', '2.0.0', '2.9.9'), false);
});

test('selects the highest valid version and compares no-downgrade candidates', () => {
  assert.equal(highestVersion(['1.2.3', '1.10.0', 'bad', '1.9.9']), '1.10.0');
  assert.equal(highestVersion(['bad']), null);
  assert.equal(isNewerVersion('1.2.3', '1.2.2'), true);
  assert.equal(isNewerVersion('1.2.3', '1.2.3'), false);
  assert.equal(isSameVersion('1.2.3+one', '1.2.3+two'), true);
});
