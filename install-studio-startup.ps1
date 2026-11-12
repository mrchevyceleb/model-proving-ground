# Run once as Administrator to repair the existing elevated Windows startup task.
# Normal day-to-day use goes through start.bat and never needs this installer.
#Requires -RunAsAdministrator
$ErrorActionPreference = 'Stop'
$root = $PSScriptRoot
$port = if ($env:PG_PORT) { [int]$env:PG_PORT } else { 8777 }
if ($port -ne 8777 -or $env:PG_DB_PATH) { throw 'Run this installer for the default desktop studio, without test database or port overrides.' }
$backup = Join-Path $root ('.runs\startup-backup-' + (Get-Date -Format 'yyyyMMdd-HHmmss'))
New-Item -ItemType Directory -Force -Path $backup | Out-Null
$taskName = 'ProvingGroundStudio'
$task = Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue
$action = New-ScheduledTaskAction -Execute 'powershell.exe' -Argument ('-NoProfile -ExecutionPolicy Bypass -File "' + (Join-Path $root 'launch-studio.ps1') + '"') -WorkingDirectory $root
if ($task) {
    Export-ScheduledTask -TaskName $taskName | Set-Content -LiteralPath (Join-Path $backup "$taskName.xml")
    $user = $task.Principal.UserId
    $principal = New-ScheduledTaskPrincipal -UserId $user -LogonType Interactive -RunLevel Limited
    Set-ScheduledTask -TaskName $taskName -Action $action -Principal $principal | Out-Null
} else {
    $user = [Security.Principal.WindowsIdentity]::GetCurrent().Name
    $principal = New-ScheduledTaskPrincipal -UserId $user -LogonType Interactive -RunLevel Limited
    $settings = New-ScheduledTaskSettingsSet -ExecutionTimeLimit ([TimeSpan]::Zero) -MultipleInstances IgnoreNew -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries
    Register-ScheduledTask -TaskName $taskName -Action $action -Principal $principal -Settings $settings | Out-Null
}
# This app needs no elevation. Let its desktop user read/start/stop its task,
# while keeping task configuration and the scheduler's system access protected.
$sid = (New-Object Security.Principal.NTAccount($user)).Translate([Security.Principal.SecurityIdentifier]).Value
$scheduler = New-Object -ComObject 'Schedule.Service'
$scheduler.Connect()
$registered = $scheduler.GetFolder('\').GetTask($taskName)
$registered.SetSecurityDescriptor("D:(A;;FA;;;SY)(A;;FA;;;BA)(A;;GRGX;;;$sid)", 0)
# Retired one-off benchmark/startup tasks must never revive V1 or alternate servers.
foreach ($name in @('mpg-studio-parallel','PGGrok47Serial','mpg-union-penguin')) {
    $old = Get-ScheduledTask -TaskName $name -ErrorAction SilentlyContinue
    if ($old) {
        Export-ScheduledTask -TaskName $name | Set-Content -LiteralPath (Join-Path $backup "$name.xml")
        Disable-ScheduledTask -TaskName $name | Out-Null
    }
}
# The old server's durable jobs and per-step checkpoints are resumed at startup.
if ((Get-ScheduledTask -TaskName $taskName).State -eq 'Running') {
    Stop-ScheduledTask -TaskName $taskName
}
for ($i=0; $i -lt 50; $i++) {
    if (-not (Get-NetTCPConnection -State Listen -LocalPort 8777 -ErrorAction SilentlyContinue)) { break }
    Start-Sleep -Milliseconds 200
}
if (Get-NetTCPConnection -State Listen -LocalPort 8777 -ErrorAction SilentlyContinue) {
    throw 'The previous studio did not stop. No other process was terminated.'
}
& (Join-Path $root 'start-studio.ps1') -NoBrowser
if ($LASTEXITCODE -and $LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
Write-Host 'V2 startup repaired. Use the Proving Ground V2 desktop shortcut.'
