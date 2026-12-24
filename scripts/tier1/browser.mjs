import { chromium } from 'playwright-core'
import { readFile } from 'node:fs/promises'

const base = 'https://air.test'
const MAX_STATE_BYTES = 128 * 1024
const encode = (value) => JSON.stringify(value).replace(/</g, '\\u003c')

function frameCSP(id) {
  const own = ' ' + base + '/api/v1/plugins/' + id + '/view/'
  return [
    'sandbox allow-scripts',
    "default-src 'none'",
    "base-uri 'none'",
    "form-action 'none'",
    "frame-src 'none'",
    "object-src 'none'",
    "connect-src 'none'",
    "frame-ancestors 'self'",
    "script-src 'unsafe-inline'" + own,
    "style-src 'unsafe-inline'" + own,
    "img-src data:" + own,
    "font-src data:" + own,
  ].join('; ') + ';'
}

// No listener or external connection. Use the production build under the
// opaque-origin sandbox from plugins.go and route every request, including
// failed attempts.
export async function mount(
  t,
  id,
  {
    context = {},
    file,
    theme = 'light',
    width = 840,
    height = 640,
    standalone = false,
    respond,
    source,
  } = {},
) {
  const browser = await chromium.launch({
    executablePath:
      process.env.CHROME_PATH ||
      (process.platform === 'win32' ? 'C:/Program Files/Google/Chrome/Application/chrome.exe' : undefined),
    headless: true,
    args: ['--force-device-scale-factor=2'],
  })
  t.after(() => browser.close())
  const page = await browser.newPage({
    viewport: { width, height },
    colorScheme: theme,
    deviceScaleFactor: 2,
  })
  const html =
    source ?? (await readFile(new URL('../../plugins/' + id + '/dist/index.html', import.meta.url), 'utf8'))
  const requests = [],
    errors = []
  page.on('pageerror', (err) => errors.push(err.message))
  page.setDefaultTimeout(10000)
  const url = base + '/api/v1/plugins/' + id + '/view/dist/index.html'
  const csp = frameCSP(id)
  let pluginState = null
  if (!standalone) {
    await page.exposeFunction('__setHostState', (value) => {
      if (value === null || typeof value === 'string') pluginState = value
    })
    if (typeof respond === 'function') await page.exposeFunction('testReply', respond)
  }
  const parentHTML = () =>
    '<!doctype html><style>*{margin:0;border:0}html,body{height:100%}iframe{display:block;width:100%;height:100%}</style>' +
    '<script>' +
    `window.pluginState=${encode(pluginState)};` +
    `window.context=${encode(context)};` +
    `window.sourceFile=${encode(file ?? null)};` +
    `window.noAutoReply=${respond === null};` +
    `window.calls=[];window.exportedBase64=null;` +
    `function defaultReply(m){` +
    `if(!m||typeof m!=="object")return null;` +
    `if(m.intent==="readScopedContext")return {ok:true,result:window.context};` +
    `if(m.intent==="openWork")return {ok:true,result:{workId:"new-version"}};` +
    `if(m.intent==="readPluginState")return {ok:true,result:{value:window.pluginState}};` +
    `if(m.intent==="writePluginState"){` +
    `if(!Object.prototype.hasOwnProperty.call(m,"value")||(m.value!==null&&typeof m.value!=="string"))return {ok:false,result:"参数无效"};` +
    `if(typeof m.value==="string"&&new TextEncoder().encode(m.value).byteLength>${MAX_STATE_BYTES})return {ok:false,result:"内容超过上限"};` +
    `window.pluginState=m.value;return {ok:true,result:null};}` +
    `return {ok:true,result:null};}` +
    `window.addEventListener("message",async(e)=>{` +
    `const frame=document.querySelector("iframe");` +
    `if(!frame||e.source!==frame.contentWindow||e.origin!=="null")return;` +
    `const m=e.data;window.calls.push(m);` +
    `const input=window.sourceFile;` +
    `if(input)window.context.file={...input,bytes:Uint8Array.from(atob(input.bytes),(c)=>c.charCodeAt(0)).buffer};` +
    `if(m.intent==="openWork"){let text="";const bytes=new Uint8Array(m.bytes);` +
    `for(let i=0;i<bytes.length;i+=8192)text+=String.fromCharCode(...bytes.subarray(i,i+8192));` +
    `window.exportedBase64=btoa(text);}` +
    `let data;` +
    `if(m.intent==="openWork"&&window.workReply)data=window.workReply;` +
    `else if(window.noAutoReply)data=null;` +
    `else if(typeof window.testReply==="function"){const reply=await window.testReply(m);data=reply===undefined?defaultReply(m):reply;}` +
    `else data=defaultReply(m);` +
    `if(data){` +
    `if(m.intent==="writePluginState"&&data.ok===true&&data.result===null&&(m.value===null||typeof m.value==="string")){` +
    `window.pluginState=m.value;await window.__setHostState(m.value);}` +
    `e.source.postMessage({requestId:m.requestId,...data},"*");}` +
    `});` +
    '</script><iframe sandbox="allow-scripts" src="' +
    url +
    '"></iframe>'
  await page.route('**/*', async (route) => {
    const target = route.request().url()
    if (target === base + '/')
      return route.fulfill({ contentType: 'text/html; charset=utf-8', body: parentHTML() })
    if (target === url)
      return route.fulfill({
        contentType: 'text/html; charset=utf-8',
        body: html,
        headers: standalone ? {} : { 'content-security-policy': csp, 'referrer-policy': 'no-referrer' },
      })
    requests.push(target)
    await route.abort()
  })
  if (standalone) {
    await page.goto(url)
    return { page, frame: page.mainFrame(), requests, errors }
  }
  await page.goto(base)
  const frame = page.frames().find((f) => f.parentFrame())
  await frame.waitForURL(url)
  await frame.locator('#app > *').first().waitFor({ state: 'attached' })
  return { page, frame, requests, errors }
}
