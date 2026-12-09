import { expect, it, vi } from 'vitest';
import type { V1WorkSource } from '../../../v1-host.js';
import { v1ReturnActions } from '../../../v1-owner.js';
import { createV1ResourceGrants } from '../../../v1-resource-grant.js';

it('shares the selected owner-visible work through standard message and thread reads', async () => {
  const owner = 'local-owner';
  const selection = { connectionId: 'connection', sessionId: 'session', threadId: 'thread', messageId: 'message', blockId: 'widget' };
  const thread = vi.fn(async () => ({ id: 'thread', createdBy: owner }));
  const message = vi.fn<V1WorkSource['messaging']['get']>(async () => ({
    id: 'message', threadId: 'thread', userId: owner, content: '# Markdown from Host',
    extra: { rich: { v: 1, blocks: [
      { id: 'widget', kind: 'html_widget', v: 1, title: 'Demo', html: '<button>Run</button>' },
      { id: 'changes', kind: 'diff', v: 1, filePath: 'private/module.ts', diff: '-Old\n+New' },
    ] } },
  }));
  const send = vi.fn(async () => ({ event: { eventId: 'posted' } }));
  const actions = v1ReturnActions({
    connector: { async listConnections() { return []; }, getV1Owner: () => owner, requestV1: send },
    assertActive() {},
    host: { threads: { get: thread }, messaging: { get: message } },
    resourceGrants: createV1ResourceGrants({ async get() { return undefined; }, async set() { return { revision: 1 }; } }),
  });
  const path = 'v1/return-artifact';
  const caller = {
    kind: 'owner-http-request' as const, userId: owner, pluginInstanceId: 'plugin', operation: 'write' as const,
    signal: new AbortController().signal, async assertCurrent() {},
    requestIdentity: {
      kind: 'owner_http' as const, requestId: 'request', transportRequestId: 'transport',
      userId: owner, pluginInstanceId: 'plugin', pluginId: 'official.collective-connector',
      contributionId: 'collective-v1-return-artifact', method: 'POST', declaredPath: path, path,
      queryDigest: '', bodyDigest: '',
    },
  };
  const invoke = (body: unknown = selection, pathIdentity = path) => actions['collective.v1.owner.http']!({ request: {
    method: 'POST', path, body, principal: { kind: 'owner', id: owner },
  } }, undefined, { ...caller, requestIdentity: { ...caller.requestIdentity, path: pathIdentity } });
  await expect(invoke()).resolves.toMatchObject({ status: 201 });
  expect(thread).toHaveBeenCalledWith('thread');
  expect(message).toHaveBeenCalledWith('message');
  expect(send).toHaveBeenCalledWith('connection', '/sessions/session/works', {
    artifact: { format: 'html', title: 'Demo', content: '<button>Run</button>', sourceThreadLabel: '我的 Café' },
  }, owner);
  await expect(invoke({ ...selection, blockId: undefined })).resolves.toMatchObject({ status: 201 });
  expect(send).toHaveBeenLastCalledWith('connection', '/sessions/session/works', {
    artifact: { format: 'markdown', title: 'Markdown', content: '# Markdown from Host', sourceThreadLabel: '我的 Café' },
  }, owner);
  await expect(invoke({ ...selection, blockId: 'changes' })).resolves.toMatchObject({ status: 201 });
  expect(send).toHaveBeenLastCalledWith('connection', '/sessions/session/works', {
    artifact: { format: 'pr_diff', title: 'module.ts', content: '-Old\n+New', sourceThreadLabel: '我的 Café' },
  }, owner);
  await expect(invoke({ ...selection, artifact: { format: 'html', content: 'Injected' } })).resolves.toMatchObject({ status: 400 });
  message.mockImplementationOnce(async () => ({ id: 'message', threadId: 'other', userId: owner, content: '# Wrong thread' }));
  await expect(invoke()).resolves.toMatchObject({ status: 403 });
  await expect(invoke(selection, 'v1/resource-grant')).resolves.toMatchObject({ status: 403 });
  expect(send).toHaveBeenCalledTimes(3);
});
