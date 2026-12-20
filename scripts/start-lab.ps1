<#
.SYNOPSIS
Idempotent start script for the local FastMediaSorter for Web static server on port 8000.
Serves web/ alone on http://127.0.0.1:8000 (http://localhost:8000/#/local).
Running it twice does not start a second server and exits 0 both times.
#>
[CmdletBinding()]
param(
  [int]$Port = 8000
)

$ErrorActionPreference = 'Stop'
$repoRoot = Split-Path -Parent $PSScriptRoot
$webRoot = Join-Path $repoRoot 'web'
if (-not (Test-Path $webRoot)) {
  Write-Error "web/ directory not found at $webRoot"
  exit 1
}

function Test-PortListening([int]$TargetPort) {
  $client = New-Object System.Net.Sockets.TcpClient
  try {
    $iar = $client.BeginConnect('127.0.0.1', $TargetPort, $null, $null)
    $ok = $iar.AsyncWaitHandle.WaitOne(250, $false)
    if ($ok -and $client.Connected) {
      $client.EndConnect($iar)
      return $true
    }
    return $false
  } catch {
    return $false
  } finally {
    $client.Dispose()
  }
}

if (Test-PortListening -TargetPort $Port) {
  Write-Output "LAB SERVER: already listening on http://localhost:$Port/#/local"
  exit 0
}

$tempDir = Join-Path $repoRoot 'temp\lab'
if (-not (Test-Path $tempDir)) {
  New-Item -ItemType Directory -Path $tempDir -Force | Out-Null
}
$outLog = Join-Path $tempDir 'server.out.log'
$errLog = Join-Path $tempDir 'server.err.log'

$proc = Start-Process -FilePath 'py' `
  -ArgumentList @('-3', '-m', 'http.server', "$Port", '--bind', '127.0.0.1', '--directory', $webRoot) `
  -WorkingDirectory $repoRoot `
  -WindowStyle Hidden `
  -RedirectStandardOutput $outLog `
  -RedirectStandardError $errLog `
  -PassThru

$deadline = (Get-Date).AddSeconds(5)
while ((Get-Date) -lt $deadline) {
  if (Test-PortListening -TargetPort $Port) {
    Write-Output "LAB SERVER: started (PID $($proc.Id)) at http://localhost:$Port/#/local"
    exit 0
  }
  Start-Sleep -Milliseconds 100
}

Write-Error "LAB SERVER: failed to listen on port $Port within 5s"
exit 1
