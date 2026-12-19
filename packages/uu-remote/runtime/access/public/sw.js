// Only intercept navigations. Never persist chat, credentials, API responses or pairing data.
self.addEventListener('fetch', event => {
  if (event.request.mode !== 'navigate') return;
  event.respondWith(fetch(event.request).catch(() => new Response(
    '<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Clowder</title><h2>远程工作台暂时离线</h2><p>请检查网络和电脑上的接入通道。</p><a href="/">重新连接</a>',
    {headers:{'Content-Type':'text/html; charset=utf-8','Cache-Control':'no-store'}}
  )));
});
