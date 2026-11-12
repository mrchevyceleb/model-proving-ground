# Canonical Windows entry point. Reuse only a current V2 server from this checkout.
param([switch]$NoBrowser)
$ErrorActionPreference = 'Stop'
$root = $PSScriptRoot
$port = if ($env:PG_PORT) { [int]$env:PG_PORT } else { 8777 }
$url = "http://127.0.0.1:$port"
$db = if ($env:PG_DB_PATH) { [IO.Path]::GetFullPath($env:PG_DB_PATH) } else { Join-Path $root 'results.db' }
$runDir = if ($env:PG_RUN_DIR) { $env:PG_RUN_DIR } else { Join-Path $root '.runs' }
New-Item -ItemType Directory -Force -Path $runDir | Out-Null
$mutex = New-Object Threading.Mutex($false, "Local\StoneLabsProvingGround-$port")
$locked = $false

function Get-StudioHealth {
    try { Invoke-RestMethod "$url/api/health" -TimeoutSec 3 } catch { $null }
}
function Assert-StudioOwner($health) {
    if (-not $health.ok -or -not $health.dbPath -or
        [IO.Path]::GetFullPath($health.dbPath) -ne $db -or
        ($health.app -and $health.app -ne 'model-proving-ground') -or
        ($health.projectRoot -and $health.projectRoot -ne $root)) {
        throw "Port $port belongs to a different app or data folder. It was left running."
    }
}
function Get-StudioTask {
    if ($port -ne 8777 -or $env:PG_DB_PATH) { return $null }
    $task = Get-ScheduledTask -TaskName 'ProvingGroundStudio' -ErrorAction SilentlyContinue
    if ($task -and ($task.Actions | Where-Object { $_.Arguments -like "*$root\launch-studio.ps1*" })) { return $task }
    return $null
}

try {
    try { $locked = $mutex.WaitOne(60000) } catch [Threading.AbandonedMutexException] { $locked = $true }
    if (-not $locked) { throw 'Another studio launch is still in progress. Try again shortly.' }
    $health = Get-StudioHealth
    $task = Get-StudioTask
    if ($health) {
        Assert-StudioOwner $health
        if ($health.version -ne 'v2.0' -or @($health.staleSources).Count -gt 0) {
            Write-Host 'Loading the current V2 server. Active benchmarks resume from saved checkpoints.'
            $listener = Get-NetTCPConnection -State Listen -LocalPort $port | Select-Object -First 1
            if ($health.processId -and [int]$health.processId -ne $listener.OwningProcess) {
                throw 'The studio listener changed during startup. Try again.'
            }
            if ($task -and $task.State -eq 'Running') {
                Stop-ScheduledTask -InputObject $task
            }
            # Task Scheduler can stop the wrapper but leave its Node child alive.
            # Terminate only the listener whose ownership was verified above.
            $remaining = Get-NetTCPConnection -State Listen -LocalPort $port -ErrorAction SilentlyContinue | Select-Object -First 1
            if ($remaining -and $remaining.OwningProcess -eq $listener.OwningProcess) {
                & taskkill.exe /PID $listener.OwningProcess /T /F | Out-Null
                if ($LASTEXITCODE -ne 0 -and (Get-NetTCPConnection -State Listen -LocalPort $port -ErrorAction SilentlyContinue)) {
                    throw 'Could not stop the outdated studio process.'
                }
            }
            for ($i=0; $i -lt 50 -and (Get-StudioHealth); $i++) { Start-Sleep -Milliseconds 200 }
            if (Get-StudioHealth) { throw 'The outdated studio is still shutting down. Try again shortly.' }
            $health = $null
        }
    }
    if (-not $health) {
        if (Get-NetTCPConnection -State Listen -LocalPort $port -ErrorAction SilentlyContinue) {
            throw "Port $port is occupied by an unrecognized process. It was left running."
        }
        if ($task) {
            Start-ScheduledTask -InputObject $task
        } else {
            $shell = (Get-Command powershell.exe -ErrorAction Stop).Source
            Start-Process -FilePath $shell -ArgumentList @('-NoProfile','-ExecutionPolicy','Bypass','-File',('"'+(Join-Path $root 'launch-studio.ps1')+'"')) -WorkingDirectory $root -WindowStyle Hidden | Out-Null
        }
        for ($i=0; $i -lt 60; $i++) {
            Start-Sleep -Milliseconds 500
            $health = Get-StudioHealth
            if ($health) { break }
        }
    }
    if (-not $health) { throw "Studio did not start. See $runDir\server.out.log." }
    Assert-StudioOwner $health
    if ($health.version -ne 'v2.0' -or @($health.staleSources).Count -gt 0) {
        throw 'The studio started with outdated code. Check the scheduled task startup path.'
    }
    Write-Host "V2 studio ready: $url"
    if (-not $NoBrowser) { Start-Process $url }
} catch {
    Write-Error $_
    exit 1
} finally {
    if ($locked) { $mutex.ReleaseMutex() }
    $mutex.Dispose()
}
