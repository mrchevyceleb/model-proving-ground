# V2 server process, used by start-studio.ps1 and the desktop scheduled task.
# Bench credentials come from the owner-only local key file or the process environment.
# Runs node in the FOREGROUND so the scheduled task stays alive for the server's life.
$root = Split-Path -Parent $MyInvocation.MyCommand.Path
$runDir = if ($env:PG_RUN_DIR) { $env:PG_RUN_DIR } else { Join-Path $root '.runs' }
New-Item -ItemType Directory -Force -Path $runDir | Out-Null
$log  = Join-Path $runDir 'server.out.log'

$env:PG_NO_OPEN = '1'
# PG_PAUSE_QUEUE is test-only; never let a parent shell disable real runs.
if (-not $env:PG_DB_PATH) { $env:PG_PAUSE_QUEUE = '0' }
Set-Location $root
# Specimen CLIs may clean up with `taskkill /IM node.exe`; the renamed copy survives that.
$node = 'C:\pg-arena\bin\pg-node.exe'
if (-not (Test-Path $node)) { $node = 'node' }
& $node --experimental-sqlite server.mjs *>> $log
