// W5 serves the isolated HTML through the host. Never inspect parent DOM or
// credentials. The child has an opaque origin; the parent does not.
export function bridge(...allowed) {
  return function request(intent, fields = {}) {
    if (!allowed.includes(intent) || window.parent === window)
      return Promise.reject(new Error('请在 Clowder 中打开插件。'))
    if (fields === null || typeof fields !== 'object' || Array.isArray(fields))
      return Promise.reject(new TypeError('请求参数无效。'))
    if ('pluginId' in fields) return Promise.reject(new Error('pluginId 由宿主管理，插件不能指定。'))
    const host =
      location.origin !== 'null'
        ? location.origin
        : document.referrer
          ? new URL(document.referrer).origin
          : null
    if (!host || host === 'null') return Promise.reject(new Error('无法确认宿主来源。'))
    const requestId = Array.from(crypto.getRandomValues(new Uint32Array(4)), (n) => n.toString(16)).join('-')
    return new Promise((resolve, reject) => {
      const finish = (error, result) => {
        clearTimeout(timer)
        window.removeEventListener('message', receive)
        if (error) reject(error)
        else resolve(result)
      }
      function receive(event) {
        if (event.source !== window.parent || event.origin !== host) return
        const data = event.data
        if (!data || typeof data !== 'object' || Array.isArray(data) || data.requestId !== requestId) return
        if (typeof data.ok !== 'boolean')
          return finish(new Error('宿主响应格式无效。', { cause: data }))
        if (data.ok) {
          if (!Object.prototype.hasOwnProperty.call(data, 'result'))
            return finish(new Error('宿主响应格式无效。', { cause: data }))
          return finish(null, data.result)
        }
        const reason = typeof data.result === 'string' && data.result ? data.result : '宿主操作失败。'
        finish(new Error(reason, { cause: data.result }))
      }
      const timer = setTimeout(
        () => finish(new Error('宿主响应超时，请稍后再试。')),
        intent === 'openWork' ? 120000 : 12000,
      )
      window.addEventListener('message', receive)
      try {
        window.parent.postMessage({ ...fields, intent, requestId }, host)
      } catch (error) {
        finish(new Error('宿主通信失败，请重新打开插件。', { cause: error }))
      }
    })
  }
}

const preference = matchMedia('(prefers-color-scheme: dark)')
function applyTheme() {
  const params = new URLSearchParams(location.search)
  const theme = params.get('theme')
  document.documentElement.dataset.theme = ['light', 'dark'].includes(theme)
    ? theme
    : preference.matches
      ? 'dark'
      : 'light'
  if (params.get('uiStyle') === 'catcafe') document.documentElement.dataset.uiStyle = 'catcafe'
}
applyTheme()
preference.addEventListener('change', applyTheme)
