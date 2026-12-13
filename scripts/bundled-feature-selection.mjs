import assert from 'node:assert/strict';

// Pure selection rules for the two bundled feedback variants. Keeping the
// decision here lets the packer and its tests share one source of truth without
// invoking npm, tar, or any Windows-specific packing step.
export const BUNDLED_BASE_FEATURES = Object.freeze([
  'genoffice-docx',
  'github-operations',
  'memory-plugin',
  'quick-phrases',
  'storage-governance',
  'paas-easter-egg',
]);

export const FEEDBACK_VARIANTS = Object.freeze({
  public: Object.freeze({
    packageName: 'feedback',
    npmName: '@clowder-ai/feedback',
    pluginId: 'official.feedback',
  }),
  intern: Object.freeze({
    packageName: 'feedback-intern',
    npmName: '@clowder-ai/feedback-intern',
    pluginId: 'official.feedback-intern',
  }),
});

function feedbackVariant(variant) {
  assert.ok(Object.hasOwn(FEEDBACK_VARIANTS, variant), `Unknown feedback variant: ${JSON.stringify(variant)}`);
  const feedback = FEEDBACK_VARIANTS[variant];
  return feedback;
}

function archivePrefix(npmName) {
  return npmName.replace(/^@/u, '').replace('/', '-') + '-';
}

export function resolveFeedbackVariant(environment = process.env) {
  const value = environment.CLOWDER_FEEDBACK_VARIANT;
  if (value === undefined) return 'public';
  assert.ok(
    value === 'public' || value === 'intern',
    `CLOWDER_FEEDBACK_VARIANT must be exactly "public" or "intern", got ${JSON.stringify(value)}`,
  );
  return value;
}

export function selectBundledFeatures(variant) {
  const feedback = feedbackVariant(variant);
  const selected = [feedback.packageName, ...BUNDLED_BASE_FEATURES];
  assert.equal(new Set(selected).size, selected.length, 'Bundled feature selection contains duplicates');
  return Object.freeze(selected);
}

export function assertFeatureManifest(variant, packageName, manifest) {
  const feedback = feedbackVariant(variant);
  const feedbackPackages = Object.values(FEEDBACK_VARIANTS).map((entry) => entry.packageName);
  if (!feedbackPackages.includes(packageName)) {
    assert.ok(!Object.values(FEEDBACK_VARIANTS).some((entry) => entry.pluginId === manifest.pluginId),
      `unexpected feedback manifest in ${packageName}`);
    assert.notEqual(manifest.pluginId, 'official.rsi-lab-portal', 'RSI is not a bundled feature');
    return;
  }
  assert.equal(packageName, feedback.packageName,
    `packed ${packageName} is not the ${variant} feedback package`);
  assert.equal(manifest?.pluginId, feedback.pluginId,
    `${packageName} manifest pluginId does not match the ${variant} feedback variant`);
}

export function findStaleFeedbackArchives(entries, variant) {
  const feedback = feedbackVariant(variant);
  const selectedPrefix = archivePrefix(feedback.npmName);
  const otherVariant = variant === 'public' ? 'intern' : 'public';
  const otherPrefix = archivePrefix(FEEDBACK_VARIANTS[otherVariant].npmName);
  // The public prefix is a prefix of the intern prefix, so exclude the selected
  // name only when it is the more specific one.
  const otherIsMoreSpecific = otherPrefix.length > selectedPrefix.length &&
    otherPrefix.startsWith(selectedPrefix);
  return entries
    .filter((name) => typeof name === 'string' && name.endsWith('.tgz'))
    .filter((name) => name.startsWith(otherPrefix) &&
      (otherIsMoreSpecific || !name.startsWith(selectedPrefix)))
    .sort();
}

export function assertArchiveDestination(entries, variant) {
  const stale = findStaleFeedbackArchives(entries, variant);
  if (stale.length === 0) return;
  throw new Error(
    `Archive directory contains the other feedback variant: ${stale.join(', ')}. ` +
      `Use an empty archive directory for CLOWDER_FEEDBACK_VARIANT=${variant}; existing files were not removed.`,
  );
}
