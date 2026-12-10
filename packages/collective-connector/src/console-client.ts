import type { ConnectorProjection } from './business/connector/projection.js';
import type { CollectiveLocalServiceStatus } from './owner-control-http.js';
import type { CollectiveRemoteServiceStatus } from './remote-service-status.js';

/** The frame consumes an address, not connection or service topology. */
export function collectiveClient(
  connections: readonly ConnectorProjection[],
  hostOrigin: string,
  remote?: CollectiveRemoteServiceStatus,
  local?: CollectiveLocalServiceStatus,
  share?: { threadId: string; messageId: string; blockId?: string },
  entryHash?: string,
): { src: string; html?: string } {
  const origin = new URL(hostOrigin);
  if (!['http:', 'https:'].includes(origin.protocol) || origin.origin !== hostOrigin)
    throw new TypeError('Invalid Host origin');
  const candidates = remote ? connections.filter(c => c.serviceUrl === remote.serviceUrl) : connections;
  const key = (c: ConnectorProjection) => [c.serviceUrl, c.serviceInstanceId, c.collectiveId, c.connectionId].join('\0');
  const ranked = candidates.filter(c => c.authorityStatus !== 'revoked').sort((a, b) =>
    Number(b.liveStatus === 'online') - Number(a.liveStatus === 'online') ||
    Number(b.authorityStatus === 'connected') - Number(a.authorityStatus === 'connected') ||
    (key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0));
  const connection = ranked[0] ?? (candidates.length === 1 ? candidates[0] : undefined);
  const serviceUrl = connection?.serviceUrl ?? remote?.serviceUrl ?? (local?.state === 'ready' ? local.serviceUrl : undefined);
  if (!serviceUrl || remote?.state === 'offline') {
    const address = serviceUrl ? new URL(serviceUrl).host : '尚未配置地址';
    const addressText = address.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
    return {
      src: '',
      html: `<html lang="zh-CN"><meta name="collective-offline" content="1"><meta name="color-scheme" content="light dark">
<style>
body{margin:0;font:14px system-ui,sans-serif;background:Canvas;color:CanvasText}
header{display:flex;justify-content:space-between;gap:12px;padding:14px 20px}
main{display:grid;min-height:calc(100dvh - 60px);place-items:center;padding:12px;box-sizing:border-box}
section{width:min(100%,440px);box-sizing:border-box;border-radius:16px;background:ButtonFace;padding:24px}
h2{margin:0;font-size:22px}p{line-height:1.6}button{border:0;border-radius:8px;padding:0 14px;height:40px;font:inherit;color:Canvas;background:CanvasText;cursor:pointer}
i{display:inline-block;margin-inline-start:8px;width:8px;height:8px;border-radius:50%;background:#c62f37}
</style>
<header><strong>Collective</strong><span>${addressText}<i aria-label="连接中断"></i></span></header>
<main><section><h2>暂时连不上共同体服务</h2>
<p>请到「设置 → 插件 → Collective」检查地址，或粘贴管理员发来的完整邀请链接。</p>
<button type="button">重试连接</button>
</section></main>
<script>document.querySelector('button').onclick=()=>parent.postMessage(
{channel:'collective-offline/v1',nonce:window.name,type:'retry'},${JSON.stringify(origin.origin)})</script></html>`,
    };
  }
  const service = new URL(serviceUrl), url = new URL('/', service.origin);
  url.searchParams.set('hostOrigin', hostOrigin);
  url.searchParams.set('view', share ? 'share' : 'v1');
  if (share) {
    url.searchParams.set('threadId', share.threadId);
    url.searchParams.set('messageId', share.messageId);
    if (share.blockId) url.searchParams.set('blockId', share.blockId);
  }
  const connected = connections.some(c => c.serviceUrl === service.origin && c.authorityStatus === 'connected');
  url.hash = !share && !connected && entryHash ? entryHash : '';
  return { src: url.toString() };
}
