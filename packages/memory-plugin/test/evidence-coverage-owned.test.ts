import assert from 'node:assert/strict';
import test from 'node:test';
import { fitCoveragePage, type CoverageMatrixItem } from '../dist/operations/evidence-coverage-page.js';
import { searchEvidenceCoverage } from '../dist/operations/evidence-coverage.js';

const timing = {
  budgetMs: 15_000,
  elapsedMs: 100,
  timedOut: false,
  eventLoopLagMaxMs: 0,
  abortPropagated: false,
};
const requested = {
  scope: 'docs' as const,
  mode: 'lexical' as const,
  offset: 0,
  limit: 5,
};

test('coverage advances only past delivered entries, including an oversize placeholder', () => {
  const matrix: CoverageMatrixItem[] = ['oversize', 'two', 'three'].map((anchor) => ({
    anchor,
    title: anchor,
    kind: 'thread',
    source: 'docs',
    matchType: 'direct',
  }));
  matrix[0]!.sourcePath = 'large'.repeat(8_000);
  matrix[0]!.drillDown = {
    tool: 'cat_cafe_get_message',
    params: { threadId: 't', messageId: 'm' },
    hint: 'open',
  };
  const page = fitCoveragePage('needle', requested, ['docs'], matrix, timing, []);
  const result = page.matrix[0];
  assert.match(result?.anchor ?? '', /^oversize:[a-f\d]{16}$/u);
  assert.equal(result?.representation, 'oversize-placeholder');
  assert.equal(result?.sourcePath, undefined);
  assert.deepEqual(result?.drillDown, matrix[0]?.drillDown);
  assert.equal(page.bySource.docs.count, 1);
  assert.equal(page.contract.response.serializedChars, JSON.stringify(page).length);
  assert.deepEqual(page.contract.response.drillDown, {
    tool: 'cat_cafe_search_evidence',
    params: {
      query: 'needle',
      intent: 'coverage',
      scope: 'docs',
      mode: 'lexical',
      limit: '5',
      coverage_offset: '1',
    },
  });
  const remaining = fitCoveragePage('needle', { ...requested, offset: 1 }, ['docs'], matrix, timing, []);
  assert.deepEqual(
    remaining.matrix.map(({ anchor }) => anchor),
    ['two', 'three'],
  );
  assert.equal(remaining.contract.response.hasMore, false);
});

test('coverage does not publish after caller cancellation', async () => {
  const disconnect = new AbortController();
  const request = searchEvidenceCoverage(
    'needle',
    requested,
    async (_query, _scope, _mode, _limit, _deadline, signal) => {
      disconnect.abort(new Error('HTTP connection closed'));
      assert.equal(signal.aborted, true);
      return {
        seeds: [],
        meta: { degraded: false },
        async retain() {
          return false;
        },
      };
    },
    { signal: disconnect.signal, async assertCurrent() {} },
  );
  await assert.rejects(request, /HTTP connection closed/);
});
