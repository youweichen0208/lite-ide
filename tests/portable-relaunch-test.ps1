param([Parameter(Mandatory=$true)][string]$PortableExe)
$ErrorActionPreference = 'Stop'
. "$PSScriptRoot/lib/windows-package.ps1"
$base = Join-Path $env:RUNNER_TEMP ("lite-ide-portable-test-" + [guid]::NewGuid())
New-Item -ItemType Directory -Path $base | Out-Null
$userData = Join-Path $base 'profile'
$env:LITE_IDE_DATA_DIR = Join-Path $base 'data'
$env:LITE_IDE_CWD = $base
$env:LITE_IDE_OFFLINE = '1'
$launchers = @()
try {
  $first = Start-Process $PortableExe -ArgumentList "--user-data-dir=$userData" -PassThru
  $launchers += $first
  $main = $null
  $startup = [Diagnostics.Stopwatch]::StartNew()
  while ($startup.Elapsed.TotalSeconds -lt $liteIdePackageTimeoutSeconds) {
    if ($first.HasExited) { throw "First portable launcher exited early with code $($first.ExitCode)" }
    $main = Get-CimInstance Win32_Process -Filter "name='lite-ide.exe'" | Where-Object { $_.CommandLine -like "*$userData*" -and $_.CommandLine -notlike '*--type=*' } | Select-Object -First 1
    if ($main) { break }
    Start-Sleep -Seconds 1
  }
  if (-not $main) { throw 'First portable app never started' }
  $appDir = Split-Path $main.ExecutablePath
  $entry = Join-Path $appDir 'resources/app/dist/server/index.js'
  if (-not (Test-Path $entry)) { throw "Missing server entry on first launch: $entry" }
  Write-Host "First launch server entry exists: $entry"
  node tests/packaged-server-start-test.mjs "$appDir/lite-ide.exe" "$appDir/resources/app"
  if ($LASTEXITCODE -ne 0) { throw 'First portable server did not start' }
  $second = Start-Process $PortableExe -ArgumentList "--user-data-dir=$userData" -PassThru
  $launchers += $second
  Wait-LiteIdePackageExit $second 'Second portable launcher'
  if (-not (Get-Process -Id $main.ProcessId -ErrorAction SilentlyContinue)) { throw 'First app exited during relaunch' }
  if (-not (Test-Path $entry)) { throw "ERR_MODULE_NOT_FOUND after relaunch: $entry" }
  node tests/packaged-server-start-test.mjs "$appDir/lite-ide.exe" "$appDir/resources/app"
  if ($LASTEXITCODE -ne 0) { throw 'Portable server cannot restart after relaunch' }
  Write-Host 'PASS portable relaunch preserves running app modules'
} finally {
  foreach ($launcher in $launchers) {
    if (-not $launcher.HasExited) { taskkill /PID $launcher.Id /T /F | Out-Null }
  }
}
