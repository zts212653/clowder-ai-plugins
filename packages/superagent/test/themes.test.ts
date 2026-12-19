import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { PluginTaskReadItem } from '@clowder-ai/plugin-sdk';
import { blockerSchema, readPreferences, reviewSchema } from '../src/state.js';
import { bindTheme, saveTheme, themeBoard } from '../src/themes.js';
import { fixture } from './fixture.js';

function task(id: string, threadId: string, fields: Partial<PluginTaskReadItem> = {}): PluginTaskReadItem {
  return {
    id, threadId, kind: 'work', status: 'doing', title: id, subjectKey: null,
    ownerCatId: 'worker', userId: 'owner', createdBy: 'owner', createdAt: 1, updatedAt: 2, why: '',
    ...fields,
  };
}

test('one theme uses the highest verified signal and keeps real scoped task identities', async () => {
  const f = fixture();
  const pref = await readPreferences(f.host);
  f.tasks.set('work', task('work', 'source-a'));
  f.tasks.set('pr', task('pr', 'source-b', { kind: 'pr_tracking', subjectKey: 'pr:owner/repo#12', status: 'blocked' }));
  f.tasks.set('issue', task('issue', 'source-b', { kind: 'issue_tracking', subjectKey: 'issue:owner/repo#13' }));
  f.tasks.set('foreign', task('foreign', 'outside'));

  const review = reviewSchema.parse({
    id: 'review', title: '方案', artifactKind: 'plan', revision: 'v1', sourceRef: 'message:spec',
    threadId: 'source-a', status: 'pending', createdAt: 10,
  });
  const blocker = blockerSchema.parse({
    id: 'blocker', kind: 'member', title: '执行成员不可用', detail: 'Host 没有可路由成员', actionKind: 'rebind',
    actionLabel: '查看原会话', threadId: 'source-b', sourceRef: 'task:work', verifyRule: '读取成员路由',
    autoCloseWhen: '成员恢复路由', firstSeenAt: 10, verifiedAt: 10, status: 'open',
  });
  const pending = await themeBoard(f.host, pref, { reviews: [review], blockers: [blocker] });
  assert.equal(pending.themes.length, 1);
  const theme = pending.themes[0]!;
  assert.equal(theme.source, 'host_project');
  assert.equal(theme.status, 'need_me');
  assert.deepEqual(theme.threadIds, ['source-a', 'source-b']);
  assert.deepEqual(theme.work.map((row) => row.id), ['work']);
  assert.deepEqual(theme.prs.map((row) => [row.id, row.url]), [['pr', 'https://github.com/owner/repo/pull/12']]);
  assert.deepEqual(theme.issues.map((row) => [row.id, row.url]), [['issue', 'https://github.com/owner/repo/issues/13']]);
  assert.equal(pending.threads[0]?.deepLinkUrl, f.threads.get('source-a')?.deepLinkUrl);
  assert.equal((await themeBoard(f.host, pref, { blockers: [blocker] })).themes[0]?.status, 'blocked');
  assert.equal((await themeBoard(f.host, pref)).themes[0]?.status, 'waiting');
  f.tasks.delete('pr');
  assert.equal((await themeBoard(f.host, pref)).themes[0]?.status, 'advancing');
});

test('split and goal are one guarded write, with explicit restoration and a fresh Host recommendation', async () => {
  const f = fixture();
  const pref = await readPreferences(f.host);
  const initial = await themeBoard(f.host, pref);
  const goal = {
    objective: '交付一个版本', nextStep: '核对报告', currentStageId: 'verify',
    stages: [{ id: 'verify', title: '验收', status: 'in_progress' as const,
      checks: [{ id: 'plan-review', title: '核准方案', kind: 'review' as const }] }],
  };
  const create = { expectedRevision: initial.revision, title: '单独跟进', bindThreadId: 'source-a', goal };
  const writes = await Promise.allSettled([
    saveTheme(f.host, pref, create),
    saveTheme(f.host, pref, { ...create, title: '另一个页面' }),
  ]);
  const winner = writes.find((row) => row.status === 'fulfilled');
  assert.ok(winner);
  assert.equal(writes.filter((row) => row.status === 'rejected').length, 1);

  const thread = f.threads.get('source-a')!;
  f.threads.set(thread.id, { ...thread, projectRef: '/isolated/changed' });
  const refreshed = await themeBoard(f.host, pref);
  const owned = refreshed.threads.find((row) => row.id === thread.id)!;
  assert.equal(owned.themeId, winner.value.themeId);
  assert.equal(owned.binding.mode, 'owner_locked');
  assert.equal(owned.recommendation.title, 'changed');
  assert.deepEqual(refreshed.themes.find((row) => row.id === winner.value.themeId)?.goal, goal);
  await assert.rejects(bindTheme(f.host, pref, {
    expectedRevision: refreshed.revision, threadId: 'outside', themeId: winner.value.themeId,
  }), /不在跟进范围/);
  await assert.rejects(bindTheme(f.host, pref, {
    expectedRevision: initial.revision, threadId: thread.id, mode: 'auto_suggested',
  }), /主题已被更新/);
  await bindTheme(f.host, pref, {
    expectedRevision: refreshed.revision, threadId: thread.id, mode: 'auto_suggested',
  });
  const restored = (await themeBoard(f.host, pref)).threads.find((row) => row.id === thread.id)!;
  assert.equal(restored.themeId, owned.recommendation.id);
  assert.equal(restored.binding.mode, 'auto_suggested');
});

test('closed Work still brings its origin into scope and an inaccessible source has no current proof', async () => {
  const f = fixture();
  f.config.set('threadIds', '["source-b"]');
  const pref = await readPreferences(f.host);
  const source = f.threads.get('source-a')!;
  f.threads.set('work-thread', { ...source, id: 'work-thread', title: '执行会话', deepLinkUrl: 'http://localhost/work' });
  const key = 'a'.repeat(64);
  await f.host.storage.set(`work:${key}`, {
    key, taskId: 'closed', title: '已验收', outcome: '提交结果', workerId: 'worker',
    threadId: 'work-thread', sourceThreadId: source.id, sourceMessageId: 'message:original',
  });
  f.tasks.set('closed', task('closed', 'work-thread', { status: 'done', subjectKey: `superagent:${f.host.pluginInstanceId}:${key}` }));
  const initial = await themeBoard(f.host, pref);
  assert.equal(initial.threads.find((thread) => thread.id === source.id)?.scope, 'source');
  assert.equal(initial.threads.find((thread) => thread.id === 'work-thread')?.scope, 'work');

  const saved = await saveTheme(f.host, pref, { expectedRevision: initial.revision, title: '移交主题', bindThreadId: source.id });
  const moved = (await themeBoard(f.host, pref)).threads.find((thread) => thread.id === 'work-thread')!;
  assert.equal(moved.themeId, saved.themeId);
  await bindTheme(f.host, pref, { expectedRevision: saved.revision, threadId: 'work-thread', mode: 'auto_suggested' });
  const restored = (await themeBoard(f.host, pref)).threads.find((thread) => thread.id === 'work-thread')!;
  assert.equal(restored.themeId, restored.recommendation.id);
  f.threads.delete(source.id);

  const unavailable = await themeBoard(f.host, pref);
  const locked = unavailable.threads.find((thread) => thread.id === source.id)!;
  assert.equal(locked.themeId, saved.themeId);
  assert.equal(locked.deepLinkUrl, null);
  assert.equal(locked.verified, false);
  assert.equal(unavailable.themes.find((theme) => theme.id === saved.themeId)?.status, 'unverified');
});
