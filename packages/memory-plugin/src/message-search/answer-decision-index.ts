import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { type DecisionSourceFact, decisionSourceKey, parseDecisionLedger } from './answer-decision-ledger.js';

const exec = promisify(execFile);

/** Read only pinned declared decisions for already admitted, exact coordinates. */
const unavailable = () => ({ status: 'unavailable' as const, facts: new Map<string, DecisionSourceFact[]>() });

export async function readAnswerDecisionIndex(
  root: string | undefined,
  rows: readonly { threadId: string; messageId: string }[],
  context: {
    signal?: AbortSignal;
    deadlineAt?: number;
  } = {},
): Promise<{ status: 'ready' | 'unavailable'; revision?: string; facts: Map<string, DecisionSourceFact[]> }> {
  const ids = [
    ...new Set(rows.filter((row) => /^\d{13,17}-\d{6}-[a-f0-9]{8}$/.test(row.messageId)).map((row) => row.messageId)),
  ];
  if (!ids.length) return { status: 'ready', facts: new Map() };
  if (!root) return unavailable();
  const deadline = Math.min(context.deadlineAt ?? Infinity, Date.now() + 750);
  const git = async (args: string[]) => {
    const remaining = deadline - Date.now();
    if (remaining < 25) throw new Error('Decision source lookup budget exhausted');
    const { stdout } = await exec('git', args, {
      cwd: root,
      timeout: remaining,
      maxBuffer: 4 * 1024 * 1024,
      signal: context.signal,
      windowsHide: true,
    });
    return stdout;
  };
  try {
    const revision = (await git(['rev-parse', '--verify', 'origin/main^{commit}'])).trim();
    let names: string;
    try {
      names = await git([
        'grep',
        '-l',
        '-z',
        '-F',
        ...ids.flatMap((id) => ['-e', id]),
        revision,
        '--',
        'docs/features',
      ]);
    } catch (error) {
      if ((error as { code?: unknown }).code === 1) return { status: 'ready', revision, facts: new Map() };
      throw error;
    }
    const files = names
      .split('\0')
      .filter(Boolean)
      .map((name) => name.slice(revision.length + 1));
    if (files.length > 32 || files.some((file) => !/^docs\/features\/F\d{3}[^/]*\.md$/.test(file)))
      return unavailable();
    const wanted = new Set(rows.map(decisionSourceKey));
    const facts = new Map<string, DecisionSourceFact[]>();
    for (const path of files) {
      for (const record of parseDecisionLedger(await git(['show', `${revision}:${path}`]), path, revision)) {
        const key = decisionSourceKey(record);
        if (!wanted.has(key)) continue;
        const prior = facts.get(key) ?? [];
        if (!prior.some((fact) => JSON.stringify(fact) === JSON.stringify(record.fact))) prior.push(record.fact);
        facts.set(key, prior);
      }
    }
    if (JSON.stringify([...facts]).length > 24_000) return unavailable();
    return { status: 'ready', revision, facts };
  } catch {
    return unavailable();
  }
}
