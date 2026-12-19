(function () {
  'use strict';
  var channel = 'clowder-plugin-ui/v1';
  var nonce = window.name;
  var pending = new Map();
  var sequence = 0;

  window.addEventListener('message', function (event) {
    if (event.source !== parent) return;
    var data = event.data;
    if (!data || data.channel !== channel || data.nonce !== nonce) return;
    var request = pending.get(data.requestId);
    if (!request) return;
    pending.delete(data.requestId);
    clearTimeout(request.timer);
    if (data.error) request.reject(new Error(data.error));
    else request.resolve(data.result);
  });

  function bridge(type, input) {
    var requestId = ++sequence;
    return new Promise(function (resolve, reject) {
      var timer = setTimeout(function () {
        pending.delete(requestId);
        reject(new Error('操作超时。后台可能仍在处理，重新打开本页可看到最新结果。'));
      }, 60000);
      pending.set(requestId, { resolve: resolve, reject: reject, timer: timer });
      parent.postMessage(
        {
          channel: channel,
          nonce: nonce,
          requestId: requestId,
          type: type,
          ...(type === 'http' ? { request: input } : { value: input }),
        },
        '*',
      );
    });
  }

  async function request(body) {
    var response = await bridge('http', { method: 'POST', path: 'superagent/page', body: body });
    if (!response || response.status < 200 || response.status >= 300) {
      var payload = response && response.body;
      throw Object.assign(new Error((payload && payload.error) || '操作未完成，请重试。'), {
        status: response && response.status,
      });
    }
    return response.body;
  }

  window.SABridge = { request: request, copy: function (value) { return bridge('clipboard.text', value); } };
})();
