# Internal-use restart script. Graceful stop via .bot-stop, then relaunch
# detached via cmd.exe wrapper so output is merged to bot.log.

# 1. Trigger graceful shutdown
"" | Out-File -FilePath .bot-stop -Encoding ASCII -NoNewline

# 2. Wait up to 10s for clean exit
$exited = $false
for ($i = 0; $i -lt 10; $i++) {
    Start-Sleep -Seconds 1
    $still = Get-CimInstance Win32_Process -Filter "Name='node.exe'" | Where-Object { $_.CommandLine -match 'index\.js' }
    if (-not $still) {
        $exited = $true
        Write-Host "Graceful shutdown completed in $($i + 1)s"
        break
    }
}

# 3. Force-kill fallback
if (-not $exited) {
    Write-Host "Graceful shutdown didn't complete, force-killing"
    Get-CimInstance Win32_Process -Filter "Name='node.exe'" | Where-Object { $_.CommandLine -match 'index\.js' } | ForEach-Object {
        Stop-Process -Id $_.ProcessId -Force
    }
    Start-Sleep -Seconds 2
}

# 4. Clear the stop-file so the next bot doesn't shut down immediately
Remove-Item .bot-stop -ErrorAction SilentlyContinue

# 5. Launch detached. cmd.exe wraps node so we can merge stdout+stderr to bot.log.
$cmdLine = "/c node index.js >> bot.log 2>&1"
$proc = Start-Process -FilePath cmd.exe -ArgumentList $cmdLine -WindowStyle Hidden -PassThru
Write-Host "Launched cmd PID=$($proc.Id)"

# 6. Confirm node child appeared
Start-Sleep -Seconds 4
$node = Get-CimInstance Win32_Process -Filter "Name='node.exe'" | Where-Object { $_.CommandLine -match 'index\.js' }
if ($node) {
    Write-Host "Node PID=$($node.ProcessId)"
} else {
    Write-Host "WARNING: node process not yet visible after 4s"
}
