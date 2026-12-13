import assert from 'node:assert/strict';
import test from 'node:test';

import {
  BUNDLED_BASE_FEATURES,
  assertArchiveDestination,
  assertFeatureManifest,
  findStaleFeedbackArchives,
  resolveFeedbackVariant,
  selectBundledFeatures,
} from './bundled-feature-selection.mjs';

const SIX = [
  'genoffice-docx',
  'github-operations',
  'memory-plugin',
  'quick-phrases',
  'storage-governance',
  'paas-easter-egg',
];

test('feedback variant defaults to public and accepts only exact values', () => {
  assert.equal(resolveFeedbackVariant({}), 'public');
  assert.equal(resolveFeedbackVariant({ CLOWDER_FEEDBACK_VARIANT: 'public' }), 'public');
  assert.equal(resolveFeedbackVariant({ CLOWDER_FEEDBACK_VARIANT: 'intern' }), 'intern');
});

test('public selects seven features with feedback and without feedback-intern', () => {
  const selected = selectBundledFeatures('public');
  assert.equal(selected.length, 7);
  assert.deepEqual(selected, ['feedback', ...SIX]);
  assert.ok(!selected.includes('feedback-intern'));
  assert.equal(new Set(selected).size, selected.length);
});

test('intern selects seven features with feedback-intern and without feedback', () => {
  const selected = selectBundledFeatures('intern');
  assert.equal(selected.length, 7);
  assert.deepEqual(selected, ['feedback-intern', ...SIX]);
  assert.ok(!selected.includes('feedback'));
  assert.equal(new Set(selected).size, selected.length);
});

test('both variants share exactly the same six non-feedback features', () => {
  assert.deepEqual(BUNDLED_BASE_FEATURES, SIX);
  assert.deepEqual(selectBundledFeatures('public').slice(1), SIX);
  assert.deepEqual(selectBundledFeatures('intern').slice(1), SIX);
  assert.ok(!SIX.includes('rsi-lab-portal'));
});

test('rejects unknown, empty, and whitespace-padded variant values', () => {
  for (const value of ['', ' ', 'public ', ' intern', 'intern\n', 'PUBLIC', 'rsi']) {
    assert.throws(
      () => resolveFeedbackVariant({ CLOWDER_FEEDBACK_VARIANT: value }),
      /CLOWDER_FEEDBACK_VARIANT/,
      JSON.stringify(value),
    );
  }
});

test('rejects the wrong feedback package or manifest for the variant', () => {
  assert.doesNotThrow(() => assertFeatureManifest('public', 'feedback', { pluginId: 'official.feedback' }));
  assert.doesNotThrow(() => assertFeatureManifest('intern', 'feedback-intern', { pluginId: 'official.feedback-intern' }));
  assert.throws(
    () => assertFeatureManifest('intern', 'feedback', { pluginId: 'official.feedback' }),
    /not the intern feedback package/,
  );
  assert.throws(
    () => assertFeatureManifest('public', 'feedback', { pluginId: 'official.feedback-intern' }),
    /pluginId/,
  );
  assert.throws(
    () => assertFeatureManifest('intern', 'feedback-intern', { pluginId: 'official.feedback' }),
    /pluginId/,
  );
});

test('finds only stale archives from the other feedback variant', () => {
  const publicArchive = 'clowder-ai-feedback-0.1.1-alpha.2.tgz';
  const internArchive = 'clowder-ai-feedback-intern-0.1.0-alpha.1.tgz';
  assert.deepEqual(findStaleFeedbackArchives([publicArchive], 'intern'), [publicArchive]);
  assert.deepEqual(findStaleFeedbackArchives([internArchive], 'public'), [internArchive]);
  assert.deepEqual(findStaleFeedbackArchives([publicArchive], 'public'), []);
  assert.deepEqual(findStaleFeedbackArchives([internArchive], 'intern'), []);
  assert.deepEqual(findStaleFeedbackArchives(['feature-archives.json', 'notes.txt'], 'intern'), []);
});

test('rejects a destination holding the other variant or both feedback archives', () => {
  const publicArchive = 'clowder-ai-feedback-0.1.1-alpha.2.tgz';
  const internArchive = 'clowder-ai-feedback-intern-0.1.0-alpha.1.tgz';
  assert.throws(
    () => assertArchiveDestination([publicArchive], 'intern'),
    /empty archive directory[\s\S]*not removed/,
  );
  assert.throws(
    () => assertArchiveDestination([publicArchive, internArchive], 'public'),
    new RegExp(internArchive.replace(/\./gu, '\\.')),
  );
  assert.doesNotThrow(() => assertArchiveDestination([publicArchive], 'public'));
});
