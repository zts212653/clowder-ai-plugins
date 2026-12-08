function escapeAttr(value) {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('"', '&quot;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;');
}

export function buildStandaloneHtml({ csrfToken }) {
  return `<!doctype html>
<html lang="zh-CN" data-mode="standalone" data-csrf="${escapeAttr(csrfToken)}">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1, maximum-scale=1, viewport-fit=cover">
  <title>Clowder · 远程巡检</title>
  <link rel="stylesheet" href="/remote/app.css">
</head>
<body>
  <div id="app"></div>
  <script src="/remote/app.js"></script>
</body>
</html>`;
}

export function buildPdlPanelHtml({ cssText, jsText }) {
  const safeJs = String(jsText).replaceAll('</script', '<\\/script');
  const safeCss = String(cssText).replaceAll('</style', '<\\/style');
  return `<!doctype html>
<html lang="zh-CN" data-mode="pdl-frame">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Clowder · 远程巡检</title>
  <style>${safeCss}</style>
</head>
<body>
  <div id="app"></div>
  <script>${safeJs}</script>
</body>
</html>`;
}
