param([switch]$Restart)
$ErrorActionPreference = 'Stop'
$root = 'C:\DEV-PROJECTS\model-proving-ground-v3'
$port = 8778
$url = "http://127.0.0.1:$port"
$runDir = Join-Path $root '.runs'
New-Item -ItemType Directory -Force -Path $runDir | Out-Null
$outLog = Join-Path $runDir 'v3-server.out.log'
$errLog = Join-Path $runDir 'v3-server.err.log'
$cyber = 'C:\DEV-PROJECTS\pg-cybersec-2026'

$env:Path = [Environment]::GetEnvironmentVariable("Path","Machine") + ";" + [Environment]::GetEnvironmentVariable("Path","User")

function Get-V3Health {
  try { Invoke-RestMethod "$url/api/health" -TimeoutSec 3 } catch { $null }
}

$health = Get-V3Health
if ($health -and ($Restart -or $health.version -ne 'v3.0' -or @($health.staleSources).Count -gt 0)) {
  $conn = Get-NetTCPConnection -State Listen -LocalPort $port -ErrorAction SilentlyContinue | Select-Object -First 1
  if ($conn) {
    Stop-Process -Id $conn.OwningProcess -Force -ErrorAction SilentlyContinue
    for ($i = 0; $i -lt 30; $i++) {
      if (-not (Get-NetTCPConnection -State Listen -LocalPort $port -ErrorAction SilentlyContinue)) { break }
      Start-Sleep -Milliseconds 200
    }
  }
  $health = $null
}

if (-not $health -or -not $health.ok) {
  $env:PG_PORT = "$port"
  $env:PG_CYBERSEC_DIR = $cyber
  $env:PG_NO_OPEN = '1'
  $env:PG_PAUSE_QUEUE = '0'
  $node = (Get-Command node -ErrorAction Stop).Source
  Start-Process -FilePath $node -ArgumentList '--experimental-sqlite','server.mjs' -WorkingDirectory $root -WindowStyle Hidden `
    -RedirectStandardOutput $outLog -RedirectStandardError $errLog | Out-Null
  for ($i = 0; $i -lt 60; $i++) {
    Start-Sleep -Milliseconds 500
    $health = Get-V3Health
    if ($health -and $health.ok) { break }
  }
}

if (-not $health -or -not $health.ok) {
  throw "Proving Ground V3 did not start on Fangorn. See $errLog"
}
if ($health.version -ne 'v3.0') {
  throw "Port $port on Fangorn is running version $($health.version) instead of v3.0."
}
Write-Output "FANGORN V3 READY: $url (pid=$($health.processId) version=$($health.version) stale=$(@($health.staleSources).Count))"