/** Project the selectable metadata reported by `codex debug models`. */
export function parseCodexModelCatalog(raw) {
  const rows = Array.isArray(raw?.models) ? raw.models : [];
  const models = rows.flatMap((row) => {
    if (row?.visibility !== 'list' || typeof row.slug !== 'string' || !row.slug) return [];
    const levels = Array.isArray(row.supported_reasoning_levels) ? row.supported_reasoning_levels : [];
    const efforts = levels.flatMap((level) =>
      typeof level?.effort === 'string'
        ? [
            {
              value: level.effort,
              label: level.effort,
              ...(typeof level.description === 'string' ? { description: level.description } : {}),
            },
          ]
        : [],
    );
    return [
      {
        value: row.slug,
        label: typeof row.display_name === 'string' ? row.display_name : row.slug,
        ...(typeof row.description === 'string' ? { description: row.description } : {}),
        ...(efforts.length ? { efforts } : {}),
      },
    ];
  });
  return { status: models.length ? 'live' : 'unavailable', models };
}
