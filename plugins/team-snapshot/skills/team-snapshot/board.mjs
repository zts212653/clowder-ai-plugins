import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { realpathSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const escape = text => String(text).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;')

export function render(topics, now = Date.now()) {
  const loads = new Map(), seen = new Set(), rows = []
  let active = 0, errors = 0, replies = 0, quiet = 0
  for (const topic of topics) {
    if (!topic.topicId || seen.has(topic.topicId)) continue
    seen.add(topic.topicId)
    const members = new Map()
    for (const agent of topic.activeAgents ?? []) {
      if (agent.channel === 'public' && agent.agentId) members.set(agent.agentId, agent)
    }
    const error = topic.status === 'error', reply = topic.status === 'needs_reply'
    if (!members.size && !error && !reply) continue
    if (members.size) active++
    if (error) errors++
    if (reply) replies++
    const names = [], filters = []
    for (const [id, agent] of members) {
      if (!loads.has(id)) loads.set(id, { key: `m${loads.size}`, name: agent.displayName || id, count: 0 })
      const load = loads.get(id)
      load.count++
      filters.push(load.key)
      const last = Date.parse(agent.lastEventAt || agent.startedAt)
      const minutes = last > 0 ? Math.floor((now - last) / 60000) : 0
      const silent = minutes >= 2
      if (silent) quiet++
      names.push(`<span>${escape(load.name)}${id === topic.leadAgentId ? ' · 统筹' : ''}${silent ? ` <em>${minutes} 分钟无新事件</em>` : ''}</span>`)
    }
    const state = error ? 'error' : reply ? 'reply' : 'active'
    const title = topic.title || '未命名话题'
    const shortId = String(topic.topicId).slice(0, 8)
    rows.push({ priority: error ? 0 : reply ? 1 : 2, html: `<article data-tags="${state} ${filters.join(' ')}"><b>${error ? '出错' : reply ? '等回复' : '公屏运行'}</b><strong>${escape(title)}</strong> <small>${escape(shortId)}</small><div>${names.join('')}</div></article>` })
  }
  const tab = (key, label, n) => `<button data-filter="${key}" aria-pressed="${key === 'all'}">${escape(label)} <i>${n}</i></button>`
  const people = [...loads.values()].sort((a,b) => b.count - a.count).map(a => tab(a.key, a.name, a.count)).join('')
  return `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta http-equiv="Content-Security-Policy" content="default-src 'none';style-src 'unsafe-inline';script-src 'unsafe-inline'"><title>多猫协作快照</title>
<style>
@layer fallback{:root{color-scheme:light dark}}:root{--accent:light-dark(#086966,#83d6cd);--line:var(--hairline-strong,light-dark(#d3deda,#394744))}body{font:14px/1.6 system-ui;margin:12px;color:var(--ink,CanvasText);background:var(--paper,Canvas);overflow-wrap:anywhere}h2{font-size:18px;margin:0}small,p{font-size:12px;opacity:.76}nav,article div{display:flex;flex-wrap:wrap;gap:6px;margin:6px 0}button,span{font:inherit;color:inherit;border:1px solid var(--line);background:none;padding:4px 9px;border-radius:9px;max-width:100%;overflow-wrap:anywhere}button{cursor:pointer}button[aria-pressed=true]{background:var(--accent);color:var(--paper,Canvas)}i{font-style:normal;font-weight:700}article{padding:10px 0;border-top:1px solid var(--line)}b{color:var(--accent);margin-right:10px;font-size:12px}article[data-tags^=error] b,em{color:var(--danger,light-dark(#ac3817,#ffab8a));font-style:normal}span{font-size:12px}strong{font-size:15px}
</style><h2>多猫协作快照</h2><small>${new Date(now).toLocaleString('zh-CN')} · 非实时</small>
<p>${loads.size} 名公屏成员 · ${active} 个运行话题 · ${quiet} 个静默席位</p>
<nav>${tab('all','全部',rows.length)}${tab('error','出错',errors)}${tab('reply','等回复',replies)}</nav><nav>${people}</nav>
<main>${rows.sort((a,b)=>a.priority-b.priority).map(r=>r.html).join('')}</main><p id="empty" ${rows.length ? 'hidden' : ''}>当前范围内没有匹配话题</p>
<p>仅显示本次可见范围${topics.length >= 100 ? '（已达上限，可能不完整）' : ''}，不含私聊成员。成员数字为参与话题数。静默满 2 分钟仅表示没有新事件。</p>
<script>for(const button of document.querySelectorAll('button'))button.onclick=()=>{
 const key=button.dataset.filter;let count=0
 for(const b of document.querySelectorAll('button'))b.setAttribute('aria-pressed',String(b===button))
 for(const row of document.querySelectorAll('article')){row.hidden=key!=='all'&&!row.dataset.tags.split(' ').includes(key);if(!row.hidden)count++}
 document.getElementById('empty').hidden=count!==0
}</script></html>`
}

if (import.meta.main ?? (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href)) {
  const { CLOWDER_BIN, CLOWDER_VISUAL_DIR, CLOWDER_API_URL } = process.env
  try {
    if (!CLOWDER_BIN || !CLOWDER_VISUAL_DIR || !/^http:\/\/(127\.0\.0\.1|localhost|\[::1\]):\d+\/?$/.test(CLOWDER_API_URL)) throw Error()
    const raw = execFileSync(CLOWDER_BIN, ['peer','list','--include-current','--limit','100','--json'], {windowsHide:true,timeout:15000,maxBuffer:4<<20,stdio:['ignore','pipe','pipe']})
    const { topics } = JSON.parse(raw)
    if (topics !== null && !Array.isArray(topics)) throw Error()
    const html = render(topics ?? [])
    if (Buffer.byteLength(html) > 512 * 1024) throw Error()
    const file = `team-${randomUUID()}.html`
    writeFileSync(join(CLOWDER_VISUAL_DIR,file),html,{flag:'wx',mode:0o600})
    console.log(`::clowder-visual{file="${file}"}`)
  } catch {
    console.error('无法生成快照：检查本机猫咖环境、peer list 响应和图解大小限制。')
    process.exitCode=1
  }
}
