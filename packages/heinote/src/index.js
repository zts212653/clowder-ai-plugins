import { INVOKE_ACTION, invokeInput } from './invoke.js';

const SITE = 'https://heinote.shrc.babelgo.cn';
const MISSING_TOKEN = '请先在「设置 → 插件 → 小黑笔记」保存有效的 Agent 令牌。';
const NETWORK_ERROR = '无法连接小黑笔记，请稍后重试。';

class HeiNoteError extends Error {
  constructor(message, status, code) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

function httpOrigin(input) {
  if (typeof input !== 'string') return null;
  try {
    const url = new URL(input);
    return (url.protocol === 'http:' || url.protocol === 'https:') && url.origin === input ? input : null;
  } catch {
    return null;
  }
}

function frame(body) {
  return { status: 200, headers: { 'cache-control': 'no-store' }, body };
}

async function requestError(response) {
  const { status } = response;
  // Only documented codes with a matching HTTP status may leave the plugin.
  if (status === 400 || status === 409) {
    const data = await response.json().catch(() => null);
    if (status === 400 && data?.code === 'not_pinned') {
      return new HeiNoteError('只能删除手动保存的固定版本。', status, 'not_pinned');
    }
    if (status === 409 && data?.code === 'pinned_limit_reached') {
      return new HeiNoteError('小黑笔记固定版本已达上限，请先删除一个旧固定版本。', status, 'pinned_limit_reached');
    }
    if (status === 409 && data?.code === 'conflict') {
      return new HeiNoteError('小黑笔记内容或请求 ID 冲突，请重新读取内容后再操作。', status, 'conflict');
    }
  }
  if (status === 401) return new HeiNoteError('小黑笔记 Agent 令牌失效，请在插件设置中更新。', status);
  if (status === 403) return new HeiNoteError('小黑笔记拒绝访问，请检查令牌和账号权限。', status);
  if (status === 404) return new HeiNoteError('小黑笔记没有找到所请求的内容或接口。', status);
  if (status === 409) return new HeiNoteError('小黑笔记操作与当前状态冲突，请检查页面状态和请求参数。', status);
  return new HeiNoteError('小黑笔记请求失败（HTTP ' + status + '）。', status);
}

function createClient(host) {
  return async ({ method, path, query, body }, signal) => {
    const token = (await host.secrets.get('token'))?.trim();
    if (!token || !/^notes_[A-Za-z0-9_-]+$/.test(token)) throw new HeiNoteError(MISSING_TOKEN, 'needsToken');
    const url = new URL(SITE);
    url.pathname = path;
    for (const [key, value] of Object.entries(query ?? {})) {
      if (value !== undefined) url.searchParams.set(key, String(value));
    }
    const timeout = AbortSignal.timeout(15000);
    let response;
    try {
      response = await fetch(url, {
        method,
        headers: {
          authorization: 'Bearer ' + token,
          accept: 'application/json',
          ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        redirect: 'error',
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      });
    } catch {
      throw new HeiNoteError(NETWORK_ERROR);
    }
    if (!response.ok) throw await requestError(response);
    if (response.status === 204) return null;
    try {
      return await response.json();
    } catch {
      throw new HeiNoteError('小黑笔记返回了无效的响应。');
    }
  };
}

export default {
  create() {
    return {
      start(host) {
        const request = createClient(host);
        return {
          actions: {
            async 'heinote.launch'(input, _call, owner) {
              if (!owner) throw new Error('此操作只能从小黑笔记工作台打开。');
              // The Host re-reads the visible source after the toolbar action.
              if (input?.request?.body?.refresh === true) {
                await owner.assertCurrent();
                return frame({});
              }
              const origin = httpOrigin(input?.request?.body?.origin);
              if (!origin) return frame({ status: 'invalidOrigin' });
              await owner.assertCurrent();
              let result;
              try {
                result = await request({ method: 'POST', path: '/api/v1/embed/tickets', body: { origin } }, owner.signal);
              } catch (error) {
                await owner.assertCurrent();
                if (!(error instanceof HeiNoteError)) throw error;
                if (error.status === 403 || error.status === 404) {
                  return frame({ status: 'embedDisabled' });
                }
                if (error.status === 'needsToken') return frame({ status: 'needsToken' });
                if (error.status === 401) return frame({ status: 'invalidToken' });
                return frame({ status: 'unavailable' });
              }
              await owner.assertCurrent();
              if (typeof result?.ticket !== 'string' || !result.ticket || result.ticket.length > 1000) {
                return frame({ status: 'unavailable' });
              }
              const url = new URL('/api/v1/embed/session', SITE);
              url.searchParams.set('t', result.ticket);
              return frame({ src: url.href });
            },
            async [INVOKE_ACTION](input, call) {
              if (!call) throw new Error('小黑笔记需要已认证的 MCP 调用。');
              const requestInput = invokeInput.parse(input);
              if (requestInput.method === 'GET' && requestInput.body !== undefined) {
                throw new Error('GET 不接受 body，请使用 query。');
              }
              await call.assertCurrent();
              let result;
              try {
                result = await request(requestInput, call.signal);
              } catch (error) {
                await call.assertCurrent();
                if (!(error instanceof HeiNoteError) || !(error.status >= 400 && error.status < 500)) throw error;
                // The Host redacts thrown plugin exceptions. Send vetted API errors as action data.
                return {
                  ok: false,
                  error: { message: error.message, status: error.status, code: error.code ?? null },
                };
              }
              await call.assertCurrent();
              return { ok: true, result };
            },
          },
          stop() {},
        };
      },
    };
  },
};
