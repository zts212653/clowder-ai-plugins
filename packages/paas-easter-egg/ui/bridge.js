const campaignBridge = (() => {
  const channel = 'clowder-plugin-ui/v1';
  const nonce = window.name;
  const pending = new Map();
  let sequence = 0;

  window.addEventListener('message', event => {
    const data = event.data;
    if (event.source !== parent || !data || data.channel !== channel || data.nonce !== nonce) return;
    const request = pending.get(data.requestId);
    if (!request) return;
    pending.delete(data.requestId);
    clearTimeout(request.timer);
    if (data.error) request.reject(new Error(data.error)); else request.resolve(data.result);
  });

  function send(type, input) {
    const requestId = ++sequence;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(requestId);
        reject(new Error('操作超时，请刷新凭证后重试。'));
      }, 15_000);
      pending.set(requestId, { resolve, reject, timer });
      parent.postMessage({ channel, nonce, requestId, type, ...(type === 'http' ? { request: input } : { value: input }) }, '*');
    });
  }

  async function call(body) {
    const response = await send('http', { method: 'POST', path: 'api', body });
    if (!response || response.status < 200 || response.status >= 300 || !response.body?.result) {
      throw new Error(response?.body?.error || '工作台操作未完成。');
    }
    return response.body.result;
  }

  async function downloadHtml(filename, text) {
    try {
      await send('download', { filename, text, mediaType: 'text/html; charset=utf-8' });
      return true;
    } catch (error) {
      if (error.message !== 'plugin frame message download') throw error;
      await send('clipboard.text', text);
      return false;
    }
  }

  return { send, call, downloadHtml };
})();
