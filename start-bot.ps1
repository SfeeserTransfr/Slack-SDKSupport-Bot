# Launches the SDK Support Bot in this terminal window.
# Close the window or press Ctrl+C to stop it.
$ErrorActionPreference = 'Stop'
$scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
Set-Location $scriptDir

Write-Host "==========================================" -ForegroundColor Cyan
Write-Host " SDK Support Bot" -ForegroundColor Cyan
Write-Host " Working dir: $scriptDir" -ForegroundColor Cyan
Write-Host " Press Ctrl+C to stop" -ForegroundColor Cyan
Write-Host "==========================================" -ForegroundColor Cyan
Write-Host ""

$existing = Get-CimInstance Win32_Process -Filter "Name='node.exe'" |
    Where-Object { $_.CommandLine -match 'index\.js' }
if ($existing) {
    Write-Host "WARNING: bot already appears to be running (PID $($existing.ProcessId))." -ForegroundColor Yellow
    $resp = Read-Host "Kill it and start fresh? [y/N]"
    if ($resp -eq 'y') {
        $existing | ForEach-Object { Stop-Process -Id $_.ProcessId -Force }
        Start-Sleep -Seconds 2
    } else {
        Write-Host "Aborting." -ForegroundColor Yellow
        exit 0
    }
}

node index.js
