import { test } from 'node:test'
import { checkPlugin } from '../../../scripts/tier1/manifest.mjs'

test('quick-phrases · Manifest v2, collection and offline bundle', () => {
  checkPlugin(import.meta.url, 'quick-phrases', 'composer_toolbar')
})
