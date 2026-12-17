#requires -Version 7.0
<#
.SYNOPSIS
    Install, check, or remove the `fms-agent` command shims on the user's PATH so every console and
    AI agent can invoke the standalone agent client from any working directory.

.DESCRIPTION
    Writes two tiny launchers pointing to `<repo>/agent-client/cli.js`:
      - `<BinDir>\fms-agent.cmd` (PowerShell and cmd.exe)
      - `<BinDir>\fms-agent`     (Git Bash / POSIX shells)

    Defaults `-BinDir` to `$HOME\.local\bin` (which is already on the owner's user PATH alongside
    `claude.exe`). With `-AddToPath`, appends `-BinDir` to the user PATH if missing. Never enrolls
    the client or modifies remote-control permissions.

    Exit codes:
      0  installed, uninstalled, up-to-date (-Check), or -SelfTest passed
      1  -Check found missing/drifted shims, or -SelfTest failed
      2  could not verify (missing cli.js, missing Node, or invalid arguments)
#>
[CmdletBinding()]
param(
    [string] $BinDir = '',
    [switch] $AddToPath,
    [switch] $Check,
    [switch] $Uninstall,
    [switch] $SelfTest
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

. (Join-Path $PSScriptRoot 'filedo-cli.ps1')

$repoRoot = Split-Path -Parent $PSScriptRoot
$cliJs = Join-Path $repoRoot 'agent-client/cli.js'
$utf8NoBom = [System.Text.UTF8Encoding]::new($false)

function Get-ExpectedShims([string] $CliPath) {
    $winPath = [IO.Path]::GetFullPath($CliPath)
    $posixPath = $winPath -replace '\\', '/'
    $cmdBody = "@echo off`r`nnode `"$winPath`" %*`r`nexit /b %ERRORLEVEL%`r`n"
    $shBody = "#!/usr/bin/env sh`nexec node `"$posixPath`" `"`$@`"`n"
    return @{ Cmd = $cmdBody; Sh = $shBody }
}

function Test-DirOnPath([string] $Dir) {
    $norm = [IO.Path]::GetFullPath($Dir).TrimEnd('\', '/')
    $entries = @($env:PATH -split ';' | Where-Object { $_ } | ForEach-Object {
        try { [IO.Path]::GetFullPath($_).TrimEnd('\', '/') } catch { $_.TrimEnd('\', '/') }
    })
    return ($entries -contains $norm)
}

function Invoke-InstallAction([string] $TargetBinDir, [string] $CliPath, [bool] $DoCheck, [bool] $DoUninstall, [bool] $DoAddPath) {
    $cmdFile = Join-Path $TargetBinDir 'fms-agent.cmd'
    $shFile = Join-Path $TargetBinDir 'fms-agent'
    $expected = Get-ExpectedShims $CliPath

    if ($DoUninstall) {
        $removed = 0
        foreach ($f in @($cmdFile, $shFile)) {
            if (Test-Path -LiteralPath $f -PathType Leaf) {
                Remove-FileDoItem -Path $f -Permanent
                $removed++
            }
        }
        return @{ Code = 0; Line = "INSTALL-AGENT: UNINSTALLED ($removed file(s) removed from $TargetBinDir)" }
    }

    if ($DoCheck) {
        $issues = [System.Collections.Generic.List[string]]::new()
        if (-not (Test-Path -LiteralPath $cmdFile -PathType Leaf)) {
            $issues.Add("missing $cmdFile")
        } else {
            $actualCmd = [IO.File]::ReadAllText($cmdFile, $utf8NoBom)
            if ($actualCmd -cne $expected.Cmd) { $issues.Add("drifted $cmdFile") }
        }
        if (-not (Test-Path -LiteralPath $shFile -PathType Leaf)) {
            $issues.Add("missing $shFile")
        } else {
            $actualSh = [IO.File]::ReadAllText($shFile, $utf8NoBom)
            if ($actualSh -cne $expected.Sh) { $issues.Add("drifted $shFile") }
        }
        if ($issues.Count -gt 0) {
            return @{ Code = 1; Line = ("INSTALL-AGENT: DRIFT ({0})" -f ($issues -join '; ')) }
        }
        return @{ Code = 0; Line = "INSTALL-AGENT: OK ($TargetBinDir)" }
    }

    New-Item -ItemType Directory -Force -Path $TargetBinDir | Out-Null
    [IO.File]::WriteAllText($cmdFile, $expected.Cmd, $utf8NoBom)
    [IO.File]::WriteAllText($shFile, $expected.Sh, $utf8NoBom)

    $onPath = Test-DirOnPath $TargetBinDir
    if (-not $onPath -and $DoAddPath) {
        $userPath = [Environment]::GetEnvironmentVariable('Path', 'User')
        $parts = @($userPath -split ';' | Where-Object { $_ })
        $norm = [IO.Path]::GetFullPath($TargetBinDir).TrimEnd('\', '/')
        $already = @($parts | Where-Object { $_.TrimEnd('\', '/') -ieq $norm }).Count -gt 0
        if (-not $already) {
            $updated = ($parts + $TargetBinDir) -join ';'
            [Environment]::SetEnvironmentVariable('Path', $updated, 'User')
            $onPath = $true
        }
    }

    $pathNote = if ($onPath) { 'on PATH' } else { "not on PATH (add '$TargetBinDir' or re-run with -AddToPath)" }
    return @{ Code = 0; Line = "INSTALL-AGENT: INSTALLED ($cmdFile, $shFile; $pathNote)" }
}

if (-not (Test-Path -LiteralPath $cliJs -PathType Leaf)) {
    Write-Error "install-agent-client: missing '$cliJs' - cannot verify" -ErrorAction Continue
    exit 2
}

if ($SelfTest) {
    $nodeCmd = Get-Command node -ErrorAction SilentlyContinue
    if (-not $nodeCmd) {
        Write-Error 'install-agent-client: node is not on PATH - cannot verify' -ErrorAction Continue
        exit 2
    }
    $scratchParent = Join-Path $repoRoot 'temp/FMSWEB-0153'
    New-Item -ItemType Directory -Force -Path $scratchParent | Out-Null
    $tmp = Join-Path $scratchParent ("install-selftest-" + [Guid]::NewGuid().ToString('N').Substring(0, 8))
    $binDirTest = Join-Path $tmp 'bin'
    $otherCwd = Join-Path $tmp 'elsewhere'
    New-Item -ItemType Directory -Force -Path $otherCwd | Out-Null
    $failures = 0
    $cases = 0
    function Assert-Test([string] $Name, [bool] $Ok, [string] $Detail) {
        $script:cases++
        if ($Ok) { Write-Output "ok $Name" } else { $script:failures++; Write-Output "FAIL $Name ($Detail)" }
    }
    try {
        $rBefore = Invoke-InstallAction $binDirTest $cliJs $true $false $false
        Assert-Test 'check before install reports drift (exit 1)' ($rBefore.Code -eq 1) "exit=$($rBefore.Code)"

        $rInst = Invoke-InstallAction $binDirTest $cliJs $false $false $false
        Assert-Test 'install writes shims (exit 0)' ($rInst.Code -eq 0) "exit=$($rInst.Code)"

        $rAfter = Invoke-InstallAction $binDirTest $cliJs $true $false $false
        Assert-Test 'check after install reports OK (exit 0)' ($rAfter.Code -eq 0) "exit=$($rAfter.Code)"

        $cmdShim = Join-Path $binDirTest 'fms-agent.cmd'
        Push-Location $otherCwd
        try {
            $helpOut = & $cmdShim --help 2>&1 | Out-String
            $helpExit = $LASTEXITCODE
            Assert-Test 'installed fms-agent --help works from another folder' ($helpExit -eq 0 -and $helpOut -match 'Usage: fms-agent') "exit=$helpExit"

            $verOut = & $cmdShim version --json 2>&1 | Out-String
            $verExit = $LASTEXITCODE
            $verObj = $null
            try { $verObj = $verOut | ConvertFrom-Json } catch { $verObj = $null }
            Assert-Test 'installed fms-agent version --json works from another folder' ($verExit -eq 0 -and $null -ne $verObj -and $verObj.cliVersion -eq '1.0') "exit=$verExit out=$verOut"

            $cmdListOut = & $cmdShim commands --json 2>&1 | Out-String
            $cmdListExit = $LASTEXITCODE
            $cmdObj = $null
            try { $cmdObj = $cmdListOut | ConvertFrom-Json } catch { $cmdObj = $null }
            Assert-Test 'installed fms-agent commands --json returns valid manifest' ($cmdListExit -eq 0 -and $null -ne $cmdObj -and $cmdObj.schemaVersion -eq 1 -and @($cmdObj.commands).Count -ge 8) "exit=$cmdListExit"
        } finally {
            Pop-Location
        }

        $rUninst = Invoke-InstallAction $binDirTest $cliJs $false $true $false
        Assert-Test 'uninstall removes shims (exit 0)' ($rUninst.Code -eq 0) "exit=$($rUninst.Code)"

        $rGone = Invoke-InstallAction $binDirTest $cliJs $true $false $false
        Assert-Test 'check after uninstall reports drift (exit 1)' ($rGone.Code -eq 1) "exit=$($rGone.Code)"
    } finally {
        if (Test-Path -LiteralPath $tmp) {
            Remove-FileDoItem -Path $tmp -Permanent -IgnoreErrors
        }
    }
    $verdict = if ($failures -eq 0) { 'PASS' } else { 'FAIL' }
    Write-Output "SELFTEST: $verdict ($cases cases, $failures failed)"
    exit ([int]($failures -ne 0))
}

if ([string]::IsNullOrWhiteSpace($BinDir)) {
    $BinDir = Join-Path $HOME '.local/bin'
}

$res = Invoke-InstallAction $BinDir $cliJs $Check.IsPresent $Uninstall.IsPresent $AddToPath.IsPresent
Write-Output $res.Line
exit ([int]$res.Code)
