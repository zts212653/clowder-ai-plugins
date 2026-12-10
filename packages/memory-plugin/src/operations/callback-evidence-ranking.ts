import type Database from 'better-sqlite3';
import type { F163Authority } from '../governance/f163-types.js';
import { computeConsumptionPrior, KIND_HALF_LIVES } from './consumption-prior.js';
import type { ShadowRank } from './recall-shadow-store.js';

type RankCandidate = { anchor: string; kind: string; authority?: string | null; updated_at?: string | null };

export function rankCallbackConsumption<T extends RankCandidate>(
  db: Database.Database,
  selected: T[],
  protectedAnchors: ReadonlySet<string>,
): { live: T[]; shadow?: ShadowRank } {
  const mode = process.env.F200_CONSUMPTION_RERANK;
  if ((mode !== 'on' && mode !== 'shadow') || selected.length < 2) return { live: selected };
  const rank = (rows: T[]) => rows.map(({ anchor }, shadowRank) => ({ anchor, shadowRank }));
  const protectedRows = selected.filter((row) => protectedAnchors.has(row.anchor));
  const movable = selected.filter((row) => !protectedAnchors.has(row.anchor));
  if (movable.length < 2) {
    const live = mode === 'on' && protectedRows.length ? protectedRows : selected;
    return { live, shadow: rank(live) };
  }
  try {
    const placeholders = movable.map(() => '?').join(', ');
    const metrics = new Map(
      (
        db
          .prepare(`
      SELECT d.anchor, d.first_indexed_at, m.consumed_count_30d, m.exposure_count_30d, m.dormancy_days
      FROM evidence_docs d LEFT JOIN anchor_recall_metrics m ON d.anchor = m.anchor
      WHERE d.anchor IN (${placeholders})
    `)
          .all(...movable.map((row) => row.anchor)) as Array<{
          anchor: string;
          first_indexed_at: number | null;
          consumed_count_30d: number | null;
          exposure_count_30d: number | null;
          dormancy_days: number | null;
        }>
      ).map((row) => [row.anchor, row]),
    );
    const means = Object.fromEntries(
      (
        db.prepare('SELECT doc_kind, mean_ctr FROM global_ctr_baseline').all() as Array<{
          doc_kind: string;
          mean_ctr: number;
        }>
      ).map((row) => [row.doc_kind, row.mean_ctr]),
    );
    const now = Date.now();
    const pinned = new Map<number, T>();
    const scored = movable
      .flatMap((row, index) => {
        const observed = metrics.get(row.anchor);
        const prior = computeConsumptionPrior(
          {
            consumedCount30d: observed?.consumed_count_30d ?? 0,
            exposureCount30d: observed?.exposure_count_30d ?? 0,
            daysSinceLastConsumed: observed?.dormancy_days ?? null,
            docKind: row.kind,
            authority: (row.authority ?? 'observed') as F163Authority,
            firstIndexedAt: observed?.first_indexed_at ?? 0,
          },
          means,
        );
        if (prior.branch === 'constitutional') {
          pinned.set(index, row);
          return [];
        }
        const halfLife = row.kind in KIND_HALF_LIVES ? KIND_HALF_LIVES[row.kind] : 45;
        const ageDays = row.updated_at ? (now - new Date(row.updated_at).getTime()) / 86_400_000 : 365;
        const decay = halfLife == null ? 1 : halfLife / (halfLife + ageDays);
        return [
          {
            row,
            score: 1 / (index + 60) + 0.15 * prior.prior + 0.1 * (decay - 0.5),
          },
        ];
      })
      .sort((left, right) => right.score - left.score);
    const next = scored.map(({ row }) => row).values();
    const reranked = [...protectedRows, ...movable.map((row, index) => pinned.get(index) ?? next.next().value ?? row)];
    return mode === 'on' ? { live: reranked, shadow: rank(selected) } : { live: selected, shadow: rank(reranked) };
  } catch {
    // Preserve legacy fail-open ranking while diagnostic observations are unavailable.
    return { live: selected };
  }
}
