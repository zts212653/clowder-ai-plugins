import { useState } from 'react';
import type { CollectiveV1Binding } from '@collective/contracts';
import { pluginHostFrame } from './plugin-frame-bridge.js';

export function CollectiveResourceGrant({ binding, onClose, onSaved }: {
  binding: CollectiveV1Binding;
  onClose: () => void;
  onSaved: () => void;
}) {
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [scopeId] = useState(() => 'resource-' + crypto.randomUUID().slice(0, 8));
  return (
    <section className="collective-v1-dialog" role="dialog" aria-label="登记只读资料">
      <form onSubmit={async event => {
        event.preventDefault();
        const fields = new FormData(event.currentTarget);
        const frame = pluginHostFrame();
        if (!frame) { setError('请在 Café 内登记资料。'); return; }
        setBusy(true);
        setError('');
        try {
          await frame.request('v1/resource-grant', 'POST', {
            connectionId: binding.connectionId, sessionId: binding.sessionId, bindingId: binding.bindingId,
            catId: binding.catId, scopeId: String(fields.get('scopeId')).trim(),
            worktreeId: String(fields.get('worktreeId')).trim(), path: String(fields.get('path')).trim(),
            displayName: String(fields.get('displayName')).trim(),
          });
          onSaved();
        } catch (cause) { setError(cause instanceof Error ? cause.message : '登记失败，请重试。'); }
        finally { setBusy(false); }
      }}>
        <h2>登记只读 Markdown 摘要</h2>
        <p>成员可按公开名称选取资料。源文件更新后，请重新登记。</p>
        <label>公开资料名称<input name="displayName" maxLength={80} required /></label>
        <label>资料代号<input name="scopeId" defaultValue={scopeId} required /></label>
        <label>本机工作区 ID<input name="worktreeId" required /></label>
        <label>Markdown 相对路径<input name="path" required /></label>
        {error && <p role="alert">{error}</p>}
        <button type="button" onClick={onClose} disabled={busy}>取消</button>
        <button type="submit" disabled={busy}>{busy ? '登记中…' : '登记'}</button>
      </form>
    </section>
  );
}
