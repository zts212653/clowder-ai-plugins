import { readFile } from 'node:fs/promises';
import { Readable } from 'node:stream';
import { FeedbackService, RevisionConflictError } from './service.js';
import { parseProfiles, record } from './config.js';
import { type Language, localize, localizeError, localizeResult, panelPage, requestLanguage } from './language.js';
import { FeedbackTokenError } from './providers.js';
import { sanitize } from './sanitize.js';
import type { Host, OwnerContext } from './types.js';

function json(status: number, payload: unknown) {
  return {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
    body: Readable.from([JSON.stringify(payload ?? null)]),
  };
}

function problem(error: unknown, language: Language) {
  return {
    error: sanitize(localize(error instanceof Error ? error.message : '反馈操作未完成', language)).slice(0, 512),
    ...(error instanceof RevisionConflictError || error instanceof FeedbackTokenError ? { code: error.code } : {}),
    ...(error instanceof FeedbackTokenError && error.githubCli ? { githubCli: error.githubCli } : {}),
  };
}

/** The Host sets Accept-Language on every panel request; errors a route throws are worded in that language. */
async function inLanguage<T>(language: Language, action: () => Promise<T>): Promise<T> {
  try { return await action(); } catch (error) { throw localizeError(error, language); }
}

/** Standard builtin module entrypoint; no native tool or anonymous publish surface is declared. */
export default {
  create() {
    const check = async (host: Pick<Host, 'config'>) => {
      parseProfiles(await host.config.get('destinations'));
      return { ok: true, message: '目标配置有效。启用后从左栏底部打开问题反馈；自动提交会在确认前核验身份与附件通路。' };
    };
    return {
      settings: (host: Pick<Host, 'config'>) => ({ actions: { 'feedback.check': () => check(host) } }),
      async start(host: Host) {
        const service = new FeedbackService(host);
        const built = await readFile(new URL('./panel.html', import.meta.url), 'utf8');
        const pages: Record<Language, string> = { zh: panelPage(built, 'zh'), en: panelPage(built, 'en') };
        return {
          actions: {
            // The console reaches the panel through its webhook route: an HTTP request in, an HTTP response out.
            'feedback.panel': (input: unknown, _native?: unknown, context?: OwnerContext) => {
              const language = requestLanguage(input);
              return inLanguage(language, async () => {
                if (context?.kind !== 'owner-http-request' || context.pluginInstanceId !== host.pluginInstanceId) throw new Error('请通过左栏反馈入口打开面板');
                await context.assertCurrent();
                const request = record(record(input).request);
                if (request.method === 'GET' && request.path === 'activity') {
                  const activity = await service.activity(context);
                  const badge = activity.unread
                    ? { kind:'unread', label:localize(activity.running ? '有分析结果待查看，另有分析进行中' : '有分析结果待查看', language) }
                    : activity.running ? { kind:'busy', label:localize('分析中', language) } : null;
                  return json(200, { badge });
                }
                if (request.method === 'POST' && request.path === 'feedback/panel') {
                  const body = request.body;
                  const framed = body != null && typeof body === 'object' && 'input' in body;
                  try {
                    if (body && typeof body === 'object' && 'op' in body && body.op === 'open') return json(200, { html: pages[language] });
                    const value = localizeResult(await service.dispatch(framed ? body.input : body, context), language);
                    // PDL forwards successful JSON unchanged, but reduces HTTP errors to their message.
                    return json(200, framed ? { result: value ?? null } : value);
                  } catch (error) {
                    return json(framed ? 200 : 400, problem(error, language));
                  }
                }
                if (request.method !== 'GET' || request.path !== 'panel') throw new Error('面板资源仅支持声明的 GET 路由');
                // The page differs by Accept-Language, and the Host refuses a Vary header, so it is never cached.
                return { status: 200, headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' }, body: pages[language] };
              });
            },
            'feedback.http': (input: unknown, _native?: unknown, context?: OwnerContext) => {
              const language = requestLanguage(input);
              return inLanguage(language, async () => {
                const request = record(record(input).request);
                if (request.method !== 'POST' || request.path !== 'feedback') throw new Error('反馈 HTTP 路由无效');
                try {
                  return json(200, localizeResult(await service.dispatch(request.body, context), language));
                } catch (error) {
                  return { status: 409, headers: { 'content-type': 'application/json; charset=utf-8' },
                    body: problem(error, language) };
                }
              });
            },
            'feedback.check': () => check(host),
            'feedback.delivery': (input: unknown) => service.receiveDelivery(input),
          },
          stop() {},
        };
      },
    };
  },
};
