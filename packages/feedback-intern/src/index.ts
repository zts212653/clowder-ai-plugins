import { readFile } from 'node:fs/promises';
import { Readable } from 'node:stream';
import { configureAllowedOrigins, sanitize } from './sanitize.js';
import { readSettings, record } from './config.js';
import { InternService, RevisionConflictError } from './service.js';
import type { Host, OwnerContext } from './types.js';

function json(status: number, payload: unknown) {
  return {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
    body: Readable.from([JSON.stringify(payload ?? null)]),
  };
}

function problem(error: unknown) {
  return {
    error: sanitize(error instanceof Error ? error.message : '反馈操作未完成').slice(0, 512),
    ...(error instanceof RevisionConflictError ? { code: error.code } : {}),
  };
}

/** Standard builtin module entrypoint; no submission, login or upload surface is declared. */
export default {
  create() {
    const check = async (host: Pick<Host, 'config'>) => {
      const settings = await readSettings(host as Host);
      configureAllowedOrigins([settings.issueCreateUrl]);
      return {
        ok: true,
        message: `CodeHub 项目 ${settings.project} 与新建页地址有效。插件只生成脱敏草稿，不会自动创建或提交问题单。`,
      };
    };
    return {
      settings: (host: Pick<Host, 'config'>) => ({ actions: { 'intern.check': () => check(host) } }),
      async start(host: Host) {
        const service = new InternService(host);
        const html = await readFile(new URL('./panel.html', import.meta.url), 'utf8');
        return {
          actions: {
            'intern.panel': async (input: unknown, _native?: unknown, context?: OwnerContext) => {
              if (context?.kind !== 'owner-http-request' || context.pluginInstanceId !== host.pluginInstanceId) {
                throw new Error('请通过左栏 CodeHub 反馈入口打开面板');
              }
              await context.assertCurrent();
              const request = record(record(input).request);
              const expected = request.method === 'GET' ? 'read' : 'write';
              if (context.operation !== expected) throw new Error('面板请求权限与 HTTP 方法不匹配');
              if (expected === 'write' && !context.requestIdentity?.requestId) {
                throw new Error('面板写操作缺少宿主请求身份');
              }
              if (request.method === 'GET' && request.path === 'activity') {
                const activity = await service.activity({ ...context, operation: 'read' });
                const badge = activity.unread
                  ? { kind: 'unread', label: activity.running ? '有分析结果待查看，另有分析进行中' : '有分析结果待查看' }
                  : activity.running ? { kind: 'busy', label: '分析中' } : null;
                return json(200, { badge });
              }
              if (request.method === 'POST' && request.path === 'feedback-intern/panel') {
                const body = request.body;
                const framed = body != null && typeof body === 'object' && 'input' in body;
                try {
                  if (body && typeof body === 'object' && 'op' in body && body.op === 'open') return json(200, { html });
                  const value = await service.dispatch(framed ? (body as Record<string, unknown>).input : body, context);
                  // PDL forwards successful JSON unchanged, but reduces HTTP errors to their message.
                  return json(200, framed ? { result: value ?? null } : value);
                } catch (error) {
                  return json(framed ? 200 : 400, problem(error));
                }
              }
              if (request.method !== 'GET' || request.path !== 'panel') {
                throw new Error('面板资源仅支持声明的 GET 路由');
              }
              return { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' }, body: html };
            },
            'intern.http': async (input: unknown, _native?: unknown, context?: OwnerContext) => {
              const request = record(record(input).request);
              if (request.method !== 'POST' || request.path !== 'feedback-intern') throw new Error('反馈 HTTP 路由无效');
              try {
                return json(200, await service.dispatch(request.body, context));
              } catch (error) {
                return { status: 409, headers: { 'content-type': 'application/json; charset=utf-8' }, body: problem(error) };
              }
            },
            'intern.check': () => check(host),
            'intern.delivery': (input: unknown) => service.receiveDelivery(input),
          },
          stop() {},
        };
      },
    };
  },
};
