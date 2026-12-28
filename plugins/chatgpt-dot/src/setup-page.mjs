import { ensurePairing, isConnected } from "./state.mjs";

const PLUGIN = "Clowder Dot"; // the name to give it in ChatGPT
const escape = (value) => String(value).replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);

export function subscribeMessage({ attemptId, code }) {
  return `请用 ${PLUGIN} 插件把这个对话连接到 Clowder AI。请实际调用 events/subscribe 订阅 dot.summoned，参数为 attempt_id=${attemptId}，pairing_code=${code}。以后每次收到事件：先调用 dot_read_source 读取原消息，完成其中的请求，再调用 dot_reply 把完整答复发回。请现在完成订阅，不要只解释操作步骤。`;
}

/** Coming back from ChatGPT shows the new status, unless an address is being typed. */
const RELOAD = `document.addEventListener("visibilitychange",()=>{const{url}=document.forms[0];if(!document.hidden&&url.value===url.defaultValue)location.reload()})`;

export function setupPage(state, error = "") {
  const connected = isConnected(state);
  const copy = (id, rows, value) => `<textarea id="${id}" readonly rows="${rows}">${escape(value)}</textarea><button type="button" data-copy="${id}">复制</button>`;
  const steps = state.publicUrl
    ? `<h2>第一步：在 ChatGPT 添加插件</h2>
<p>在浏览器里做。ChatGPT 桌面 App 里的 MCP 设置连不上这里。</p>
<ol>
<li>打开 <a href="https://chatgpt.com/plugins" target="_blank" rel="noreferrer">chatgpt.com/plugins</a>。如果那里有以前加的 <b>${PLUGIN}</b>，先删掉它，免得两个同名的选错。</li>
<li>点右上角的 <b>+</b>（有的版本写着“添加”）→ <b>Add custom MCP server</b>。</li>
<li>名字填 <b>${PLUGIN}</b>；连接方式选 <b>Server URL</b>，粘贴下面这行；认证选 <b>No authentication</b>。</li>
<li>勾上 <b>I understand and want to continue</b>，点 <b>Create as a plugin</b>，再安装它。</li>
</ol>
${copy("url", 2, `${state.publicUrl}?token=${state.token}`)}
<p>这行地址里带着密码，不要发给别人。</p>
<h2>第二步：订阅</h2>
<ol>
<li>打开你的 dot 的对话。没有 dot 的话，在 <a href="https://chatgpt.com" target="_blank" rel="noreferrer">chatgpt.com</a> 切到 <b>Work</b> 新建一个对话。以后你在猫咖 @Dot，都由这个对话来回答，别删掉它。</li>
<li>输入 <b>@</b> 选中 <b>${PLUGIN}</b>，再粘贴下面这段发送。</li>
<li>按提示允许订阅。它第一次答复时，ChatGPT 可能还会问是否允许用 dot_reply 发回来，也点允许。</li>
</ol>
${copy("message", 6, subscribeMessage(ensurePairing(state)))}
<p>这段话 30 分钟内有效，过期刷新本页即可。</p>`
    : "";
  return `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><title>连接 ChatGPT Dot</title>
<style>body{font:16px/1.7 system-ui;max-width:680px;margin:48px auto;padding:0 20px;color:#1c1c1c;background:#fff}textarea,input{width:100%;box-sizing:border-box;font:13px/1.5 ui-monospace,monospace;padding:10px;border:1px solid #bbb;border-radius:8px;color:inherit;background:transparent}button{margin-top:8px;padding:7px 16px;border:1px solid #888;border-radius:8px;background:transparent;color:inherit;font:inherit;cursor:pointer}h2{margin-top:36px;font-size:19px}.status{padding:12px 16px;border-radius:8px;background:#f0f0ee}@media(prefers-color-scheme:dark){body{color:#eee;background:#181818}.status{background:#292929}a{color:#8bb8ff}}</style>
<h1>连接 ChatGPT Dot</h1>
<p class="status" role="status">${connected ? `已连接。回到猫咖直接 @Dot 就行。${state.lastReplyAt ? `上次回复：${escape(new Date(state.lastReplyAt).toLocaleString("zh-CN"))}` : "还没有收到过回复，可以先发一条试试。"}` : state.subscription ? "连接已过期，重做第二步就行。" : "还没有连接。"}</p>
${error ? `<p role="alert">${escape(error)}</p>` : ""}
${connected ? `<details><summary>重新连接</summary>${steps}</details>` : steps}
<h2>公网地址</h2>
<p>ChatGPT 通过它找到这台电脑。隧道要把这个地址的 /mcp 转到 127.0.0.1:3047。</p>
<form method="post" action="/public-url"><input name="url" aria-label="公网地址" value="${escape(state.publicUrl)}" placeholder="https://dot.example.com/mcp"><button>保存</button></form>
<script>document.addEventListener("click",async(event)=>{const id=event.target.dataset?.copy;if(!id)return;await navigator.clipboard.writeText(document.getElementById(id).value);event.target.textContent="已复制"});${connected || error ? "" : RELOAD}</script></html>`;
}
