import type { ExtractedReflectionDelta } from '@clowder-ai/plugin-memory-contract/governance';

export const REFLECTION_DAILY_BUDGET = 5;

type Role = 'user' | 'assistant';
type Entry = {
  role: Role | 'system';
  content: string;
  sourceRef: ExtractedReflectionDelta['sourceRef'];
};

const signals: readonly {
  kind: ExtractedReflectionDelta['kind'];
  ownerOnly?: true;
  match: RegExp;
  exclude?: RegExp;
  reason: string;
}[] = [
  {
    kind: 'correction',
    ownerOnly: true,
    match: /不同意|不想要|不直接|不应该|不该|不能|不是这样|别再|禁止|才对|我不理解|自相矛盾/,
    reason: 'The owner explicitly corrected a behavior or contract.',
  },
  {
    kind: 'decision',
    match: /我同意|同意(?:呀|了|这个)?|决定|确定(?:了)?|选择|采用|拍板|定了|批准/,
    exclude: /(?:不|没|未|尚未)[^。！？?!]{0,4}(?:同意|决定|确定|选择|采用|拍板|批准)/,
    reason: 'The utterance explicitly records agreement or a selected course.',
  },
  {
    kind: 'identity_relationship',
    ownerOnly: true,
    match: /以后(?:请)?叫我|称呼(?:改成|更新为)|我们(?:已经|现在)是(?:伴侣|家人|未婚)|关系(?:变成|更新为)/,
    reason: 'The owner explicitly changed a stable identity or relationship fact.',
  },
  {
    kind: 'open_loop',
    match:
      /如何(?:开始|继续|完成)|怎么(?:开始|继续|完成)|哪些[^。！？?!]{0,32}(?:没做|未做)|下一步|待(?:确认|完成|验证)|还没|未完成|依赖|打算如何|需要[^。！？?!]{0,40}推动/,
    reason: 'The utterance names a concrete unresolved dependency or next result.',
  },
  {
    kind: 'desire_cue',
    match: /想要|我惦记|一直惦记|期待(?:你们|猫|我).{0,24}开口|很想(?:拥有|试试|看看)/,
    exclude: /(?:不|没|未|并不|不再|不是)[^。！？?!]{0,6}(?:想要|很想(?:拥有|试试|看看))/,
    reason: 'The utterance contains a desire worth revisiting in the cat private loop.',
  },
];

/** Apply the existing F271 public heuristics to one admitted published message. */
export function extractPublicReflection(input: Entry & { role: Role }): ExtractedReflectionDelta[] {
  return extractEntry(input);
}

/** Extract one admitted session in original transcript order before applying the shared budget. */
export function extractTranscriptReflection(entries: readonly Entry[], catId: string): ExtractedReflectionDelta[] {
  const seen = new Set<string>();
  const outputs: ExtractedReflectionDelta[] = [];
  for (const entry of entries) {
    for (const output of extractEntry(entry, catId)) {
      const key = output.kind + '\0' + output.normalizedClaim;
      if (seen.has(key)) continue;
      seen.add(key);
      outputs.push(output);
      if (outputs.length === REFLECTION_DAILY_BUDGET) return outputs;
    }
  }
  return outputs;
}

function extractEntry({ role, content, sourceRef }: Entry, catId?: string): ExtractedReflectionDelta[] {
  if (role === 'system' || !sourceRef.threadId.trim() ||
    (!sourceRef.messageId?.trim() &&
      (!sourceRef.sessionId?.trim() || !Number.isInteger(sourceRef.eventNo) || (sourceRef.eventNo ?? -1) < 0)))
    return [];
  const text = content.trimStart();
  if (
    text.startsWith('[tool') ||
    text.startsWith('<tool') ||
    text.startsWith('{"tool_') ||
    text.includes('tool_result (completed)')
  )
    return [];
  const segments = content
    .split(/[。！？?!\n]+/u)
    .map((segment) =>
      segment
        .normalize('NFKC')
        .replace(/\s+/gu, ' ')
        .replace(/^[\s#>*_-]+/u, '')
        .replace(/[\s,，;；:：]+$/u, '')
        .trim()
        .slice(0, 240),
    )
    .filter((segment) => segment.length >= 6);
  return signals.flatMap<ExtractedReflectionDelta>(({ kind, ownerOnly, match, exclude, reason }) => {
    if (ownerOnly && role !== 'user') return [];
    if (kind === 'desire_cue' && !catId) return [];
    const normalizedClaim = segments.find((segment) => match.test(segment) && !exclude?.test(segment));
    if (!normalizedClaim) return [];
    const delta = { kind, normalizedClaim, reason, sourceRef };
    return kind === 'desire_cue'
      ? [{ ...delta, destination: 'f255_private_cue', targetCatId: catId }]
      : [{ ...delta, destination: 'public_evidence' }];
  });
}
