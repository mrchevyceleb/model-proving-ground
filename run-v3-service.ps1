$ErrorActionPreference = "Continue"
$root = "C:\DEV-PROJECTS\model-proving-ground-v3"
$runDir = Join-Path $root ".runs"
New-Item -ItemType Directory -Force -Path $runDir | Out-Null
$outLog = Join-Path $runDir "v3-server.out.log"
$errLog = Join-Path $runDir "v3-server.err.log"
$env:Path = "C:\Program Files\Blender Foundation\Blender 5.2;" + [Environment]::GetEnvironmentVariable("Path","Machine") + ";" + [Environment]::GetEnvironmentVariable("Path","User")
$env:PG_PORT = "8778"
$env:PG_CYBERSEC_DIR = "C:\DEV-PROJECTS\pg-cybersec-2026"
$env:PG_BLENDER_BIN = "C:\Program Files\Blender Foundation\Blender 5.2\blender.exe"
$env:PG_NO_OPEN = "1"
$env:PG_PAUSE_QUEUE = "0"
$env:PG_SYNC_JOBS = "0"
$env:PG_QUEUE_BATTERIES = "v3.0"
$env:PG_JOB_CONCURRENCY = "3"
$env:PG_TEST_CONCURRENCY = "9"
$env:PG_GLOBAL_TEST_CONCURRENCY = "9"
$env:PG_TEST_MAX_MS = "10800000"
$env:PG_TEST_WRAPUP_MS = "9000000"
$env:PG_STALL_MS = "3600000"
$env:PG_NO_OUTPUT_MS = "5400000"
$env:PG_V3_ALLOW_SUBSCRIPTION_CLI = "1"
$env:PG_ONESHOT_SUBSCRIPTIONS = "1"
$env:PG_SUBSCRIPTION_NO_API_FALLBACK = "0"
$env:PG_CLAUDE_CONFIG_DIR = "C:\Users\mtjoh\.claude-pg-mtjohnston42"
Set-Location $root
$node = (Get-Command node -ErrorAction Stop).Source
& $node --experimental-sqlite server.mjs 1>> $outLog 2>> $errLog
