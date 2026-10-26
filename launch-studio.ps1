# Proving Ground studio launcher.
# Runs node in the FOREGROUND so the scheduled task stays alive for the server's life.
$root = Split-Path -Parent $MyInvocation.MyCommand.Path
$log  = Join-Path $root '.runs\server.out.log'

$env:PG_NO_OPEN = '1'
Set-Location $root
# Arena models clean up with `taskkill /IM node.exe`; the renamed copy survives that.
$node = 'C:\pg-arena\bin\pg-node.exe'
if (-not (Test-Path $node)) { $node = 'node' }
& $node --experimental-sqlite server.mjs *>> $log
