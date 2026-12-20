# Build SysMon native Windows daemon (sysmon-daemon.exe) using clang, gcc, or MSVC cl.exe.
$ErrorActionPreference = "Stop"

$src = Join-Path $PSScriptRoot "native\sysmon-daemon.c"
$out = Join-Path $PSScriptRoot "native\sysmon-daemon.exe"

# 1. Look for clang or gcc on PATH or standard WinGet / LLVM install paths
$cc = Get-Command clang, gcc -ErrorAction SilentlyContinue | Select-Object -First 1 -ExpandProperty Source
if (-not $cc) {
  $globs = @(
    "C:\Users\*\AppData\Local\Microsoft\WinGet\Packages\*LLVM-MinGW*\*\bin\clang.exe",
    "C:\Users\*\AppData\Local\Microsoft\WinGet\Packages\*LLVM-MinGW*\*\bin\gcc.exe",
    "C:\msys64\ucrt64\bin\gcc.exe",
    "C:\msys64\mingw64\bin\gcc.exe"
  )
  foreach ($g in $globs) {
    $found = Get-Item $g -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($found) { $cc = $found.FullName; break }
  }
}

if ($cc) {
  Write-Output "Building $out with $cc"
  & $cc -Os -s -Wall -Wextra $src -o $out -lws2_32 -lpdh -ladvapi32 -lpsapi
  if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
  exit 0
}

# 2. Fall back to Visual Studio Build Tools / cl.exe via vswhere
$vswhere = "${env:ProgramFiles(x86)}\Microsoft Visual Studio\Installer\vswhere.exe"
if (Test-Path $vswhere) {
  $vsPath = & $vswhere -latest -products * -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 -property installationPath
  if ($vsPath) {
    $vcvars = Join-Path $vsPath "VC\Auxiliary\Build\vcvars64.bat"
    if (Test-Path $vcvars) {
      Write-Output "Building $out with MSVC ($vcvars)"
      $cmd = "`"$vcvars`" && cl /nologo /O1 /W3 /Fe:`"$out`" `"$src`" ws2_32.lib pdh.lib advapi32.lib psapi.lib"
      cmd.exe /c $cmd
      if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
      Remove-Item (Join-Path (Get-Location) "sysmon-daemon.obj") -Force -ErrorAction SilentlyContinue
      exit 0
    }
  }
}

throw "No Windows C compiler found (checked clang, gcc, LLVM-MinGW, and Visual Studio cl.exe)"
