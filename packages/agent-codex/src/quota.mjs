const windowDefinitions = [
  {
    field: 'primary_window',
    label: '5小时使用限额',
    id: 'codex-main',
    percentHeader: 'x-codex-primary-used-percent',
    resetHeader: 'x-codex-primary-reset-at',
  },
  {
    field: 'secondary_window',
    label: '每周使用限额',
    id: 'codex-main',
    percentHeader: 'x-codex-secondary-used-percent',
    resetHeader: 'x-codex-secondary-reset-at',
  },
  {
    field: 'spark_primary',
    label: 'GPT-5.3-Codex-Spark 5小时使用限额',
    id: 'codex-spark',
    prefix: 'GPT-5.3-Codex-Spark ',
  },
  {
    field: 'spark_secondary',
    label: 'GPT-5.3-Codex-Spark 每周使用限额',
    id: 'codex-spark',
    prefix: 'GPT-5.3-Codex-Spark ',
  },
  { field: 'code_review', label: '代码审查', id: 'codex-review' },
];

function headerNumber(headers, name) {
  const value = headers?.[name];
  return typeof value === 'string' && value.trim() ? Number(value) : undefined;
}

function resetTime(body, header) {
  const value = body ?? (typeof header === 'string' && /^\d+$/.test(header.trim()) ? Number(header) : undefined);
  const time =
    typeof value === 'number' ? (value < 10_000_000_000 ? value * 1000 : value) : Date.parse(value);
  const date = new Date(time);
  return Number.isFinite(date.getTime()) ? date.toISOString() : undefined;
}

function labelFor(window, { label, prefix = '' }) {
  if (typeof window?.label === 'string' && window.label.trim()) return window.label.trim().slice(0, 200);
  const seconds = window?.limit_window_seconds;
  if (!Number.isFinite(seconds) || seconds <= 0) return label;
  if (seconds === 7 * 86400) return prefix + '每周使用限额';
  if (seconds % 86400 === 0) return prefix + seconds / 86400 + '天使用限额';
  if (seconds % 3600 === 0) return prefix + seconds / 3600 + '小时使用限额';
  return label;
}

const ratio = (percent) => Math.max(0, Math.min(100, percent)) / 100;

export function parseCodexQuota({ observedAt, usage, headers }) {
  const windows = windowDefinitions.flatMap((definition) => {
    const window = usage?.rate_limit?.[definition.field];
    const provided = Number.isFinite(window?.used_percent);
    const percent = provided ? window.used_percent : headerNumber(headers, definition.percentHeader);
    if (!Number.isFinite(percent)) return [];
    const resetsAt = resetTime(provided ? window.reset_at : undefined, headers?.[definition.resetHeader]);
    return [
      {
        id: definition.id,
        label: provided ? labelFor(window, definition) : definition.label,
        unit: 'ratio',
        used: ratio(percent),
        ...(resetsAt ? { resetsAt } : {}),
      },
    ];
  });
  const credits = Number.isFinite(usage?.credits_balance)
    ? usage.credits_balance
    : headerNumber(headers, 'x-codex-credits-balance');
  if (Number.isFinite(credits)) {
    windows.push({ id: 'codex-overflow', label: '溢出额度', unit: 'ratio', used: 1 - ratio(credits) });
  }
  if (windows.length === 0) throw new Error('quota_unavailable');
  return { source: 'provider-response', observedAt, windows };
}
