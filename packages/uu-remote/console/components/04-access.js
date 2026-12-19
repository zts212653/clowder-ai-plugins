// Channel chooser for the Clowder console. Management RPCs stay in the owner panel.
(() => {
  const titles = { lan: '局域网', named: 'Cloudflare', server: '公网服务器', uu: '网易 UU' };
  const hints = {
    lan: '同一 Wi-Fi · 手机浏览器',
    named: '自有域名 · HTTPS',
    server: 'SSH 转发 · HTTPS',
    uu: '远程桌面 · 原生竖屏',
  };
  const paths = {
    lan: 'M3 9Q12 1 21 9M6 13Q12 7 18 13M9 17Q12 14 15 17M12 20h.01',
    named: 'M6 18a4 4 0 0 1 0-8 6 6 0 0 1 12 1 3.5 3.5 0 0 1 0 7Z',
    server: 'M3 4h18v6H3zM3 14h18v6H3zM7 7h1M7 17h1',
    uu: 'M7 2h10v20H7zM11 18h2M10 5h4',
  };
  const esc = (value) =>
    String(value ?? '').replace(
      /[&<>"']/g,
      (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c],
    );
  const button = (id, label, kind = '') =>
    `<button type="button" data-do="${id}" class="${kind}">${esc(label)}</button>`;
  const field = (id, label, placeholder = '', type = 'text', value = '') =>
    `<label>${label}<input data-field="${id}" type="${type}" value="${esc(value)}" placeholder="${esc(placeholder)}" autocomplete="${type === 'password' ? 'new-password' : 'off'}" maxlength="512"></label>`;
  let active;
  window.__CLOWDER_ACCESS__ = function openAccess(rpc, wizard) {
    if (active?.open) return;
    const dialog = (active = document.createElement('dialog'));
    dialog.className = 'cc-access';
    dialog.setAttribute('aria-labelledby', 'cc-access-title');
    dialog.innerHTML = `<header><div><small>Clowder · 远程接入</small><h2 id="cc-access-title">带猫出门</h2></div>${button('close', '关闭')}</header>
      <div class="ca-body"><section aria-live="polite">正在检查接入状态…</section></div>
      <footer><span role="status"></span>${button('refresh', '刷新')}</footer>`;
    document.body.append(dialog);
    dialog.showModal();
    const body = dialog.querySelector('.ca-body');
    const note = dialog.querySelector('[role=status]');
    const value = (id) => dialog.querySelector('[data-field="' + id + '"]')?.value.trim() || '';
    const api = (name, params) => rpc('access-' + name, params || {});
    let state,
      pairing,
      cloud,
      lan = [],
      view,
      working = false,
      timer,
      lastServer;
    function cancelPair() {
      if (pairing) void api('cancel', { id: pairing.id }).catch(() => {});
      pairing = null;
    }
    dialog.addEventListener('close', () => {
      clearTimeout(timer);
      cancelPair();
      dialog.remove();
      if (active === dialog) active = null;
    });
    function choices() {
      return `<h3>选择接入方式</h3><div class="ca-grid">${Object.keys(titles)
        .map(
          (id) => `
        <button type="button" data-do="${id}" aria-pressed="${view === id}">
        <svg viewBox="0 0 24 24" aria-hidden="true"><path d="${paths[id]}"/></svg>
        <strong>${titles[id]}</strong><small>${hints[id]}</small></button>`,
        )
        .join('')}</div>`;
    }
    function setup() {
      if (view === 'lan') {
        if (!lan.length) return '<p>没有找到可用的私有 IPv4 地址。请连接家庭网络，然后刷新。</p>';
        return `<label>电脑网卡<select data-field="address">${lan.map((a) => `<option value="${esc(a.address)}" ${a.address === state.channel?.address ? 'selected' : ''}>${esc(a.name)} · ${esc(a.address)}</option>`).join('')}</select></label>
          <p>手机和电脑需在同一网络。HTTP 不加密，仅在可信的私人网络使用。不要将该端口映射到公网。</p>
          ${button('start', '开启局域网接入', 'primary')}`;
      }
      if (view === 'named') {
        if (state.login === 'waiting')
          return (
            '<p>请在本机浏览器中登录 Cloudflare，选择要授权的域名。完成后这里会自动刷新。</p>' +
            button('login-cancel', '取消登录')
          );
        if (cloud?.status === 'install') return '<p>请安装 cloudflared 并加入 PATH，然后重启宿主。</p>';
        const login =
          (state.login === 'failed'
            ? '<p class="ca-warn">授权未完成，请重试或在终端运行 <code>cloudflared tunnel login</code> 后刷新。</p>'
            : '') + button('login', cloud?.status === 'ready' ? '授权其他域名' : '登录 Cloudflare');
        if (cloud?.status !== 'ready')
          return (
            '<p>在本机浏览器授权你的域名。若没有弹出浏览器，可在本机终端运行 <code>cloudflared tunnel login</code> 后刷新。</p>' +
            login
          );
        const existing = cloud.tunnels.filter((t) => t.usable).map((t) => t.hostname);
        return `<p>已授权 · ${esc(cloud.zones.join('、'))}</p>
          <label>隧道子域名<input list="ca-domains" data-field="hostname" placeholder="cats.example.com" value="${esc(existing[0])}"></label>
          <datalist id="ca-domains">${existing.map((h) => `<option value="${esc(h)}"></option>`).join('')}</datalist>
          <p>优先复用已有隧道。新子域将创建隧道和 DNS 记录，停止接入会保留这些资源。</p>${button('start', '连接 Cloudflare', 'primary')} ${login}`;
      }
      if (view === 'server') {
        if (state.deploying && !state.deploying.error)
          return `<p>正在部署 · ${esc(state.deploying.step)}，可关闭此窗口稍后查看。</p>`;
        if (state.server)
          return `<p>${esc(state.server.hostname)} → 127.0.0.1:${esc(state.server.remotePort)} · ${state.server.managed ? '托管 Caddy' : '已有反代'}</p>
          ${button('start', '开启 SSH 转发', 'primary')} ${button('detach', '解除配置', 'danger')}`;
        return `<p>先在本机验证 SSH 主机指纹并配置免交互登录。只支持主机别名或可选的 -p 端口。</p>
          ${field('command', 'SSH 连接命令', 'ssh my-server', 'text', lastServer)}
          ${button('inspect', '检测已有反向代理')}
          ${field('hostname', '对外 HTTPS 地址（不含协议）', 'cats.example.com')}
          ${field('remotePort', '服务器回环端口', '例如 15432', 'number')}
          <p>请保持原始 Host 头，并将 HTTPS 请求转发到上述服务器回环端口。</p>
          ${button('attach', '保存已有反代', 'primary')}
          <details><summary>空服务器 · 安装 Caddy</summary><p>仅用于你管理的空 Linux 服务器。需要管理员权限、可用的 80 和 443 端口。会安装软件、写入站点并申请 sslip.io 证书。</p>${button('deploy', '部署到空服务器', 'danger')}</details>`;
      }
      return '';
    }
    function running() {
      return `<div class="ca-box"><h3>${esc(titles[state.channel.kind])} · 已启动</h3><p>${esc(state.origin)}</p>
        ${button('pair', pairing ? '换一个配对码' : '配对设备', 'primary')} ${button('stop', '停止接入', 'danger')} ${button('copy', '复制地址')}
        ${
          pairing
            ? `<div class="ca-pair"><img src="${esc(pairing.qr)}" alt="配对地址二维码"><div><strong>用手机浏览器扫码</strong><p>输入下方配对码${state.protected ? '和接入口令' : ''}</p>
          <code>${esc(pairing.code)}</code><p data-time></p><p class="ca-warn" data-attempts role="alert" hidden></p>${button('cancel', '取消配对')}</div></div>
          <p>${esc(pairing.url)} · 请仅配对自己的设备，配对后可读写会话、停止任务和审批。</p>`
            : ''
        }</div>
          <p>切换浏览器通道前请停止当前接入。${button('uu', '打开 UU 竖屏向导')}</p>`;
    }
    function draw() {
      if (!dialog.open) return;
      const error = state.error || state.deploying?.error;
      body.innerHTML = `${error ? `<p class="ca-warn">${esc(error)}</p>` : ''}
        ${!state.active && state.restoreEnabled ? button('stop', '关闭自动恢复', 'danger') : ''}
        ${state.active ? running() : choices() + (view ? '<div class="ca-box">' + setup() + '</div>' : '')}
        <div class="ca-row"><div><strong>微信提醒</strong><small>审批、提问与任务完成</small></div>${button('wechat', '设置提醒')}</div>
        <details ${state.devices.length ? 'open' : ''}><summary>已配对设备 · ${state.devices.length}</summary>
        ${state.devices.map((d, i) => `<div class="ca-row"><div><strong>${esc(d.name)}</strong><small>${esc(d.origin)} · ${esc(new Date(d.lastSeenAt).toLocaleString())}</small></div>${button('revoke-' + i, '撤销', 'danger')}</div>`).join('') || '<p>开启浏览器接入后，在这里管理手机授权。</p>'}</details>
        <details><summary>服务设置 · 端口 ${state.port} · ${state.protected ? '已设置口令' : '未设置口令'}</summary>
        ${field('port', '网关端口（独立于本机巡检页）', '', 'number', state.port)}${button('configure', '保存端口')}
        ${field('key', '配对口令', '仅新配对时验证', 'password')}${button('key', '保存口令')} ${state.protected ? button('clear-key', '清除口令', 'danger') : ''}
        <p>修改口令会取消当前配对码。已有设备请单独撤销。已启动的通道会在插件重启后尝试恢复。</p></details>`;
      tick();
    }
    function tick(remaining = state?.remaining) {
      const attempts = dialog.querySelector('[data-attempts]');
      if (attempts) {
        attempts.hidden = !Number.isInteger(remaining) || remaining >= 5;
        const message = attempts.hidden ? '' : '配对信息有误，还能尝试 ' + remaining + ' 次';
        if (attempts.textContent !== message) attempts.textContent = message;
      }
      const label = dialog.querySelector('[data-time]');
      if (label && pairing) {
        const left = Math.max(0, Math.ceil((pairing.expiresAt - Date.now()) / 1000));
        label.textContent = '剩余 ' + Math.floor(left / 60) + ':' + String(left % 60).padStart(2, '0');
      }
    }
    function schedule() {
      clearTimeout(timer);
      if (
        !dialog.open ||
        (!pairing &&
          !state?.active &&
          (!state?.deploying || state.deploying.error) &&
          !state?.busy &&
          state?.login !== 'waiting')
      )
        return;
      timer = setTimeout(
        async () => {
          if (working) return;
          const old = state;
          try {
            const next = await api('status');
            if (working || old !== state || !dialog.open) return;
            if (old.protected !== next.protected && !pairing) {
              state = next;
              draw();
              return;
            }
            if (old.login === 'waiting' && next.login !== 'waiting' && view === 'named') {
              const zones = await api('cloud');
              if (working || old !== state || !dialog.open) return;
              cloud = zones;
              state = next;
              note.textContent = next.login === 'ready' ? '已授权，请选择子域名' : '授权未完成';
              draw();
            } else if (pairing && (next.pending !== pairing.id || Date.now() >= pairing.expiresAt)) {
              const paired = next.devices.some((d) => !old.devices.some((o) => o.id === d.id));
              cancelPair();
              note.textContent = paired ? '已配对，手机可以使用了' : '配对码已失效，请重新生成';
              state = next;
              draw();
            } else if (
              old.login !== next.login ||
              old.active !== next.active ||
              old.origin !== next.origin ||
              old.busy !== next.busy ||
              old.deploying?.step !== next.deploying?.step ||
              old.deploying?.error !== next.deploying?.error ||
              old.devices.map((d) => d.id).join() !== next.devices.map((d) => d.id).join()
            ) {
              state = next;
              draw();
            } else tick(next.remaining);
          } catch {
            note.textContent = '连接中断，请刷新检查';
          } finally {
            schedule();
          }
        },
        pairing ? 1000 : 3500,
      );
    }

    async function run(action) {
      if (action === 'close') {
        dialog.close();
        return;
      }
      if (working) return;
      if (action === 'copy') {
        const url = pairing?.url || state.origin;
        try {
          await navigator.clipboard.writeText(url);
          note.textContent = pairing ? '已复制配对地址，不含配对码' : '已复制入口地址';
        } catch {
          note.textContent = '请手动复制 ' + url;
        }
        return;
      }
      if (action === 'uu' || action === 'wechat') {
        dialog.close();
        wizard(action === 'uu' ? 1 : 3);
        return;
      }
      working = true;
      clearTimeout(timer);
      note.textContent = '处理中…';
      body.setAttribute('aria-busy', 'true');
      body.inert = true;
      try {
        let message = '';
        if (['lan', 'named', 'server', 'refresh'].includes(action)) {
          state = await api('status');
          if (action !== 'refresh') view = action;
          else if (!view && !state.active)
            view =
              state.login === 'waiting' ? 'named' : state.deploying || state.server ? 'server' : state.channel?.kind;
          if (!state.active && view === 'lan') lan = await api('lan');
          if (!state.active && view === 'named') cloud = await api('cloud').catch(() => ({ status: 'unavailable' }));
          if (pairing && state.pending !== pairing.id) pairing = null;
        } else if (action === 'pair') {
          pairing = await api('pair');
          state.remaining = 5;
          if (!dialog.open) {
            cancelPair();
            return;
          }
        } else if (action === 'cancel') cancelPair();
        else if (action === 'inspect') {
          const info = await api('inspect', { command: value('command') });
          for (const k of ['hostname', 'remotePort']) dialog.querySelector('[data-field="' + k + '"]').value = info[k];
          note.textContent = info.detected ? '已找到反代，请核对' : '仅为建议值，请先配置反代';
          return;
        } else {
          let op = action,
            input = {};
          let prompt = '';
          if (action === 'login') {
            prompt = '打开本机浏览器进行 Cloudflare 授权？凭据将保存在插件数据目录。';
          } else if (action === 'start') {
            input = { kind: view, address: value('address'), hostname: value('hostname') };
            prompt =
              view === 'lan'
                ? '允许可信局域网内的设备通过未加密 HTTP 配对？'
                : view === 'named'
                  ? '连接 ' + input.hostname + '？需要时会新建隧道和 DNS 记录。'
                  : '启动到已保存服务器的 SSH 反向转发？';
          } else if (action === 'stop') {
            prompt = '停止接入并断开手机？设备授权将保留。';
          } else if (action === 'attach' || action === 'deploy') {
            lastServer = value('command');
            input = { command: lastServer, hostname: value('hostname'), remotePort: Number(value('remotePort')) };
            prompt =
              action === 'attach'
                ? '连接并检查此服务器的转发端口？'
                : '确认对 ' + lastServer + ' 使用管理员权限安装 Caddy、写入站点并申请证书？';
          } else if (action === 'detach') {
            op = 'undeploy';
            prompt = state.server.managed
              ? '从服务器移除本插件的 Caddy 站点并解除配置？'
              : '解除转发配置？已有反向代理会保留。';
          } else if (action.startsWith('revoke-')) {
            const device = state.devices[Number(action.slice(7))];
            op = 'revoke';
            input.id = device.id;
            prompt = '撤销 ' + device.name + ' 的访问权限？';
          } else if (action === 'configure') {
            input.port = Number(value('port'));
            if (state.active) prompt = '切换端口将断开当前连接，确认更改？';
          } else if (action === 'key') {
            input.key = dialog.querySelector('[data-field="key"]').value;
          } else if (action === 'clear-key') prompt = '取消新设备配对的附加口令？';
          else return;
          if (prompt && !window.confirm(prompt)) {
            note.textContent = '已取消';
            return;
          }
          input.confirmed = true;
          state = await api(op, input);
          if (action === 'stop') view = null;
          if (state.pending !== pairing?.id) pairing = null;
          message = action === 'attach' ? '已保存，请开启 SSH 转发' : action === 'deploy' ? '正在部署' : '已更新';
        }
        draw();
        note.textContent = message || (state.active ? '接入已启动' : '浏览器接入未开启');
      } catch (e) {
        note.textContent = e.message || '操作失败，请重试';
        if (!state)
          body.innerHTML =
            '<p>无法获取接入状态，请刷新重试。仍可使用以下功能。</p>' +
            button('uu', '网易 UU') +
            ' ' +
            button('wechat', '微信提醒');
      } finally {
        working = false;
        body.inert = false;
        body.removeAttribute('aria-busy');
        schedule();
      }
    }
    dialog.addEventListener('click', (event) => {
      const action = event.target.closest('[data-do]')?.dataset.do;
      if (action) void run(action);
    });
    void run('refresh');
  };
})();
