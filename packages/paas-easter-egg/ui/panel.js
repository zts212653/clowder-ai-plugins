(() => {
  const byId = id => document.getElementById(id);
  const threadId = document.body.dataset.thread;
  const previews = byId('preview');
  const history = byId('history');
  const recipient = byId('recipient');
  const goal = byId('goal');
  const theme = byId('theme');
  const save = byId('save');
  const copy = byId('copy');
  const exportHtml = byId('export');
  const download = byId('download');
  const vision = document.body.dataset.vision;
  const refresh = byId('refresh');
  const next = byId('next');
  let current;
  let batch = JSON.parse(document.body.dataset.scenarios);
  const date = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'short', timeStyle: 'short', timeZone: 'Asia/Shanghai' });
  const say = (text, id = 'status') => { byId(id).textContent = text; };

  function renderScenarios() {
    byId('scenarios').replaceChildren(...batch.items.map(item => {
      const card = document.createElement('article');
      const title = document.createElement('h3');
      const description = document.createElement('p');
      title.textContent = item.title;
      description.textContent = item.description + (item.feature ? '（' + item.feature + '）' : '');
      card.append(title, description);
      return card;
    }));
    say('第 ' + batch.batch + ' / ' + batch.totalBatches + ' 批', 'batch');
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
    refresh.disabled = history.disabled = theme.disabled = save.disabled = copy.disabled = exportHtml.disabled = download.disabled = true;
    try {
      const result = await campaignBridge.call({ op, threadId, ...fields });
      current = result.item;
      history.replaceChildren(...result.items.map(item =>
        new Option(item.number + ' · ' + date.format(item.createdAt) +
          (item.edition === 'gold' ? ' · ✦ 鎏金' : '') +
          (item.issued ? ' · 已签发' : ' · 联签中'), item.id)));
      if (current) history.value = current.id;
      recipient.value = current?.recipientHandle ?? '';
      goal.value = current?.userGoal ?? '';
      syncThemeControl(current);
      previews.innerHTML = result.preview ?? '';
      byId('empty').hidden = Boolean(current);
      byId('personalize').hidden = !current?.issuedAt;
      say(op === 'save' ? '已保存，可复制更新后的 HTML。' : current && !current.issuedAt ? '正在联签。签发后可保存个性化内容并复制。' : '');
    } catch (error) {
      say(error.message);
      if (current) history.value = current.id;
    } finally {
      refresh.disabled = false;
      history.disabled = !history.options.length;
      theme.disabled = !current?.issuedAt || current.edition === 'gold';
      save.disabled = !current?.issuedAt;
      copy.disabled = exportHtml.disabled = download.disabled = !current?.issuedAt;
    }
  }

  function livePreview() {
    const article = previews.querySelector('article');
    if (!article || !current?.issuedAt) return;
    if (current.edition !== 'gold') {
      document.body.dataset.theme = article.dataset.theme = theme.value;
    }
    article.querySelector('.recipient').textContent = recipient.value.trim() || 'PaaS 活动参与者';
    article.querySelector('.vision p').textContent = goal.value.trim() || vision;
    say('预览已更新。保存后可复制更新版。');
    copy.disabled = exportHtml.disabled = download.disabled = true;
  }

  [recipient, goal, theme].forEach(field => field.addEventListener('input', livePreview));
  refresh.addEventListener('click', () => { void view('snapshot', current ? { voucherId: current.id } : {}); });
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
  async function exportCredential(shouldDownload) {
    const item = current;
    if (!item?.issuedAt) return;
    try {
      const result = await campaignBridge.send('http', {
        method: 'GET', path: 'credential/' + encodeURIComponent(item.id) + '?threadId=' + encodeURIComponent(threadId),
      });
      if (!result || result.status !== 200 || typeof result.body !== 'string') throw new Error('凭证导出失败。');
      if (shouldDownload && await campaignBridge.downloadHtml(item.number + '.html', result.body)) {
        say('已请求下载 HTML 凭证。');
        return;
      }
      if (!shouldDownload) await campaignBridge.send('clipboard.text', result.body);
      say('已复制完整 HTML，可粘贴到 .html 文件后离线打开。');
    } catch (error) {
      say(error.message);
    }
  }
  download.addEventListener('click', () => { void exportCredential(true); });
  exportHtml.addEventListener('click', () => { void exportCredential(false); });
  next.addEventListener('click', async () => {
    next.disabled = true;
    try {
      batch = await campaignBridge.call({ op: 'scenarios', batch: batch.nextBatch });
      renderScenarios();
      say('', 'scenario-status');
    } catch (error) {
      say(error.message, 'scenario-status');
    } finally {
      next.disabled = false;
    }
  });
  window.addEventListener('keydown', event => {
    if (event.key === 'Escape' && !event.isComposing) void campaignBridge.send('close').catch(() => {});
  });
  renderScenarios();
  if (threadId) void view('snapshot');
})();
