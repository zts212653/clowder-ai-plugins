import { randomBytes } from 'node:crypto';
import { buildStandaloneHtml } from '../html.js';
import { readBoundedJson, sendJson } from '../server.js';

// This is a Clowder workbench, never an HTTP proxy to the owner's Host API.
const mobileOps = new Set([
  'dashboard',
  'thread',
  'routing-preview',
  'send',
  'decide-approval',
  'respond-runtime',
  'resolve-mention',
  'stop-execution',
]);

export function workspaceEntry(service, css, js) {
  const csrfToken = randomBytes(24).toString('base64url');
  const html = buildStandaloneHtml({ csrfToken, paired: true });
  const assets = new Map([
    ['/', ['text/html; charset=utf-8', html]],
    ['/remote/app.css', ['text/css; charset=utf-8', css]],
    ['/remote/app.js', ['text/javascript; charset=utf-8', js]],
  ]);
  return {
    async dispatch(req, res, authorized) {
      const path = req.url.split('?')[0];
      if (req.method === 'GET' && assets.has(path)) {
        const [mime, body] = assets.get(path);
        res.setHeader(
          'content-security-policy',
          "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; object-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
        );
        res.writeHead(200, { 'content-type': mime }).end(body);
        return;
      }
      if (req.method !== 'POST' || path !== '/remote/api/rpc') return sendJson(res, 404, { error: '没有此入口' });
      if (req.headers['x-uu-remote-csrf'] !== csrfToken)
        return sendJson(res, 403, { code: 'stale_page', error: '页面已过期，请刷新' });
      let body;
      try {
        body = await readBoundedJson(req);
      } catch (error) {
        return sendJson(res, error.message === 'REQUEST_TOO_LARGE' ? 413 : 400, { error: '请求无效' });
      }
      if (!authorized()) return sendJson(res, 401, { error: '设备已撤销' });
      if (!mobileOps.has(body?.op)) return sendJson(res, 403, { error: '仅可在本机操作' });
      try {
        const result = await service.dispatchRpc(body.op, body.payload ?? {});
        if (!authorized()) return sendJson(res, 401, { error: '设备已撤销' });
        if (body.op === 'dashboard')
          return sendJson(res, 200, { ok: true, result: { ...result, server: { state: 'paired' } } });
        return sendJson(res, 200, { ok: true, result });
      } catch {
        return sendJson(res, 400, { error: '工作台请求未完成，请刷新后检查结果' });
      }
    },
  };
}
