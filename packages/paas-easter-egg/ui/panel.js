(() => {
  const byId = id => document.getElementById(id);
  const { thread: threadId, vision } = document.body.dataset;
  const preview = byId('preview');
  const history = byId('history');
  const recipient = byId('recipient');
  const goal = byId('goal');
  const theme = byId('theme');
  const save = byId('save');
  const copy = byId('copy');
  const download = byId('download');
  const refresh = byId('refresh');
  const unsigned = byId('unsigned');
  const unsignedReason = byId('unsigned-reason');
  const unsignedRetry = byId('unsigned-retry');
  const unsignedRefresh = byId('unsigned-refresh');
  const date = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'short', timeStyle: 'short', timeZone: 'Asia/Shanghai' });
  const say = text => { byId('status').textContent = text; };
  let current;
  let edited = false;

  function showUnsigned(state) {
    unsigned.hidden = !state;
    if (!state) return;
    unsignedReason.textContent = state.reason;
    unsignedRetry.textContent = state.retry || '';
  }

  function syncThemeControl(voucher) {
    for (const option of theme.querySelectorAll('option[data-locked-gold]')) option.remove();
    if (voucher?.edition === 'gold') {
      const option = new Option('鎏金限定（已锁定）', 'gold');
      option.dataset.lockedGold = '1';
      theme.append(option);
      theme.value = 'gold';
      document.body.dataset.theme = 'warm';
      return;
    }
    theme.value = voucher?.theme ?? 'white';
    document.body.dataset.theme = theme.value;
  }

  async function view(op, fields = {}) {
    refresh.disabled = unsignedRefresh.disabled = history.disabled = theme.disabled = copy.disabled = save.disabled = download.disabled = true;
    try {
      const result = await campaignBridge.call({ op, threadId, ...fields });
      current = result.item;
      edited = false;
      const unsignedState = result.unsigned;
      history.replaceChildren(...result.items.map(item =>
        new Option(item.number + ' · ' + date.format(item.createdAt) +
          (item.edition === 'gold' ? ' · ✦ 鎏金' : '') +
          (item.issued ? ' · 已签发' : ' · 联签中'), item.id)));
      if (current) history.value = current.id;
      recipient.value = current?.recipientHandle ?? '';
      goal.value = current?.userGoal ?? '';
      syncThemeControl(current);
      preview.innerHTML = result.preview ?? '';
      showUnsigned(unsignedState);
      byId('empty').hidden = Boolean(current) || Boolean(unsignedState);
      byId('personalize').hidden = !current?.issuedAt;
      if (op === 'save') byId('personalize').open = false;
      say(op === 'save' ? '已保存。' : unsignedState ? '未签发：' + unsignedState.reason :
        current && !current.issuedAt ? '联签中。签发后可以下载。' : '');
    } catch (error) {
      say(error.message);
      if (current) history.value = current.id;
    } finally {
      refresh.disabled = unsignedRefresh.disabled = !threadId;
      history.disabled = !history.options.length;
      theme.disabled = !current?.issuedAt || current.edition === 'gold';
      save.disabled = !current?.issuedAt || !edited;
      copy.disabled = download.disabled = !current?.issuedAt || edited;
    }
  }

  function livePreview() {
    const article = preview.querySelector('article.voucher');
    if (!article || !current?.issuedAt) return;
    if (current.edition !== 'gold') {
      document.body.dataset.theme = article.dataset.theme = theme.value;
    }
    article.querySelector('.recipient').textContent = recipient.value.trim() || 'PaaS 活动参与者';
    article.querySelector('.vision p').textContent = goal.value.trim() || vision;
    edited = true;
    save.disabled = false;
    copy.disabled = download.disabled = true;
    say('保存样式后可下载更新版。');
  }

  [recipient, goal, theme].forEach(field => field.addEventListener('input', livePreview));
  refresh.addEventListener('click', () => { void view('snapshot', current ? { voucherId: current.id } : {}); });
  unsignedRefresh.addEventListener('click', () => { void view('snapshot', current ? { voucherId: current.id } : {}); });
  history.addEventListener('change', () => { void view('select', { voucherId: history.value }); });
  save.addEventListener('click', () => {
    if (current?.issuedAt) void view('save', {
      voucherId: current.id, recipientHandle: recipient.value, userGoal: goal.value,
      theme: current.edition === 'gold' ? current.theme : theme.value,
    });
  });
  copy.addEventListener('click', async () => {
    if (!current?.issuedAt) return;
    try {
      await campaignBridge.send('clipboard.text', '我在 Clowder AI 参与了 PaaS 彩蛋活动。\n凭证编号：' + current.number +
        (current.edition === 'gold' ? '（✦ 鎏金限定）' : '') +
        ' · 核验指纹：' + current.fingerprint + '\n共同愿景：' +
        (current.userGoal || vision));
      say('已复制凭证摘要。');
    } catch (error) {
      say(error.message);
    }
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
  else refresh.disabled = unsignedRefresh.disabled = true;
})();
