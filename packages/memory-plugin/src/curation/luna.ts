import type { CurationRuntimeSource } from './history-source.js';
import { createHash } from 'node:crypto';
import type {
  CurationMessageFrame,
  CurationNativeUsage,
} from '@clowder-ai/plugin-memory-contract/curation';
import type { MemoryIndexSummaryCommit } from '@clowder-ai/plugin-memory-contract/maintenance';
import type { openMemoryStorage } from '../open-memory-storage.js';
import { LUNA_CURATION_PROMPT, LUNA_CURATION_PROMPT_VERSION } from './luna-curation-prompt.js';
import { curationSourceIdResolver } from './curation-source-ids.js';

export { LUNA_CURATION_PROMPT_VERSION };

const BATCH_CHARS = 80_000;
type Database = Awaited<ReturnType<typeof openMemoryStorage>>['db'];
type SummaryCommit = MemoryIndexSummaryCommit['input'];
type Session = { sessionId: string | null; providerIdentity: string; summaryRevision: string };

const revision = (text: string | null) => createHash('sha256').update(text ?? '').digest('hex');

/** Only canonical same-thread coordinates can authorize retained previous facts. */
export function overviewSourceIds(summary: string | null, threadId: string): string[] {
  const ids = new Set<string>();
  for (const coordinate of (summary ?? '').matchAll(/(?:来源：|，)([^#\s（）]+)#([^，\s（）]+)/gu)) {
    if (coordinate[1] === threadId) ids.add(coordinate[2]);
  }
  return [...ids];
}

export function prepareCurationFrames(messages: readonly CurationMessageFrame[]) {
  const contents: string[] = [];
  let length = 0;
  for (const message of messages) {
    const content = [message.heading, ...message.parts.map(({ heading, text }) => heading + '\n' + text)].join('\n');
    if (contents.length && length + content.length + 2 > BATCH_CHARS) break;
    contents.push(content);
    length += content.length + 2;
    if (length > BATCH_CHARS) break;
  }
  const content = contents.join('\n\n');
  if (content.length <= BATCH_CHARS) return { count: contents.length, fragments: [content] };

  const first = messages[0];
  const fragments: string[] = [];
  let current = '';
  for (const { heading, text } of first.parts) {
    const room = Math.max(2, BATCH_CHARS - heading.length - 2);
    for (let start = 0; start === 0 || start < text.length;) {
      let end = Math.min(start + room, text.length);
      if (end < text.length && /[\uD800-\uDBFF]/.test(text[end - 1])) end--;
      const piece = heading + '\n' + text.slice(start, end) + '\n';
      if (current && current.length + piece.length > BATCH_CHARS) {
        fragments.push(current);
        current = '';
      }
      current += piece;
      if (end === text.length) break;
      start = end;
    }
  }
  if (current) fragments.push(current);
  return {
    count: 1,
    fragments: fragments.map((fragment, index) =>
      first.heading + '\n[Fragment ' + (index + 1) + '/' + fragments.length + ']\n' + fragment),
  };
}

function parseCuration(text: string, threadId: string, allowed: ReadonlySet<string>) {
  const resolveId = curationSourceIdResolver(allowed);
  const lines = text.trim().split('\n').map((line) => line.trim()).filter(Boolean);
  while (lines.at(-1)?.match(/^\[[^\]\n]+\/[^\]\n]+🐾\]$/u)) lines.pop();
  const directoryLine = lines.find((line) => line.startsWith('# '))?.slice(2).trim() ?? '';
  const claims = lines.filter((line) => !line.startsWith('#'));
  if (!claims.length) return null;
  const projected: string[] = [];
  for (const line of claims) {
    const suffix = line.match(/\s*\[sources:\s*([^\]]+)\]\s*$/i);
    if (!suffix) return null;
    const ids = [...new Set(suffix[1].split(',').map(resolveId))];
    if (!ids.length || ids.some((id) => id === null || !allowed.has(id))) return null;
    projected.push(line.slice(0, suffix.index).trim() + ' （来源：' + ids.map((id) => threadId + '#' + id).join('，') + '）');
  }
  return { summary: projected.join('\n'), directoryLine: directoryLine.slice(0, 300) };
}

export async function generateLunaOverview(options: {
  db: Database;
  owner: string;
  source: Pick<CurationRuntimeSource, 'resolveProvider' | 'hasReadableSource' | 'invokeNative'>;
  curatorCatId: string;
  threadId: string;
  previousSummary: string | null;
  messages: readonly CurationMessageFrame[];
  takeSession: () => Promise<Session | null>;
  now: () => number;
  reportUsage: (attempt: { usage: CurationNativeUsage; messageCount: number; elapsedMs: number }) => void;
  signal?: AbortSignal;
}): Promise<{
  summary: string;
  modelId: string;
  segment: SummaryCommit['segments'][number];
  curationState: NonNullable<SummaryCommit['curationState']>;
} | null> {
  const { db, owner, source, curatorCatId, threadId, previousSummary, messages, signal } = options;
  const started = options.now();
  const prepared = prepareCurationFrames(messages);
  const batch = messages.slice(0, prepared.count);
  const usage: { -readonly [Key in keyof CurationNativeUsage]: CurationNativeUsage[Key] } = {};
  try {
    const provider = await source.resolveProvider({ threadId, curatorCatId });
    const { identity: providerIdentity } = provider;
    const identity = JSON.stringify([LUNA_CURATION_PROMPT_VERSION, providerIdentity]);
    let modelId = provider.modelId;
    const readable = (messageId: string) => source.hasReadableSource({ threadId, messageId });
    if (!(await Promise.all(batch.map((message) => readable(message.id)))).every(Boolean)) return null;
    const previous = await options.takeSession();
    const canonical = previousSummary && (
      (previous?.providerIdentity !== 'initializing' && previous?.summaryRevision === revision(previousSummary)) ||
      db.prepare(
        "SELECT 1 FROM summary_segments WHERE thread_id=? AND summary=? AND prompt_version IN ('f321-luna-v1','f321-luna-overview-v2','f321-luna-overview-v3') LIMIT 1",
      ).get(threadId, previousSummary)
    );
    const oldIds = canonical ? overviewSourceIds(previousSummary, threadId) : [];
    const oldChecks = await Promise.all(oldIds.map(readable));
    const validOld = new Set(oldIds.filter((_, index) => oldChecks[index]));
    const sourcesChanged = validOld.size !== oldIds.length;
    const allowed = new Set([...validOld, ...batch.map((message) => message.id)]);
    let legacyIdentity: string | undefined;
    if (LUNA_CURATION_PROMPT_VERSION === 'f321-luna-overview-v3') {
      const prefix = 'codex-read-only:';
      if (providerIdentity.startsWith(prefix)) {
        // The Host issued these coordinates from the admitted carrier, account and workspace.
        const [cat, model, account, cwd] = JSON.parse(providerIdentity.slice(prefix.length)) as readonly string[];
        legacyIdentity = [cat, model, account, LUNA_CURATION_PROMPT_VERSION, cwd].join(':');
      } else {
        legacyIdentity = providerIdentity;
      }
    }
    let sessionId = !sourcesChanged && previous &&
      (previous.providerIdentity === identity || previous.providerIdentity === legacyIdentity) &&
      previous.summaryRevision === revision(previousSummary) ? previous.sessionId ?? undefined : undefined;
    const oldSummary = previousSummary && oldIds.length
      ? sourcesChanged ? previousSummary.split('\n').filter(
        (line) => overviewSourceIds(line, threadId).every((id) => allowed.has(id)),
      ).join('\n') : previousSummary
      : null;
    let current = oldSummary;
    let directoryLine = '';
    const header = [
      'Summarize the following thread messages.',
      oldSummary ? '## Previous Summary (derived context only)\n' + oldSummary : '',
      '## Messages',
    ].join('\n\n');
    let usageStarted = false;
    for (const [index, fragment] of prepared.fragments.entries()) {
      signal?.throwIfAborted();
      const carry = index > 0 && current
        ? '\n\nCurrent overview from earlier fragments (retain valid facts):\n' + current : '';
      const request = {
        threadId,
        curatorCatId,
        providerIdentity,
        prompt: header + '\n' + fragment + carry + '\n\nAllowed source IDs: ' + [...allowed].join(', '),
        instructions: LUNA_CURATION_PROMPT,
      };
      let response = await source.invokeNative({ ...request, ...(sessionId ? { sessionId } : {}) });
      addUsage(response.usage);
      if (!response.success && sessionId && !signal?.aborted) {
        response = await source.invokeNative(request);
        addUsage(response.usage);
      }
      signal?.throwIfAborted();
      if (!response.success) return null;
      const parsed = parseCuration(response.text, threadId, allowed);
      if (!parsed) return null;
      current = parsed.summary;
      directoryLine = parsed.directoryLine;
      modelId = response.modelId;
      sessionId = response.sessionId;
    }
    if (!current || !(await Promise.all(overviewSourceIds(current, threadId).map(readable))).every(Boolean)) return null;
    return {
      summary: current,
      modelId,
      segment: {
        summary: current,
        topicKey: 'thread-overview',
        topicLabel: directoryLine || '线程概况',
        boundaryReason: 'current narrative overview',
        boundaryConfidence: 'high',
        fromMessageId: batch[0].id,
        toMessageId: batch.at(-1)!.id,
        messageCount: batch.length,
      },
      curationState: {
        ownerUserId: owner,
        sessionId: sessionId ?? null,
        providerIdentity: identity,
        summaryRevision: revision(current),
        directoryLine,
      },
    };

    function addUsage(measured?: CurationNativeUsage) {
      const totals = {
        ...measured,
        totalTokens: measured?.totalTokens ??
          (measured?.inputTokens !== undefined && measured.outputTokens !== undefined
            ? measured.inputTokens + measured.outputTokens : undefined),
      };
      for (const key of ['inputTokens', 'outputTokens', 'cacheReadTokens', 'totalTokens'] as const) {
        if (!usageStarted) usage[key] = totals[key];
        else if (usage[key] !== undefined && totals[key] !== undefined) usage[key] += totals[key];
        else delete usage[key];
      }
      usageStarted = true;
    }
  } catch {
    return null;
  } finally {
    options.reportUsage({ usage, messageCount: batch.length, elapsedMs: options.now() - started });
  }
}
