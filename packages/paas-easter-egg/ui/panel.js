(() => {
  const byId = id => document.getElementById(id);
  const { thread: threadId, vision } = document.body.dataset;
  const preview = byId('preview');
  const history = byId('history');
  const recipient = byId('recipient');
  const goal = byId('goal');
  const theme = byId('theme');
  const save = byId('save');
  const download = byId('download');
  const refresh = byId('refresh');
  const date = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'short', timeStyle: 'short', timeZone: 'Asia/Shanghai' });
  const say = text => { byId('status').textContent = text; };
  let current;
  let edited = false;

  async function view(op, fields = {}) {
    refresh.disabled = history.disabled = save.disabled = download.disabled = true;
    try {
      const result = await campaignBridge.call({ op, threadId, ...fields });
      current = result.item;
      edited = false;
      history.replaceChildren(...result.items.map(item =>
        new Option(item.number + ' · ' + date.format(item.createdAt) + (item.issued ? ' · 已签发' : ' · 联签中'), item.id)));
      if (current) history.value = current.id;
      recipient.value = current?.recipientHandle ?? '';
      goal.value = current?.userGoal ?? '';
      theme.value = current?.theme ?? 'white';
      preview.innerHTML = result.preview ?? '';
      byId('empty').hidden = Boolean(current);
      byId('personalize').hidden = !current?.issuedAt;
      if (op === 'save') byId('personalize').open = false;
      say(op === 'save' ? '已保存。' : current && !current.issuedAt ? '联签中。签发后可以下载。' : '');
    } catch (error) {
      say(error.message);
      if (current) history.value = current.id;
    } finally {
      refresh.disabled = !threadId;
      history.disabled = !history.options.length;
      save.disabled = !current?.issuedAt || !edited;
      download.disabled = !current?.issuedAt || edited;
    }
  }

  function livePreview() {
    const article = preview.querySelector('article.voucher');
    if (!article || !current?.issuedAt) return;
    article.dataset.theme = theme.value;
    article.querySelector('.recipient').textContent = recipient.value.trim() || 'PaaS 活动参与者';
    article.querySelector('.vision p').textContent = goal.value.trim() || vision;
    edited = true;
    save.disabled = false;
    download.disabled = true;
    say('保存样式后可下载更新版。');
  }

  [recipient, goal, theme].forEach(field => field.addEventListener('input', livePreview));
  refresh.addEventListener('click', () => { void view('snapshot', current ? { voucherId: current.id } : {}); });
  history.addEventListener('change', () => { void view('select', { voucherId: history.value }); });
  save.addEventListener('click', () => {
    if (current?.issuedAt) void view('save', {
      voucherId: current.id, recipientHandle: recipient.value, userGoal: goal.value, theme: theme.value,
    });
  });

  download.addEventListener('click', async () => {
    const item = current;
    if (!item?.issuedAt || edited) return;
    download.disabled = true;
    try {
      const result = await campaignBridge.send('http', {
        method: 'GET', path: 'credential/' + encodeURIComponent(item.id) + '?threadId=' + encodeURIComponent(threadId),
      });
      if (result?.status !== 200 || typeof result.body !== 'string') throw new Error('凭证导出失败，请重试。');
      await campaignBridge.downloadHtml(item.number + '.html', result.body);
      say('已发送下载。');
    } catch (error) {
      say(error.message);
    } finally {
      download.disabled = !current?.issuedAt || edited;
    }
  });
  window.addEventListener('keydown', event => {
    if (event.key === 'Escape' && !event.isComposing) void campaignBridge.send('close').catch(() => {});
  });
  if (threadId) void view('snapshot');
  else refresh.disabled = true;
})();
