$ErrorActionPreference = 'Stop'
$pluginDir = [IO.Path]::GetFullPath((Split-Path -Parent $PSScriptRoot))
$stateDir = $env:CLOWDER_PLUGIN_STATE_DIR
if ([string]::IsNullOrWhiteSpace($stateDir)) { $stateDir = Join-Path (Split-Path -Parent $pluginDir) (Join-Path '.state' (Split-Path -Leaf $pluginDir)) }
$exe = Join-Path $pluginDir 'voice-daemon.exe'
if (-not (Test-Path $exe)) {
  $version = (Get-Content (Join-Path $pluginDir 'clowder-plugin.json') -Raw -Encoding UTF8 | ConvertFrom-Json).version
  $arch = if ($env:PROCESSOR_ARCHITECTURE -eq 'ARM64' -or $env:PROCESSOR_ARCHITEW6432 -eq 'ARM64') { 'arm64' } else { 'amd64' }
  $exe = Join-Path (Join-Path $stateDir 'bin') "voice-daemon-v$version-windows-$arch.exe"
}
if (-not (Test-Path $exe)) { $null = & (Join-Path $PSScriptRoot 'install.ps1') }
if (-not (Test-Path $exe)) { [Console]::Error.WriteLine('voice-daemon not installed'); exit 1 }
$proc = Start-Process -FilePath $exe -NoNewWindow -PassThru
$proc.WaitForExit()
exit $proc.ExitCode
