# SysMon native telemetry daemon installer for Windows (ROG Ally, Maxis, Minis).
# Installs sysmon-daemon.exe into C:\ProgramData\SysMon and registers a persistent
# AtStartup Scheduled Task under NT AUTHORITY\SYSTEM (battery-safe, always running).
# Usage: powershell -ExecutionPolicy Bypass -File daemon\install-windows.ps1 [-BinaryPath path\to\sysmon-daemon.exe]
param(
  [string]$BinaryPath = "",
  [int]$Port = 7737
)
$ErrorActionPreference = "Stop"

$srcDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$destDir = "C:\ProgramData\SysMon"
$destBin = Join-Path $destDir "sysmon-daemon.exe"
$taskName = "SysMon-Daemon"

if (-not $BinaryPath) {
  $candidates = @(
    (Join-Path $srcDir "native\sysmon-daemon.exe"),
    (Join-Path $srcDir "sysmon-daemon.exe")
  )
  $BinaryPath = $candidates | Where-Object { Test-Path $_ } | Select-Object -First 1
}

if (-not $BinaryPath -or -not (Test-Path $BinaryPath)) {
  $srcC = Join-Path $srcDir "native\sysmon-daemon.c"
  if (-not (Test-Path $srcC)) { throw "sysmon-daemon.exe not found and $srcC missing" }
  $cc = Get-Command clang, gcc -ErrorAction SilentlyContinue | Select-Object -First 1
  if (-not $cc) { throw "No prebuilt sysmon-daemon.exe and no clang/gcc compiler found" }
  New-Item -ItemType Directory -Force -Path $destDir | Out-Null
  $tmpBin = Join-Path $destDir "sysmon-daemon.new.exe"
  Write-Output "Compiling native daemon with $($cc.Source)..."
  & $cc.Source -Os -s -Wall -Wextra $srcC -o $tmpBin -lws2_32 -lpdh -ladvapi32 -lpsapi
  if ($LASTEXITCODE -ne 0) { throw "Compilation failed with exit code $LASTEXITCODE" }
  $BinaryPath = $tmpBin
}

New-Item -ItemType Directory -Force -Path $destDir | Out-Null

# Stop any running daemon before replacing binary
Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue | Stop-ScheduledTask -ErrorAction SilentlyContinue
Get-Process -Name "sysmon-daemon" -ErrorAction SilentlyContinue | Stop-Process -Force -ErrorAction SilentlyContinue
Start-Sleep -Milliseconds 400

if ([System.IO.Path]::GetFullPath($BinaryPath) -ne [System.IO.Path]::GetFullPath($destBin)) {
  Copy-Item -Path $BinaryPath -Destination $destBin -Force
  if ($BinaryPath -like "*.new.exe") { Remove-Item -Path $BinaryPath -Force -ErrorAction SilentlyContinue }
}

$action = New-ScheduledTaskAction -Execute $destBin -WorkingDirectory $destDir
$trigger = New-ScheduledTaskTrigger -AtStartup
$principal = New-ScheduledTaskPrincipal -UserId "NT AUTHORITY\SYSTEM" -LogonType ServiceAccount -RunLevel Highest
$settings = New-ScheduledTaskSettingsSet `
  -AllowStartIfOnBatteries `
  -DontStopIfGoingOnBatteries `
  -StartWhenAvailable `
  -ExecutionTimeLimit (New-TimeSpan -Seconds 0) `
  -RestartCount 999 `
  -RestartInterval (New-TimeSpan -Minutes 1) `
  -MultipleInstances IgnoreNew

Register-ScheduledTask -TaskName $taskName -Action $action -Trigger $trigger -Principal $principal -Settings $settings -Description "SysMon loopback-only native telemetry daemon (127.0.0.1:$Port)" -Force | Out-Null
Start-ScheduledTask -TaskName $taskName
Start-Sleep -Seconds 2

try {
  $resp = Invoke-WebRequest -UseBasicParsing -Uri "http://127.0.0.1:$Port/health" -TimeoutSec 5
  Write-Output "Installed and running: $destBin ($($resp.Content))"
} catch {
  throw "Daemon started but health check failed on 127.0.0.1:${Port}: $_"
}
