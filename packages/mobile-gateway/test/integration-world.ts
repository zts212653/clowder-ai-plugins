// The made-up household the end-to-end test runs against: a fake Cat Café with lead and pinned
// conversations, a group, a running child, the host's stars and what waits for the owner.
// Everything here is made up: the repository is public.
import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createMobileGatewayPlugin } from '../src/index.ts';
import { hostStar, startFakeUpstream, type FakeState } from './fake-upstream.ts';
import { memoryStorage, silentLog } from './helpers.ts';

export const MIN = 60_000;
export const DAY = 24 * 60 * MIN;
export const now = Date.now();
// Lead conversations carry the owner's 「指挥」 label, pinned ones 「首页」; titles are only names.
// Home is the host's ranking (the fake's constellation below).
export const HOME = 'lbl_demo_home';
export const LEAD = 'lbl_demo_lead';
export const WORK = 'lbl_demo_work';
export const MAIN = 'thread_demo_main'; // lead and pinned, the host's first star
export const LEARN = 'thread_demo_learning'; // lead, with another label too, the second star
export const OLD_LEAD = 'thread_demo_lead_old'; // lead and pinned, owner silent for weeks: ranked 13th, still a home row
export const CHILD = 'thread_demo_phone';
export const TEAM_A = 'thread_demo_team_a';
export const TEAM_B = 'thread_demo_team_b';
export const PLAIN = 'thread_demo_plain';
export const QUIET = 'thread_demo_quiet'; // nobody talks here, a folded star: its room is joined only while a device has it open
export const OPTIONAL = new Set(['executionId', 'invocationId', 'key', 'model', 'tone', 'fields', 'links', 'actions', 'resolution', 'conversationId', 'messageId', 'groupId', 'cat', 'defaultRecipients']);
/** Home's own objects: only a status's run ids, active cat and key, and a cat's model, may be missing. */
export const HOME_OPTIONAL = new Set(['executionId', 'invocationId', 'key', 'model', 'cat', 'after', 'ask', 'judgement']);

let seq = 0;
export function msg(threadId: string, kind: 'owner' | string, at: number, extra: Record<string, unknown> = {}) {
  const id = `${String(at).padStart(16, '0')}-${String(++seq).padStart(6, '0')}-0000demo`;
  return kind === 'owner'
    ? { id, timestamp: at, content: `示例：主人第 ${seq} 句`, type: 'user', from: { kind: 'user', userId: 'default-user' }, catId: null, ...extra }
    : { id, timestamp: at, content: `示例：猫第 ${seq} 句`, type: 'assistant', from: { kind: 'agent', catId: kind }, catId: kind, threadId, ...extra };
}

/** Made-up call arguments: they must never reach the phone. */
const TOOL_ARGS = '{"command":"cat /demo/示例-参数不该到手机.txt"}';

/** A finished reply whose host layout splits an earlier part from the final part (no-phase cat), with one Read call. */
function layered(threadId: string, catId: string, at: number, earlier: string, final: string) {
  const content = `${earlier}\n\n${final}`;
  const turn = `inv_demo_${++seq}`;
  const use = { id: 'tool_demo_use', executionRef: turn, type: 'tool_use', label: `${catId} → Read`, toolName: 'Read', detail: TOOL_ARGS, timestamp: at - 3000, toolUseId: 'call_demo' };
  const result = { id: 'tool_demo_result', executionRef: turn, type: 'tool_result', label: `${catId} → Read`, detail: '示例：120 行', timestamp: at - 1000, toolUseId: 'call_demo', status: 'ok', endTimeMs: at - 1000 };
  return msg(threadId, catId, at, {
    content,
    origin: 'stream',
    toolEvents: [use, result],
    lifecycle: { kind: 'response', status: 'completed', invocationId: turn },
    extra: {
      stream: { invocationId: `exec_${turn}`, turnInvocationId: turn },
      outputLayout: {
        v: 1,
        status: 'available',
        basis: 'successful_turn_last_tool',
        owner: { threadId, catId, turnInvocationId: turn },
        contentRevision: { length: content.length, sha256: createHash('sha256').update(content).digest('hex') },
        runs: [
          { id: 'early', channel: 'commentary', start: 0, end: earlier.length, gluePrefixLength: 0 },
          { id: 'final', channel: 'final', start: earlier.length, end: content.length, gluePrefixLength: 2 },
        ],
        order: [
          { kind: 'run', runId: 'early' },
          { kind: 'tool', toolEventId: use.id, executionRef: turn },
          { kind: 'tool', toolEventId: result.id, executionRef: turn },
          { kind: 'run', runId: 'final' },
        ],
      },
      rich: { v: 1, blocks: [{ v: 1, id: 'b1', kind: 'card', title: '示例进展', tone: 'info', bodyMarkdown: '- A 队在跑。', fields: [{ label: '现在', value: '18.8 ms' }], links: [{ label: 'A 队', threadId: TEAM_A }] }] },
    },
  });
}

export function state(): FakeState {
  return {
    cats: [
      { id: 'opus55', displayName: '示例布偶', nickname: '宪宪', variantLabel: 'Opus 5.5', avatar: '/avatars/opus.png' },
      { id: 'gemini-neon', displayName: '示例暹罗', nickname: '奶盖', variantLabel: 'Gemini 4 Neon', avatar: '/avatars/none.png' },
      { id: 'codex61-sol', displayName: '示例缅因', nickname: '小太阳', variantLabel: 'GPT-6.1 Sol', avatar: '/avatars/none.png' },
    ],
    labels: [
      { id: HOME, name: '首页', color: '#E8A33D', sortOrder: 0, createdBy: 'default-user', createdAt: now - 90 * DAY },
      { id: LEAD, name: '「指挥」', color: '#3D7BE8', sortOrder: 1, createdBy: 'default-user', createdAt: now - 90 * DAY },
      { id: WORK, name: '示例：工作', color: '#3D7BE8', sortOrder: 2, createdBy: 'default-user', createdAt: now - 80 * DAY },
    ],
    threads: [
      { id: MAIN, title: '「总」「指挥」家里的大事', pinned: false, lastActiveAt: now - MIN, createdAt: now - 100 * MIN, participants: ['opus55'], unreadCount: 0, labels: [HOME, LEAD] },
      { id: LEARN, title: '「学习」示例模型优化', pinned: true, lastActiveAt: now - 3 * MIN, createdAt: now - 200 * MIN, participants: ['gemini-neon'], labels: [WORK, LEAD] },
      { id: OLD_LEAD, title: '前端性能 整理思考 「指挥」', pinned: true, lastActiveAt: now - 30 * DAY, createdAt: now - 60 * DAY, participants: ['opus55'], labels: [HOME, LEAD] },
      { id: CHILD, title: '示例：手机 App 第一版', parentThreadId: MAIN, lastActiveAt: now - 2 * MIN, createdAt: now - 50 * MIN, participants: ['opus55'] },
      { id: TEAM_A, title: '「攻坚」示例推理优化｜A 队', lastActiveAt: now - 4 * MIN, createdAt: now - 90 * MIN, participants: ['codex61-sol'] },
      { id: TEAM_B, title: '「攻坚」示例推理优化｜B 队', lastActiveAt: now - 5 * MIN, createdAt: now - 80 * MIN, participants: ['codex61-sol'] },
      { id: PLAIN, title: '「指挥」示例没有标签的线', lastActiveAt: now - 6 * MIN, createdAt: now - 70 * MIN, participants: ['opus55'], labels: [WORK] },
      { id: QUIET, title: '示例：没人说话的线', lastActiveAt: now - 40 * DAY, createdAt: now - 50 * DAY, participants: ['opus55'] },
      { id: 'thread_demo_system', title: 'system', lastActiveAt: now, systemKind: 'x' },
    ],
    messages: new Map<string, any[]>([
      [MAIN, [msg(MAIN, 'owner', now - 10 * MIN), msg(MAIN, 'opus55', now - 9 * MIN), msg(MAIN, 'owner', now - 5 * MIN), layered(MAIN, 'opus55', now - 4 * MIN, '示例：我先去看一眼。', '示例：看完了，都接上了。')]],
      [LEARN, [msg(LEARN, 'owner', now - 20 * MIN), msg(LEARN, 'gemini-neon', now - 19 * MIN)]],
      [TEAM_A, [msg(TEAM_A, 'owner', now - 30 * MIN), msg(TEAM_A, 'codex61-sol', now - 29 * MIN)]],
      [TEAM_B, [msg(TEAM_B, 'owner', now - 60 * MIN)]],
      [PLAIN, [msg(PLAIN, 'owner', now - 7 * MIN)]],
    ]),
    executions: [
      { executionId: 'exec_demo_child', turnInvocationId: 'inv_demo_child', threadId: CHILD, catId: 'opus55', startedAt: now - 3 * MIN, cancelability: { state: 'cancelable' } },
    ],
    groups: [{ id: 'demo_inference', name: '示例推理优化', threadIds: [TEAM_A, TEAM_B] }],
    constellation: {
      v: 1,
      generatedAt: now - MIN,
      allCount: 8,
      stars: [
        hostStar(MAIN, 1, {
          name: '家里的大事',
          leadCatId: 'opus55',
          leadCatSource: 'owner',
          appearedCatIds: ['opus55'],
          lastOtherAt: now - MIN,
          ownRunningCount: 0,
          ownerLastAt: now - 5 * MIN,
          lastActiveAt: now - MIN,
          runningCount: 1,
          why: [{ kind: 'visits', days14: 11, days60: 30 }, { kind: 'galaxy', activeKids14d: 1 }, { kind: 'pinned' }],
          status: { text: '示例：首页改版拆成三包，都已开工', asOf: now - 20 * MIN, writtenAt: now - 19 * MIN },
          kids: [{ threadId: CHILD, title: '示例：手机 App 第一版', lastActiveAt: now - 2 * MIN, running: false, waiting: true }],
        }),
        hostStar(LEARN, 2, {
          name: '示例模型优化',
          leadCatId: 'gemini-neon',
          ownerLastAt: now - 20 * MIN,
          lastActiveAt: now - 3 * MIN,
          waiting: { count: 1, oldestAt: now - 8 * MIN },
          why: [{ kind: 'rhythm', everyDays: 3, due: true }, { kind: 'waiting' }],
        }),
        hostStar(OLD_LEAD, 13, { name: '前端性能', ownerLastAt: now - 30 * DAY, lastActiveAt: now - 30 * DAY, why: [{ kind: 'pinned' }] }),
        hostStar(QUIET, 14, { name: '没人说话的线', lastActiveAt: now - 40 * DAY }),
      ],
      waiting: [
        {
          id: 'wait_demo_child',
          kind: 'mention',
          threadId: CHILD,
          messageId: 'msg_demo_mention',
          catId: 'opus55',
          line: '示例：要不要先这样做？回一句「好」就行',
          text: '示例：要不要先这样做？回一句「好」就行。\n两种做法都写在下面了。',
          at: now - 2 * MIN,
          after: { messages: 2, lastAt: now - MIN },
        },
        { id: 'wait_demo_learn', kind: 'approval', threadId: LEARN, messageId: 'msg_demo_card', catId: 'gemini-neon', line: '示例：收进总账吗', text: '示例：收进总账吗？', at: now - 8 * MIN },
      ],
      stale: [
        { id: 'wait_demo_old', kind: 'mention', threadId: QUIET, messageId: 'msg_demo_old_ask', catId: 'opus55', line: '示例：这个还要吗', text: '示例：这个还要吗？', at: now - 9 * DAY, staleSince: now - 2 * DAY },
      ],
    },
    cancel: () => ({ status: 200, body: { ok: true, cancelled: true } }),
  };
}

export async function boot(fake: FakeState) {
  const upstream = await startFakeUpstream(fake);
  const dataPath = await mkdtemp(join(tmpdir(), 'mg-int-'));
  const storage = memoryStorage();
  const host = { dataPath, storage, config: { get: async () => undefined }, log: silentLog };
  // CI has no sips: the "thumbnail" here is the image itself.
  const definition = createMobileGatewayPlugin({ upstreamBase: upstream.url, webBase: upstream.url, bindHost: '127.0.0.1', listenPort: 0, resizeAvatar: async (image) => image }).create();
  const settings = definition.settings(host);
  const activation = await definition.start(host);
  const rows = (await settings.actions['mobile.devices']!({})) as any;
  const port = Number(/:(\d+)$|端口 (\d+)/.exec(rows.data.rows[0].detail)!.slice(1).find(Boolean));
  const close = async () => {
    await activation.stop();
    await upstream.close();
    await rm(dataPath, { recursive: true, force: true });
  };
  return { upstream, dataPath, storage, settings, port, rows, close };
}
