import assert from 'node:assert/strict';
import test from 'node:test';
import {
  type PerspectiveFederatedSourcePort,
  perspectiveSearchInputSchema,
} from '@clowder-ai/plugin-memory-contract/library';
import { PerspectiveRunner } from '../src/governance/PerspectiveRunner.js';
import type { PerspectivePlan } from '../src/governance/perspective-types.js';
import { createFederatedPerspectiveAdapters } from '../src/perspectives/federated-adapters.js';

const plan: PerspectivePlan = {
  schemaVersion: 1,
  id: 'F209/federated',
  title: 'Federated reference lookup',
  featureIds: ['F209'],
  ownerCatId: 'plan-owner',
  intent: 'Find the evidence',
  outputPolicy: { storesResults: false, returnsConclusion: false, requiresAnchors: true },
  steps: [
    { type: 'search_evidence', id: 'federate', query: 'case history', scope: 'docs', mode: 'hybrid', depth: 'raw',
      limit: 3, dimension: 'collection', collections: ['global:methods', 'world:public'], explain: true },
    { type: 'open_anchor', id: 'open-search', source: 'previous_step', selector: 'top', maxOpen: 1 },
    { type: 'graph_resolve', id: 'resolve', anchor: 'shared' },
    { type: 'open_anchor', id: 'open-graph', source: 'previous_step', selector: 'top', maxOpen: 2 },
  ],
};

test('federated Perspectives preserves ordered stages, ranking, canonical read references, and collection file reopen', async () => {
  const provenance = { kind: 'profile', layer: 'corpus', expectedRevision: 'sha256:' + 'a'.repeat(64) } as const;
  const calls: string[] = [];
  const source: PerspectiveFederatedSourcePort = {
    async searchPerspective(input) {
      const request = perspectiveSearchInputSchema.parse(input);
      assert.deepEqual(request, {
        planId: plan.id,
        query: 'case history',
        options: { scope: 'docs', mode: 'hybrid', depth: 'raw', limit: 3, dimension: 'collection',
          collections: ['global:methods', 'world:public'], explain: true },
      });
      calls.push('search');
      return {
        items: [{ anchor: 'global', title: 'Global useful result', readRef: provenance },
          { anchor: 'world', title: 'Second candidate', summary: 'fixture summary' }],
        meta: { degraded: true, degradeReason: 'raw_lexical_only', effectiveMode: 'lexical' },
      };
    },
    async resolvePerspectiveGraph(input) {
      assert.deepEqual(input, { planId: plan.id, anchor: 'shared' });
      calls.push('graph');
      return {
        status: 'candidates',
        candidates: [
          { anchor: 'external', title: 'Collection doc', sourcePath: 'reports\\Fifty percent.md', collectionId: 'world:public' },
          { anchor: 'legacy-anchor' },
        ],
      };
    },
  };
  const runner = new PerspectiveRunner(createFederatedPerspectiveAdapters(source, plan.id, async () => {}));
  const run = await runner.run(plan, { actorCatId: 'actual-caller' });
  assert.equal(run.actorCatId, 'actual-caller');
  assert.deepEqual(calls, ['search', 'graph']);
  assert.deepEqual(run.steps.map((step) => [step.id, step.status, step.hitCount ?? step.openedCount]), [
    ['federate', 'ok', 2], ['open-search', 'ok', 1], ['resolve', 'ok', 2], ['open-graph', 'ok', 2],
  ]);
  assert.equal(run.steps[0].degradeReason, 'raw_lexical_only');
  assert.equal(run.steps[0].effectiveMode, 'lexical');
  assert.deepEqual(run.candidateAnchors.map((item) => [item.anchor, item.sourceStepId, item.rank]), [
    ['global', 'federate', 1], ['world', 'federate', 2], ['external', 'resolve', 1], ['legacy-anchor', 'resolve', 2],
  ]);
  assert.equal(run.candidateAnchors[2].drillDown?.params.path, 'cat-cafe://collection/world%3Apublic/reports/Fifty%20percent.md');
  assert.deepEqual(run.candidateAnchors[3].drillDown?.params, { query: 'legacy-anchor', continueGroup: 'graph', graphDepth: '1' });
  assert.deepEqual(run.openedAnchors.map(({ tool, status, sourceStepId, readRef }) => ({ tool, status, sourceStepId, readRef })), [
    { tool: 'cat_cafe_read_memory', status: 'route_identified', sourceStepId: 'federate', readRef: provenance },
    { tool: 'cat_cafe_read_file_slice', status: 'route_identified', sourceStepId: 'resolve', readRef: undefined },
    { tool: 'cat_cafe_search_evidence', status: 'route_identified', sourceStepId: 'resolve', readRef: undefined },
  ]);
});

test('exact graph opens its original canonical cue pointer and absent graph dependency follows legacy step warning', async () => {
  const readRef = { kind: 'cue', handle: 'canonical-cue', window: { offset: 4, query: undefined } } as const;
  const graphOnly: PerspectivePlan = { ...plan, steps: plan.steps.slice(2) };
  const source: PerspectiveFederatedSourcePort = {
    async searchPerspective() { throw new Error('Unexpected search'); },
    async resolvePerspectiveGraph() { return { status: 'graph', anchor: 'docs/current.md', readRef }; },
  };
  const runner = new PerspectiveRunner(createFederatedPerspectiveAdapters(source, plan.id, async () => {}));
  const result = await runner.run(graphOnly, { actorCatId: 'cat' });
  assert.deepEqual(result.openedAnchors[0].readRef, readRef);
  assert.equal(result.openedAnchors[0].tool, 'cat_cafe_read_memory');
  const noGraph = new PerspectiveRunner(createFederatedPerspectiveAdapters({
    searchPerspective: source.searchPerspective,
  }, plan.id, async () => {}));
  const missing = await noGraph.run(graphOnly, { actorCatId: 'cat' });
  assert.deepEqual(missing.warnings.map(({ code }) => code), ['graph_resolve_unavailable']);
  assert.deepEqual(missing.openedAnchors, []);
});

test('Perspective source contract rejects wider search authority and stale projection delivery', async () => {
  assert.equal(perspectiveSearchInputSchema.safeParse({
    planId: plan.id, query: 'lookup', options: { authorizedCollections: ['world:restricted'] },
  }).success, false);
  assert.equal(perspectiveSearchInputSchema.safeParse({
    planId: plan.id, query: 'lookup', options: { limit: 21 },
  }).success, false);
  let current = true;
  const adapters = createFederatedPerspectiveAdapters({
    async searchPerspective() {
      current = false;
      return { items: [{ anchor: 'old', title: 'stale' }], meta: { degraded: false } };
    },
  }, plan.id, async () => {
    if (!current) throw new Error('plan is no longer current');
  });
  await assert.rejects(adapters.searchEvidence('lookup', {}), /plan is no longer current/);
});
