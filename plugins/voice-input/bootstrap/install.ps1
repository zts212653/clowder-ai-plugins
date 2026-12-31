$ErrorActionPreference = 'Stop'
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
function Get-ProxyFor([string]$u) {
  $uri = [Uri]$u; $h = $uri.Host.ToLower()
  if ($h -eq 'localhost' -or $h.EndsWith('.localhost') -or $h -eq '::1' -or $h -match '^127\.') { return $null }
  $no = (@($env:NO_PROXY, $env:no_proxy) | Where-Object { $_ }) -join ','
  foreach ($r in ($no -split '[,;\s]+')) {
    $r = $r.Trim().TrimStart('.').ToLower(); if (-not $r) { continue }
    if ($r -eq '*' -or ($r -eq '<local>' -and $h -notmatch '\.')) { return $null }
    $r = ($r -replace '^[a-z]+://', '') -replace '^([^:]+):\d+$', '$1'
    if ($r.Contains('*')) { if ($h -like $r) { return $null }; continue }
    if ($h -eq $r -or $h.EndsWith(".$r")) { return $null }
  }
  $keys = if ($uri.Scheme -eq 'https') { 'HTTPS_PROXY','https_proxy','ALL_PROXY','all_proxy' } else { 'HTTP_PROXY','http_proxy','ALL_PROXY','all_proxy' }
  foreach ($k in $keys) { $v = [Environment]::GetEnvironmentVariable($k); if (-not [string]::IsNullOrWhiteSpace($v)) { $v = $v.Trim(); if ($v -notmatch '://') { $v = "http://$v" }; return $v } }
  return $null
}
function Invoke-Download([string]$u, [string]$o) {
  $p = Get-ProxyFor $u
  if ($p) { Invoke-WebRequest -Uri $u -OutFile $o -UseBasicParsing -Proxy $p; return }
  [Net.WebRequest]::DefaultWebProxy = New-Object Net.WebProxy
  Invoke-WebRequest -Uri $u -OutFile $o -UseBasicParsing
}
$pluginDir = [IO.Path]::GetFullPath((Split-Path -Parent $PSScriptRoot))
$stateDir = $env:CLOWDER_PLUGIN_STATE_DIR
if ([string]::IsNullOrWhiteSpace($stateDir)) { $stateDir = Join-Path (Split-Path -Parent $pluginDir) (Join-Path '.state' (Split-Path -Leaf $pluginDir)) }
if (Test-Path (Join-Path $pluginDir 'voice-daemon.exe')) { Write-Output '{"ok":true}'; exit 0 }
$version = (Get-Content (Join-Path $pluginDir 'clowder-plugin.json') -Raw -Encoding UTF8 | ConvertFrom-Json).version
$arch = if ($env:PROCESSOR_ARCHITECTURE -eq 'ARM64' -or $env:PROCESSOR_ARCHITEW6432 -eq 'ARM64') { 'arm64' } else { 'amd64' }
$asset = "voice-daemon-windows-$arch.exe"
$binDir = Join-Path $stateDir 'bin'
$target = Join-Path $binDir "voice-daemon-v$version-windows-$arch.exe"
if (Test-Path $target) { Write-Output '{"ok":true}'; exit 0 }
$base = $env:CLOWDER_VOICE_RELEASE_BASE_URL
if ([string]::IsNullOrWhiteSpace($base)) { $base = "https://github.com/zts212653/clowder-ai-plugins/releases/download/voice-input-v$version" }
New-Item -ItemType Directory -Force -Path $binDir | Out-Null
$part = "$target.part"
$sums = "$part.sums"
try {
  Invoke-Download "$base/SHA256SUMS.txt" $sums
  $line = Get-Content $sums | Where-Object { ($_.Trim() -split '\s+')[-1].TrimStart('*') -eq $asset } | Select-Object -First 1; Remove-Item $sums -Force
  if (-not $line) { throw "SHA256SUMS missing $asset" }
  $expected = ($line.Trim() -split '\s+')[0].ToLower()
  Invoke-Download "$base/$asset" $part
  if ((Get-FileHash $part -Algorithm SHA256).Hash.ToLower() -ne $expected) { throw "voice-daemon SHA256 mismatch" }
  Move-Item -Force $part $target
} catch {
  if (Test-Path $sums) { Remove-Item $sums -Force }
  if (Test-Path $part) { Remove-Item $part -Force }
  [Console]::Error.WriteLine($_.Exception.Message)
  exit 1
}
Write-Output '{"ok":true}'
