# Proving Ground studio launcher.
# Runs node in the FOREGROUND so the scheduled task stays alive for the server's life.
$root = Split-Path -Parent $MyInvocation.MyCommand.Path
$log  = Join-Path $root '.runs\server.out.log'

$env:PG_NO_OPEN = '1'
# PG_PAUSE_QUEUE is test-only; never let a parent shell or secret-store disable real runs.
$env:PG_PAUSE_QUEUE = '0'
Set-Location $root
# Specimen CLIs may clean up with `taskkill /IM node.exe`; the renamed copy survives that.
$node = 'C:\pg-arena\bin\pg-node.exe'
if (-not (Test-Path $node)) { $node = 'node' }
& $node --experimental-sqlite server.mjs *>> $log
