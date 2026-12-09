import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  resolve: {
    alias: [
      { find: '@collective/ui/styles.css', replacement: fileURLToPath(new URL('./ui/styles.css', import.meta.url)) },
      { find: '@collective/ui', replacement: fileURLToPath(new URL('./ui/index.ts', import.meta.url)) },
      { find: '@collective/contracts', replacement: fileURLToPath(new URL('./contracts.ts', import.meta.url)) },
    ],
  },
  test: { include: ['client/{src,ui}/**/*.test.{ts,tsx}'] },
});
