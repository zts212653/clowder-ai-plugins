function escapeAttr(value) {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('"', '&quot;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;');
}

export function buildStandaloneHtml({ csrfToken, paired = false }) {
  return `<!doctype html>
<html lang="zh-CN" data-mode="${paired ? 'paired' : 'standalone'}" data-csrf="${escapeAttr(csrfToken)}">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1, maximum-scale=1, viewport-fit=cover">
  ${paired ? '<link rel="manifest" href="/manifest.webmanifest"><link rel="apple-touch-icon" href="/apple-touch-icon.png"><meta name="theme-color" content="#a9624a">' : ''}
  <title>Clowder · 远程巡检</title>
  <link rel="stylesheet" href="/remote/app.css">
</head>
<body>
  <div id="app"></div>
  <script src="/remote/app.js"></script>
</body>
</html>`;
}
