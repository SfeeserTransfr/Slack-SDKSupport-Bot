# Stops any running SDK Support Bot processes.
$existing = Get-CimInstance Win32_Process -Filter "Name='node.exe'" |
    Where-Object { $_.CommandLine -match 'index\.js' }
if (-not $existing) {
    Write-Host "No bot processes found."
    exit 0
}

foreach ($p in $existing) {
    Write-Host "Killing PID $($p.ProcessId): $($p.CommandLine)"
    Stop-Process -Id $p.ProcessId -Force
}
Start-Sleep -Seconds 2

$remaining = Get-CimInstance Win32_Process -Filter "Name='node.exe'" |
    Where-Object { $_.CommandLine -match 'index\.js' }
if ($remaining) {
    Write-Host "WARNING: process(es) still running: $($remaining.ProcessId -join ', ')" -ForegroundColor Yellow
} else {
    Write-Host "All bot processes stopped." -ForegroundColor Green
}
