import { useEffect, useState } from 'react';
import { z } from 'zod';
import { pluginHostFrame } from './plugin-frame-bridge.js';

const targets = z.object({ targets: z.array(z.object({
  connectionId: z.string(), sessionId: z.string(), title: z.string(),
})) });

export function CollectiveShare() {
  const [rooms, setRooms] = useState<z.infer<typeof targets>['targets']>();
  const [selected, setSelected] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [shared, setShared] = useState(false);
  useEffect(() => {
    const host = pluginHostFrame();
    if (!host) { setError('请从 Café 的消息菜单打开。'); return; }
    let active = true;
    const disposeTheme = host.theme(theme => document.documentElement.dataset.theme = theme);
    void host.request('v1/return-targets').then(value => {
      if (active) setRooms(targets.parse(value).targets);
    }).catch(cause => { if (active) setError(cause.message); });
    return () => { active = false; disposeTheme(); };
  }, []);
  return (
    <main className="entry-wrap">
      <section className="entry-card">
        <h2>发到 Collective</h2>
        {rooms?.length === 0 && <p>请先配对 Café，并加入一个进行中的 Collective 会话。</p>}
        {!rooms && !error && <p role="status">正在读取会话…</p>}
        {rooms && rooms.length > 0 && <form onSubmit={async event => {
          event.preventDefault();
          const room = selected === '' ? undefined : rooms[Number(selected)];
          const host = pluginHostFrame();
          const input = new URLSearchParams(location.search);
          const threadId = input.get('threadId'), messageId = input.get('messageId');
          if (!room || !host || !threadId || !messageId) { setError('原消息或目标会话已不可用。'); return; }
          setBusy(true);
          setError('');
          try {
            await host.request('v1/return-artifact', 'POST', {
              connectionId: room.connectionId, sessionId: room.sessionId, threadId, messageId,
              ...(input.get('blockId') ? { blockId: input.get('blockId') } : {}),
            });
            setShared(true);
          } catch (cause) {
            setError(cause instanceof Error ? cause.message : '发送失败，请重试。');
          } finally { setBusy(false); }
        }}>
          <label>目标会话<select value={selected} onChange={event => setSelected(event.target.value)} required>
            <option value="">请选择</option>
            {rooms.map((room, index) => <option key={room.connectionId + ':' + room.sessionId} value={index}>{room.title}</option>)}
          </select></label>
          <button type="submit" disabled={busy || shared || !selected}>{busy ? '发送中…' : '发送'}</button>
        </form>}
        {shared && <p role="status">已发到选定会话。</p>}
        {error && <p role="alert">{error}</p>}
      </section>
    </main>
  );
}
