import { z } from 'zod';
import { applyHostTokens, resolveHostOrigin } from './host-appearance.js';

const channel = 'clowder-plugin-ui/v1';
const reply = z.object({ status: z.number(), body: z.unknown() });

export function pluginHostFrame() {
  const origin = resolveHostOrigin(location.search, window.parent !== window);
  if (!origin || !/^[A-Za-z0-9_-]{16,128}$/.test(window.name)) return;
  const nonce = window.name;
  const host = window.parent;
  const accept = (event: MessageEvent) => event.origin === origin && event.source === host &&
    event.data?.channel === channel && event.data.nonce === nonce;
  const send = (value: object) => host.postMessage({ channel, nonce, ...value }, origin);
  return {
    tokens(root: HTMLElement) {
      const receive = (event: MessageEvent) => {
        if (!accept(event) || event.data.type !== 'host-tokens') return;
        const { mode, tokens } = event.data;
        if ((mode === 'light' || mode === 'dark') && tokens && typeof tokens === 'object' && !Array.isArray(tokens)) {
          applyHostTokens(root, mode, tokens);
        }
      };
      window.addEventListener('message', receive);
      send({ type: 'ready' });
      return () => window.removeEventListener('message', receive);
    },
    theme(callback: (theme: 'light' | 'dark') => void) {
      const receive = (event: MessageEvent) => {
        if (!accept(event) || event.data.type !== 'theme') return;
        if (event.data.theme === 'light' || event.data.theme === 'dark') callback(event.data.theme);
      };
      window.addEventListener('message', receive);
      send({ type: 'ready' });
      return () => window.removeEventListener('message', receive);
    },
    request(path: string, method: 'GET' | 'POST' | 'DELETE' = 'GET', body?: object): Promise<unknown> {
      const requestId = crypto.randomUUID();
      return new Promise((resolve, reject) => {
        const finish = () => { clearTimeout(timeout); window.removeEventListener('message', receive); };
        const receive = (event: MessageEvent) => {
          if (!accept(event) || event.data.requestId !== requestId) return;
          finish();
          const result = reply.safeParse(event.data.result);
          if (result.success && result.data.status >= 200 && result.data.status < 300) resolve(result.data.body);
          else {
            const error = z.object({ error: z.string() }).safeParse(result.success ? result.data.body : undefined);
            reject(new Error(error.success ? error.data.error : '暂时无法完成 Host 请求。'));
          }
        };
        const timeout = setTimeout(() => {
          finish();
          reject(new Error('Host 无法连接，请重试。'));
        }, 8_000);
        window.addEventListener('message', receive);
        send({ type: 'http', requestId, request: { path, method, body } });
      });
    },
  };
}
