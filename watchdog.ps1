# Runs periodically via Task Scheduler. Checks the bot's heartbeat file and
# graceful-restarts the bot if it's stale (or missing).
#
# Threshold: 3 minutes. The bot writes .bot-heartbeat every 30s, so anything
# older than ~3 minutes means the event loop is frozen or the process is dead.
#
# All actions are appended to watchdog.log with UTC timestamps so we can
# audit what the watchdog has done without leaving Task Scheduler open.

$ErrorActionPreference = 'Stop'
$repo = Split-Path -Parent $MyInvocation.MyCommand.Path
Set-Location $repo

$heartbeat  = Join-Path $repo '.bot-heartbeat'
$logFile    = Join-Path $repo 'watchdog.log'
$staleMins  = 3

function Log-Line($msg) {
    $ts = (Get-Date).ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ssZ')
    Add-Content -Path $logFile -Value "$ts $msg" -Encoding UTF8
}

# 1. Determine health: is the heartbeat fresh?
$needsRestart = $false
if (-not (Test-Path $heartbeat)) {
    Log-Line "no heartbeat file - restarting"
    $needsRestart = $true
} else {
    $ageMins = ((Get-Date) - (Get-Item $heartbeat).LastWriteTime).TotalMinutes
    if ($ageMins -gt $staleMins) {
        Log-Line ("heartbeat stale ({0:N1} min old, threshold {1}) - restarting" -f $ageMins, $staleMins)
        $needsRestart = $true
    }
    # Healthy - exit silently. We don't log every OK tick to avoid noise.
}

# 2. Also detect zombie: process gone but heartbeat somehow still fresh (rare
# but possible during a race). Belt-and-suspenders.
if (-not $needsRestart) {
    $node = Get-CimInstance Win32_Process -Filter "Name='node.exe'" | Where-Object { $_.CommandLine -match 'index\.js' }
    if (-not $node) {
        Log-Line "no node process running index.js - restarting"
        $needsRestart = $true
    }
}

if (-not $needsRestart) { exit 0 }

# 3. Restart. restart-bot.ps1 handles graceful shutdown + relaunch.
$restart = Join-Path $repo 'restart-bot.ps1'
try {
    $out = & powershell -NoProfile -File $restart 2>&1 | Out-String
    Log-Line "restart output: $($out.Trim())"
} catch {
    Log-Line "restart FAILED: $_"
    exit 1
}
