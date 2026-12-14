(() => {
  const byId = id => document.getElementById(id);
  const { thread: threadId, vision, voucher: initialVoucher, intent = '' } = document.body.dataset;
  const preview = byId('preview');
  const history = byId('history');
  const recipient = byId('recipient');
  const recipientField = byId('recipient-field');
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
  const finalize = byId('finalize');
  const date = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'short', timeStyle: 'short', timeZone: 'Asia/Shanghai' });
  const say = text => { byId('status').textContent = text; };
  const FALLBACK_RECIPIENT = '待署名（请填写你的名字）';
  const NAME_REQUIRED = '请先填写你的名字后再导出专属 HTML 凭证';
  const DEFAULT_RECIPIENT = 'PaaS 活动参与者';
  const INVISIBLE = /[\u0000-\u001f\u007f-\u009f\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180b-\u180f\u200b-\u200f\u2028-\u202e\u2060-\u2064\u2066-\u206f\u2800\u3164\ufe00-\ufe0f\ufeff\uffa0\ufff9-\ufffb]/g;
  const MASKED = new Set([DEFAULT_RECIPIENT, '〔内容已隐藏〕', '已隐藏', '成员', '***']);
  const CREDENTIALS = /\bBEGIN (?:[A-Z0-9]+ )*PRIVATE KEY\b|\b(?:sk-|ghp_|github_pat_|AIza|AKIA)[\w-]{8,}|\bBearer\s+\S+|\b(?:api[ _-]?key|access[ _-]?token|private[ _-]?key|client[ _-]?secret|password|token|secret)\s*[:=]\s*\S+|(?:密钥|令牌|密码)\s*[:=]\s*\S+/i;
  const LOCATORS = /\bfile:\/\/|(?<![\w])[a-z]:[\\/]|\b(?:ssh|smb):\/\/|\\\\|\/(?:Users|home)\/|[\w.-]+@[\w.-]+:[\w~\/]|\b[\w.-]+\.(?:internal|local|lan|corp)(?=[:/]|[\s)\]]|$)/i;
  let current;
  let edited = false;
  let viewBusy = false;
  let downloadBusy = false;

  // Strip invisible characters and outer padding, but keep meaningful spaces.
  const cleanName = value => String(value ?? '').replace(INVISIBLE, '').trim();

  function nameIsValid(value) {
    const name = cleanName(value);
    if (!name || MASKED.has(name) || name.includes('待署名') || name.includes('内容已隐藏')) return false;
    const normalized = name.normalize('NFKC');
    if (CREDENTIALS.test(normalized) || LOCATORS.test(normalized)) return false;
    if (/请输入你的名字|请填写你的名字/.test(name)) return false;
    // A run made only of combining marks renders as nothing usable.
    if (/^[\p{M}\s]+$/u.test(name)) return false;
    return true;
  }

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

  function syncRecipientVisibility() {
    if (recipientField) recipientField.hidden = !current?.issuedAt;
  }

  function syncControls() {
    const busy = viewBusy || downloadBusy;
    const issued = Boolean(current?.issuedAt);
    const named = nameIsValid(recipient.value);
    refresh.disabled = unsignedRefresh.disabled = busy || !threadId;
    if (finalize) finalize.disabled = busy || !threadId || !current || Boolean(current.issuedAt);
    history.disabled = busy || !history.options.length;
    theme.disabled = busy || !issued || current?.edition === 'gold';
    recipient.disabled = busy || !issued;
    goal.disabled = busy || !issued;
    save.disabled = busy || !issued || !edited || !named;
    // Download and copy stay clickable without a name: clicking them explains
    // what is missing and brings the user to the field instead of a dead button.
    copy.disabled = busy || !issued || edited;
    download.disabled = busy || !issued;
    if (named && recipientField) delete recipientField.dataset.attention;
    syncRecipientVisibility();
  }

  function paintRecipient(article = preview.querySelector('article.voucher')) {
    if (!article) return;
    const node = article.querySelector('.recipient');
    if (!node) return;
    node.textContent = nameIsValid(recipient.value) ? cleanName(recipient.value) : FALLBACK_RECIPIENT;
  }

  function requireName() {
    say(NAME_REQUIRED);
    if (recipientField) recipientField.dataset.attention = '1';
    try { recipient.scrollIntoView?.({ block: 'center', behavior: 'smooth' }); } catch { /* scrolling is best effort */ }
    try { recipient.focus?.(); } catch { /* focusing is best effort */ }
  }

  function applyResult(result, op) {
    const unsignedState = result.unsigned;
    current = result.item;
    edited = false;
    history.replaceChildren(...(Array.isArray(result.items) ? result.items : []).map(item =>
      new Option(item.number + ' · ' + date.format(item.createdAt) +
        (item.edition === 'gold' ? ' · ✦ 鎏金' : '') +
        (item.issued ? ' · 已签发' : ' · 联签中'), item.id)));
    if (current) history.value = current.id;
    recipient.value = current?.recipientHandle ?? '';
    goal.value = current?.userGoal ?? '';
    syncThemeControl(current);
    preview.innerHTML = result.preview ?? '';
    paintRecipient();
    showUnsigned(unsignedState);
    // Pending vouchers with at least one real signature can be ceremony-closed on demand:
    // only the signed seats survive, so no blessing is ever fabricated.
    const signedSeats = Number(result.signedSeats) || 0;
    if (finalize) {
      finalize.hidden = Boolean(current?.issuedAt) || !unsignedState || signedSeats === 0;
      finalize.textContent = '以当前已签 ' + signedSeats + ' 位成员立即签发';
    }
    byId('empty').hidden = Boolean(current) || Boolean(unsignedState);
    byId('personalize').hidden = !current?.issuedAt;
    syncRecipientVisibility();
    if (op === 'save') byId('personalize').open = false;
    const issued = Boolean(current?.issuedAt);
    const named = nameIsValid(current?.recipientHandle);
    if (op === 'save') {
      if (issued && !named) say(NAME_REQUIRED); else say('已保存。');
    } else if (unsignedState) {
      say('未签发：' + unsignedState.reason);
    } else if (current && !current.issuedAt) {
      say('联签中。签发后可以下载。');
    } else if (issued && !named) {
      say(NAME_REQUIRED);
    } else {
      say('');
    }
    syncControls();
  }

  async function view(op, fields = {}) {
    if (viewBusy) return null;
    viewBusy = true;
    syncControls();
    try {
      const result = await campaignBridge.call({ op, threadId, ...fields });
      if (!result || typeof result !== 'object') throw new Error('工作台返回异常，请重试。');
      if (op === 'save') {
        // Check before applyResult replaces the form: the reply must be the same
        // issued voucher carrying exactly the normalized name just saved. A
        // stale row must not overwrite the input or reach the download.
        const saved = result.item;
        if (!saved || saved.id !== fields.voucherId || saved.issuedAt === undefined ||
            !nameIsValid(saved.recipientHandle) ||
            cleanName(saved.recipientHandle) !== cleanName(fields.recipientHandle)) {
          throw new Error('保存未完成，请重试。');
        }
      }
      applyResult(result, op);
      return current;
    } catch (error) {
      say(error?.message || '工作台操作未完成，请重试。');
      if (current) history.value = current.id;
      return null;
    } finally {
      viewBusy = false;
      syncControls();
    }
  }

  function livePreview() {
    if (!current?.issuedAt) {
      syncControls();
      return;
    }
    const article = preview.querySelector('article.voucher');
    if (article) {
      if (current.edition !== 'gold') {
        document.body.dataset.theme = article.dataset.theme = theme.value;
      }
      paintRecipient(article);
      const visionNode = article.querySelector('.vision p');
      if (visionNode) visionNode.textContent = goal.value.trim() || vision;
    }
    edited = true;
    syncControls();
    if (nameIsValid(recipient.value)) say('点击下载即可自动保存最新署名和样式。');
    else say(NAME_REQUIRED);
  }

  [recipient, goal, theme].forEach(field => field.addEventListener('input', livePreview));
  refresh.addEventListener('click', () => { void view('snapshot', current ? { voucherId: current.id } : {}); });
  unsignedRefresh.addEventListener('click', () => { void view('snapshot', current ? { voucherId: current.id } : {}); });
  if (finalize) finalize.addEventListener('click', async () => {
    if (viewBusy || downloadBusy || !current || current.issuedAt) return;
    finalize.disabled = true;
    try {
      const result = await campaignBridge.call({ op: 'finalize', threadId, voucherId: current.id });
      if (!result || typeof result !== 'object' || !result.voucherId) throw new Error('签发未完成，请重试。');
    } catch (error) {
      say(error?.message || '签发未完成，请重试。');
      syncControls();
      return;
    }
    await view('snapshot', { voucherId: current.id });
  });
  history.addEventListener('change', () => { void view('select', { voucherId: history.value }); });

  // One save path and one payload for both the Save button and one-click download.
  async function saveCurrent(itemId) {
    const requested = cleanName(recipient.value);
    if (!nameIsValid(requested)) {
      requireName();
      return null;
    }
    const editor = current;
    if (!editor?.issuedAt) return null;
    return view('save', {
      voucherId: itemId,
      recipientHandle: requested,
      userGoal: goal.value,
      theme: editor.edition === 'gold' ? editor.theme : theme.value,
    });
  }

  save.addEventListener('click', () => {
    if (viewBusy || downloadBusy || !current?.issuedAt) return;
    void saveCurrent(current.id);
  });

  copy.addEventListener('click', async () => {
    if (viewBusy || downloadBusy || edited) return;
    const item = current;
    if (!item?.issuedAt || !nameIsValid(item.recipientHandle)) {
      requireName();
      return;
    }
    try {
      const receipt = await campaignBridge.send('clipboard.text', '我在 Clowder AI 参与了 PaaS 彩蛋活动。\n凭证编号：' + item.number +
        (item.edition === 'gold' ? '（✦ 鎏金限定）' : '') +
        ' · 核验指纹：' + item.fingerprint + '\n共同愿景：' +
        (item.userGoal || vision));
      if (receipt !== true) throw new Error('复制失败：宿主未确认写入剪贴板，请重试。');
      say('已复制凭证摘要。');
    } catch (error) {
      say(error?.message || '复制凭证摘要失败，请重试。');
    }
  });

  async function downloadCurrent() {
    if (viewBusy || downloadBusy) return false;
    const item = current;
    if (!threadId) {
      say('当前会话缺少对话信息，无法导出凭证。');
      return false;
    }
    if (!item?.issuedAt) {
      say('凭证尚未签发，暂不能下载。');
      return false;
    }
    if (!nameIsValid(recipient.value)) {
      requireName();
      return false;
    }
    downloadBusy = true;
    syncControls();
    try {
      let saved = item;
      // A local edit is not a saved credential. Persist it and trust only the
      // server's latest row before requesting the HTML, so a stale fingerprint
      // or an older voucher can never be downloaded.
      if (edited || cleanName(recipient.value) !== cleanName(item.recipientHandle ?? '')) {
        saved = await saveCurrent(item.id);
        if (!saved) return false;
      }
      const result = await campaignBridge.send('http', {
        // download=1 keeps the formal export gate (a real saved name) on the Host,
        // while the same route without it always renders a preview page.
        method: 'GET', path: 'credential/' + encodeURIComponent(saved.id) + '?threadId=' + encodeURIComponent(threadId) +
          '&download=1',
      });
      if (result?.status !== 200 || typeof result.body !== 'string') throw new Error('凭证导出失败，请重试。');
      const receipt = await campaignBridge.downloadHtml(saved.number + '.html', result.body);
      if (receipt !== true) throw new Error('宿主未确认下载，请重试或检查下载权限。');
      say('已发送下载。');
      return true;
    } catch (error) {
      say(error?.message || '凭证导出失败，请重试。');
      return false;
    } finally {
      downloadBusy = false;
      syncControls();
    }
  }

  download.addEventListener('click', () => { void downloadCurrent(); });
  window.addEventListener('keydown', event => {
    if (event.key === 'Escape' && !event.isComposing) void campaignBridge.send('close').catch(() => {});
  });
  if (threadId) {
    void view('snapshot', initialVoucher ? { voucherId: initialVoucher } : {}).then(async selected => {
      // A card download click opens this exact voucher first, then asks the existing bridge to save its HTML.
      if (!intent.startsWith('download:')) return;
      try {
        // The one-shot intent is consumed exactly once, including when this
        // credential has no usable signature yet.
        if (!selected?.issuedAt) return;
        if (!nameIsValid(selected.recipientHandle)) {
          requireName();
          return;
        }
        await downloadCurrent();
      } finally {
        try { await campaignBridge.call({ op: 'consumed', threadId }); } catch { /* intent expires with this frame */ }
      }
    });
  } else {
    refresh.disabled = unsignedRefresh.disabled = true;
    syncControls();
  }
})();
