#requires -Version 7.0
<#
.SYNOPSIS
    Fast self-test for scripts/filedo-cli.ps1 (FMSWEB-0181, FMSWEB-0183).

.DESCRIPTION
    Verifies capability and option probing, single-file and batch directory SHA-256 hashing,
    non-ASCII paths under an OEM console (cp866), file/directory copy (including -Turbo),
    move, ZIP creation (plain with level and -IncludeRoot), archive entry listing and reading,
    ZIP extraction and SHA-256 map, directory comparison, text-info, replace-text, process
    detection, wait helpers (including gone PID exit 11), permanent delete, friction/FixHint/JSONL
    logging, and native fallback under FILEDO_CLI_DISABLE=1 inside an isolated scratch folder.

    Verdict line: FILEDO-CLI: PASS (<n> cases) | FILEDO-CLI: FAIL (<m> of <n> failed) | FILEDO-CLI: CANNOT VERIFY (<reason>).
    Exit codes: 0 all passed; 1 assertion failed; 2 could not verify (helper missing).
#>
[CmdletBinding()]
param()

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
$global:LASTEXITCODE = 0

$repoRoot = Split-Path -Parent $PSScriptRoot
$helperPath = Join-Path $PSScriptRoot 'filedo-cli.ps1'
if (-not (Test-Path -LiteralPath $helperPath -PathType Leaf)) {
    Write-Host 'FILEDO-CLI: CANNOT VERIFY (scripts/filedo-cli.ps1 missing)'
    exit 2
}

. $helperPath

$script:pass = 0
$script:fail = 0
function Assert-Case([string]$Name, [bool]$Ok, [string]$Detail = '') {
    if ($Ok) {
        $script:pass++
        Write-Host "ok   $Name"
    } else {
        $script:fail++
        Write-Host "FAIL $Name$(if ($Detail) { " ($Detail)" })"
    }
}

$scratchParent = Join-Path $repoRoot 'temp/filedo-cli'
[void][IO.Directory]::CreateDirectory($scratchParent)
$scratch = Join-Path $scratchParent ('cli-selftest-' + [guid]::NewGuid().ToString('N').Substring(0, 8))
$savedDisable = $env:FILEDO_CLI_DISABLE
$savedLog = $env:FILEDO_CLI_FRICTION_LOG
Remove-Item Env:FILEDO_CLI_DISABLE -ErrorAction SilentlyContinue
Remove-Item Env:FILEDO_CLI_FRICTION_LOG -ErrorAction SilentlyContinue
Reset-FileDoCliCache

try {
    [void][IO.Directory]::CreateDirectory($scratch)
    $srcDir = Join-Path $scratch 'src'
    $subDir = Join-Path $srcDir 'nested'
    [void][IO.Directory]::CreateDirectory($subDir)

    $f1 = Join-Path $srcDir 'alpha.txt'
    $f2 = Join-Path $subDir 'beta.txt'
    $utf8NoBom = [Text.UTF8Encoding]::new($false)
    [IO.File]::WriteAllText($f1, "alpha-content`n", $utf8NoBom)
    [IO.File]::WriteAllText($f2, "beta-content`n", $utf8NoBom)

    # 1. Capability probing
    $cli = Resolve-FileDoCli
    Assert-Case 'Resolve-FileDoCli finds filedo.exe' ($null -ne $cli -and (Test-Path -LiteralPath $cli.Exe -PathType Leaf))
    foreach ($op in @('hash', 'copy', 'move', 'delete', 'backup', 'archive list', 'archive extract', 'restore', 'compare', 'query processes', 'wait', 'text-info', 'replace-text')) {
        Assert-Case "Capability '$op' discovered" (Test-FileDoCliOperation $op)
    }
    Assert-Case 'Option backup --include-root discovered' (Test-FileDoCliOption -Operation 'backup' -Option '--include-root')
    Assert-Case 'Option copy --turbo discovered' (Test-FileDoCliOption -Operation 'copy' -Option '--turbo')
    Assert-Case 'Option move --no-undo discovered' (Test-FileDoCliOption -Operation 'move' -Option '--no-undo')
    Assert-Case 'Option delete --no-undo discovered' (Test-FileDoCliOption -Operation 'delete' -Option '--no-undo')
    Assert-Case 'Option absent flag is false' (-not (Test-FileDoCliOption -Operation 'backup' -Option '--not-an-option-0183'))

    # 2. Single-file hash
    $native1 = (Get-FileHash -LiteralPath $f1 -Algorithm SHA256).Hash
    $gotLower = Get-FileDoSha256 -Path $f1
    $gotUpper = Get-FileDoSha256 -Path $f1 -Upper
    Assert-Case 'Get-FileDoSha256 lowercase matches native' ($gotLower -ceq $native1.ToLowerInvariant()) "got=$gotLower"
    Assert-Case 'Get-FileDoSha256 -Upper matches native' ($gotUpper -ceq $native1.ToUpperInvariant()) "got=$gotUpper"

    # 3. Batch directory hash map
    $native2 = (Get-FileHash -LiteralPath $f2 -Algorithm SHA256).Hash.ToLowerInvariant()
    $map = Get-FileDoDirSha256Map -Path $srcDir
    Assert-Case 'Get-FileDoDirSha256Map maps top-level file' ($map['alpha.txt'] -ceq $gotLower)
    Assert-Case 'Get-FileDoDirSha256Map maps nested file (forward slash)' ($map['nested/beta.txt'] -ceq $native2)
    Assert-Case 'Get-FileDoDirSha256Map maps full path' ($map[$f2] -ceq $native2)

    # 4. Copy (file -> dir, file -> renamed, overwrite, dir -> dir)
    $dstDir = Join-Path $scratch 'dst'
    [void][IO.Directory]::CreateDirectory($dstDir)
    Copy-FileDoItem -Source $f1 -Destination $dstDir -Replace -Permanent
    Assert-Case 'Copy-FileDoItem file -> existing dir' (Test-Path -LiteralPath (Join-Path $dstDir 'alpha.txt') -PathType Leaf)

    $renamed = Join-Path $dstDir 'alpha-renamed.txt'
    Copy-FileDoItem -Source $f1 -Destination $renamed -Replace -Permanent
    Assert-Case 'Copy-FileDoItem file -> renamed file' ((Test-Path -LiteralPath $renamed -PathType Leaf) -and (Get-FileDoSha256 $renamed) -ceq $gotLower)

    [IO.File]::WriteAllText($f1, "alpha-v2`n", $utf8NoBom)
    $v2Hash = Get-FileDoSha256 -Path $f1
    Copy-FileDoItem -Source $f1 -Destination $renamed -Replace -Permanent -Turbo
    Assert-Case 'Copy-FileDoItem overwrite -Replace -Permanent -Turbo' ((Get-FileDoSha256 $renamed) -ceq $v2Hash)

    $treeDst = Join-Path $scratch 'tree-copy'
    Copy-FileDoItem -Source $srcDir -Destination $treeDst -Replace -Permanent
    Assert-Case 'Copy-FileDoItem dir -> new dir' (Test-Path -LiteralPath (Join-Path $treeDst 'nested/beta.txt') -PathType Leaf)

    # 5. Move (file -> renamed, dir -> new dir)
    $movedFile = Join-Path $dstDir 'alpha-moved.txt'
    Move-FileDoItem -Source $renamed -Destination $movedFile -Replace -Permanent
    Assert-Case 'Move-FileDoItem file -> destination' ((Test-Path -LiteralPath $movedFile -PathType Leaf) -and -not (Test-Path -LiteralPath $renamed))

    $movedTree = Join-Path $scratch 'tree-moved'
    Move-FileDoItem -Source $treeDst -Destination $movedTree -Replace -Permanent
    Assert-Case 'Move-FileDoItem dir -> new dir' ((Test-Path -LiteralPath (Join-Path $movedTree 'nested/beta.txt') -PathType Leaf) -and -not (Test-Path -LiteralPath $treeDst))

    # 6. Zip (plain with forward-slash nested entry & -IncludeRoot)
    Add-Type -AssemblyName System.IO.Compression.FileSystem
    $plainZip = Join-Path $scratch 'plain.zip'
    New-FileDoZip -Source $srcDir -Destination $plainZip -Level 6
    $zp = [IO.Compression.ZipFile]::OpenRead($plainZip)
    try {
        $hasAlpha = $null -ne $zp.GetEntry('alpha.txt')
        $hasNested = $null -ne $zp.GetEntry('nested/beta.txt')
    } finally { $zp.Dispose() }
    Assert-Case 'New-FileDoZip plain contains alpha.txt and nested/beta.txt' ($hasAlpha -and $hasNested) "alpha=$hasAlpha nested=$hasNested"

    $rootZip = Join-Path $scratch 'with-root.zip'
    New-FileDoZip -Source $srcDir -Destination $rootZip -IncludeRoot
    $zr = [IO.Compression.ZipFile]::OpenRead($rootZip)
    try {
        $rootEntries = @($zr.Entries | ForEach-Object { $_.FullName })
    } finally { $zr.Dispose() }
    Assert-Case 'New-FileDoZip -IncludeRoot prefixes entries with src/' ((@($rootEntries | Where-Object { $_ -like 'src/*' }).Count) -ge 2) ($rootEntries -join ', ')

    # 6b. Archive entries, extraction, ZIP SHA-256 map & directory comparison
    $listedZip = @(Get-FileDoZipEntry -Path $plainZip)
    $alphaEntry = $listedZip | Where-Object { $_.Name -ceq 'alpha.txt' } | Select-Object -First 1
    Assert-Case 'Get-FileDoZipEntry lists alpha.txt with size' ($null -ne $alphaEntry -and $alphaEntry.Length -eq (Get-Item -LiteralPath $f1).Length)
    $notZip = Join-Path $scratch 'not-a-zip.bin'
    [IO.File]::WriteAllText($notZip, 'plain text')
    $threwNotZip = $false
    try { $null = Get-FileDoZipEntry -Path $notZip } catch { $threwNotZip = $true }
    Assert-Case 'Get-FileDoZipEntry throws on non-archive' $threwNotZip
    Assert-Case 'Get-FileDoZipEntryText reads entry (-Listed)' ((Get-FileDoZipEntryText -Path $plainZip -Entry 'alpha.txt' -Listed $listedZip) -ceq "alpha-v2`n")
    Assert-Case 'Get-FileDoZipEntryText -IgnoreCase matches' ((Get-FileDoZipEntryText -Path $plainZip -Entry 'ALPHA.TXT' -IgnoreCase -Listed $listedZip) -ceq "alpha-v2`n")
    Assert-Case 'Get-FileDoZipEntryText case mismatch is null' ($null -eq (Get-FileDoZipEntryText -Path $plainZip -Entry 'ALPHA.TXT' -Listed $listedZip))
    Assert-Case 'Get-FileDoZipEntryText absent entry is null' ($null -eq (Get-FileDoZipEntryText -Path $plainZip -Entry 'absent-0183.txt' -Listed $listedZip))

    $expandDir = Join-Path $scratch 'expanded'
    Expand-FileDoZip -Path $plainZip -Destination $expandDir
    Assert-Case 'Expand-FileDoZip extracts plain zip' ((Test-Path -LiteralPath (Join-Path $expandDir 'alpha.txt') -PathType Leaf) -and (Test-Path -LiteralPath (Join-Path $expandDir 'nested/beta.txt') -PathType Leaf))
    $threwExists = $false
    try { Expand-FileDoZip -Path $plainZip -Destination $expandDir } catch { $threwExists = $true }
    Assert-Case 'Expand-FileDoZip refuses existing destination without -Force' $threwExists
    Expand-FileDoZip -Path $plainZip -Destination $expandDir -Force
    Assert-Case 'Expand-FileDoZip -Force replaces existing destination' (Test-Path -LiteralPath (Join-Path $expandDir 'alpha.txt') -PathType Leaf)

    $cmpSame = Compare-FileDoDirectory -Source $srcDir -Target $expandDir
    Assert-Case 'Compare-FileDoDirectory equal folders return true/exit 0' ($cmpSame.Equal -and $cmpSame.ExitCode -eq 0)
    [IO.File]::WriteAllText((Join-Path $expandDir 'alpha.txt'), "changed`n", $utf8NoBom)
    $cmpDiff = Compare-FileDoDirectory -Source $srcDir -Target $expandDir
    Assert-Case 'Compare-FileDoDirectory differing folders return false/exit 1' (-not $cmpDiff.Equal -and $cmpDiff.ExitCode -eq 1)

    $zipShaMap = Get-FileDoZipSha256Map -Path $plainZip
    Assert-Case 'Get-FileDoZipSha256Map has 1 key per file and matching hashes' ($zipShaMap.Count -eq 2 -and $zipShaMap['alpha.txt'] -ceq $v2Hash -and $zipShaMap['nested/beta.txt'] -ceq $native2) "count=$($zipShaMap.Count)"

    # 6c. Non-ASCII filename under cp866 OEM console
    $uniDir = Join-Path $scratch 'uni'
    [void][IO.Directory]::CreateDirectory($uniDir)
    $uniName = -join [char[]](0x0444, 0x0430, 0x0439, 0x043B, 0x0451, 0x002E, 0x0074, 0x0078, 0x0074)
    [IO.File]::WriteAllText((Join-Path $uniDir $uniName), 'u', $utf8NoBom)
    $savedEncoding = [Console]::OutputEncoding
    try {
        [Text.Encoding]::RegisterProvider([Text.CodePagesEncodingProvider]::Instance)
        [Console]::OutputEncoding = [Text.Encoding]::GetEncoding(866)
        $uniMap = Get-FileDoDirSha256Map -Path $uniDir
        Assert-Case 'Non-ASCII filename intact under cp866 console' ($uniMap.ContainsKey($uniName)) ($uniMap.Keys -join ', ')
        Assert-Case 'Console encoding restored to cp866 after FileDO call' ([Console]::OutputEncoding.CodePage -eq 866)
    } finally {
        [Console]::OutputEncoding = $savedEncoding
    }

    # 7. text-info & replace-text
    $ti = Get-FileDoTextInfo -Path $f2
    Assert-Case 'Get-FileDoTextInfo returns data' ($null -ne $ti)
    $oldTxt = Join-Path $scratch 'old.txt'
    $newTxt = Join-Path $scratch 'new.txt'
    [IO.File]::WriteAllText($oldTxt, 'beta-content', $utf8NoBom)
    [IO.File]::WriteAllText($newTxt, 'beta-updated', $utf8NoBom)
    $null = Invoke-FileDoReplaceText -Path @($f2) -OldFile $oldTxt -NewFile $newTxt -Expect '1' -DryRun
    Assert-Case 'Invoke-FileDoReplaceText -DryRun leaves file unchanged' ([IO.File]::ReadAllText($f2) -eq "beta-content`n")
    $null = Invoke-FileDoReplaceText -Path @($f2) -OldFile $oldTxt -NewFile $newTxt -Expect '1'
    Assert-Case 'Invoke-FileDoReplaceText updates file' ([IO.File]::ReadAllText($f2) -eq "beta-updated`n")

    # 8. Process detection & wait
    $procProbe = Invoke-FileDoJson -Operation 'query processes' -Arguments @('query', 'processes', '--name', 'pwsh.exe')
    Assert-Case 'Invoke-FileDoJson query processes clean (no nohist friction)' ($procProbe.Ok -and -not $procProbe.Friction -and @($procProbe.Json.data.processes).Count -gt 0) $procProbe.Friction
    Assert-Case 'Test-FileDoProcessRunning detects pwsh' (Test-FileDoProcessRunning -Name 'pwsh')
    Assert-Case 'Test-FileDoProcessRunning absent exe is false' (-not (Test-FileDoProcessRunning -Name 'definitely-not-running-0181.exe'))
    Assert-Case 'Wait-FileDoPath --exists on file' (Wait-FileDoPath -Path $f1 -Condition exists -Timeout '2s')
    # 999999 is not a multiple of 4, so Windows never assigns it as a PID.
    Assert-Case 'Wait-FileDoPid on gone process returns true (exit 11)' (Wait-FileDoPid -ProcessId 999999 -Timeout '2s')

    # 9. Delete
    Remove-FileDoItem -Path $movedFile -Permanent
    Assert-Case 'Remove-FileDoItem deletes file' (-not (Test-Path -LiteralPath $movedFile))
    Remove-FileDoItem -Path $movedTree -Permanent
    Assert-Case 'Remove-FileDoItem deletes folder tree' (-not (Test-Path -LiteralPath $movedTree))
    Remove-FileDoItem -Path (Join-Path $scratch 'missing-0181.txt') -Permanent
    Assert-Case 'Remove-FileDoItem missing path is no-op' $true

    # 10. Friction detection + FixHint + JSONL log
    $frictionLog = Join-Path $scratch 'friction.jsonl'
    $env:FILEDO_CLI_FRICTION_LOG = $frictionLog
    $badRes = Invoke-FileDoJson -Operation 'hash' -Arguments @('hash', '--definitely-invalid-flag-0181') 3>$null
    Assert-Case 'Invoke-FileDoJson flags friction & FixHint' (-not $badRes.Ok -and [bool]$badRes.Friction -and [bool]$badRes.FixHint)
    Assert-Case 'FILEDO_CLI_FRICTION_LOG receives JSONL row' ((Test-Path -LiteralPath $frictionLog -PathType Leaf) -and (@(Get-Content -LiteralPath $frictionLog).Count -ge 1))

    # 11. Native fallback (FILEDO_CLI_DISABLE=1)
    $env:FILEDO_CLI_DISABLE = '1'
    Reset-FileDoCliCache
    Assert-Case 'Fallback disables Resolve-FileDoCli' ($null -eq (Resolve-FileDoCli))
    Assert-Case 'Fallback Get-FileDoSha256 matches' ((Get-FileDoSha256 -Path $f1) -ceq $v2Hash)
    $fbMap = Get-FileDoDirSha256Map -Path $srcDir
    Assert-Case 'Fallback Get-FileDoDirSha256Map maps alpha.txt' ($fbMap['alpha.txt'] -ceq $v2Hash)
    $fbCopy = Join-Path $scratch 'fb-copy.txt'
    Copy-FileDoItem -Source $f1 -Destination $fbCopy -Replace -Permanent -Turbo
    Assert-Case 'Fallback Copy-FileDoItem -Turbo copies file' (Test-Path -LiteralPath $fbCopy -PathType Leaf)
    $fbTree = Join-Path $scratch 'fb-tree'
    Copy-FileDoItem -Source $srcDir -Destination $fbTree -Replace -Permanent
    Assert-Case 'Fallback Copy-FileDoItem copies directory tree' (Test-Path -LiteralPath (Join-Path $fbTree 'nested/beta.txt') -PathType Leaf)
    $fbMove = Join-Path $scratch 'fb-moved.txt'
    Move-FileDoItem -Source $fbCopy -Destination $fbMove -Replace -Permanent
    Assert-Case 'Fallback Move-FileDoItem moves file' ((Test-Path -LiteralPath $fbMove -PathType Leaf) -and -not (Test-Path -LiteralPath $fbCopy))
    $fbZip = Join-Path $scratch 'fb.zip'
    New-FileDoZip -Source $srcDir -Destination $fbZip -Level 6
    $zf = [IO.Compression.ZipFile]::OpenRead($fbZip)
    try { $fbHasNested = $null -ne $zf.GetEntry('nested/beta.txt') } finally { $zf.Dispose() }
    Assert-Case 'Fallback New-FileDoZip creates plain zip with nested/beta.txt' $fbHasNested
    $fbListed = @(Get-FileDoZipEntry -Path $plainZip)
    Assert-Case 'Fallback Get-FileDoZipEntry lists entries' ($fbListed.Count -ge 2)
    Assert-Case 'Fallback Get-FileDoZipEntryText reads entry' ((Get-FileDoZipEntryText -Path $plainZip -Entry 'alpha.txt') -ceq "alpha-v2`n")
    Assert-Case 'Fallback Get-FileDoZipEntryText -IgnoreCase matches' ((Get-FileDoZipEntryText -Path $plainZip -Entry 'ALPHA.TXT' -IgnoreCase) -ceq "alpha-v2`n")
    Assert-Case 'Fallback Get-FileDoZipEntryText absent is null' ($null -eq (Get-FileDoZipEntryText -Path $plainZip -Entry 'nope-0183.txt'))
    $fbExpand = Join-Path $scratch 'fb-expanded'
    Expand-FileDoZip -Path $fbZip -Destination $fbExpand -Force
    Assert-Case 'Fallback Expand-FileDoZip extracts archive' (Test-Path -LiteralPath (Join-Path $fbExpand 'nested/beta.txt') -PathType Leaf)
    $fbCmpSame = Compare-FileDoDirectory -Source $srcDir -Target $fbExpand
    Assert-Case 'Fallback Compare-FileDoDirectory equal returns true' ($fbCmpSame.Equal -and $fbCmpSame.ExitCode -eq 0)
    [IO.File]::WriteAllText((Join-Path $fbExpand 'alpha.txt'), "fb-changed`n", $utf8NoBom)
    $fbCmpDiff = Compare-FileDoDirectory -Source $srcDir -Target $fbExpand
    Assert-Case 'Fallback Compare-FileDoDirectory differing returns false' (-not $fbCmpDiff.Equal -and $fbCmpDiff.ExitCode -eq 1)
    $fbZipMap = Get-FileDoZipSha256Map -Path $plainZip
    Assert-Case 'Fallback Get-FileDoZipSha256Map matches hashes' ($fbZipMap.Count -eq 2 -and $fbZipMap['alpha.txt'] -ceq $v2Hash)
    Assert-Case 'Fallback Wait-FileDoPid on gone process returns true' (Wait-FileDoPid -ProcessId 999999 -Timeout '2s')
    $fbTi = Get-FileDoTextInfo -Path $f2
    Assert-Case 'Fallback Get-FileDoTextInfo returns files' (@($fbTi.files).Count -eq 1)
    $null = Invoke-FileDoReplaceText -Path @($f2) -OldFile $newTxt -NewFile $oldTxt -Expect '1'
    Assert-Case 'Fallback Invoke-FileDoReplaceText restores file' ([IO.File]::ReadAllText($f2) -eq "beta-content`n")
    Assert-Case 'Fallback Test-FileDoProcessRunning detects pwsh' (Test-FileDoProcessRunning -Name 'pwsh')
    Remove-FileDoItem -Path $fbMove -Permanent
    Assert-Case 'Fallback Remove-FileDoItem deletes file' (-not (Test-Path -LiteralPath $fbMove))
    Remove-FileDoItem -Path $fbTree -Permanent
    Assert-Case 'Fallback Remove-FileDoItem deletes folder tree' (-not (Test-Path -LiteralPath $fbTree))
} finally {
    if ($null -ne $savedDisable) { $env:FILEDO_CLI_DISABLE = $savedDisable } else { Remove-Item Env:FILEDO_CLI_DISABLE -ErrorAction SilentlyContinue }
    if ($null -ne $savedLog) { $env:FILEDO_CLI_FRICTION_LOG = $savedLog } else { Remove-Item Env:FILEDO_CLI_FRICTION_LOG -ErrorAction SilentlyContinue }
    Reset-FileDoCliCache
    Remove-Item -LiteralPath $scratch -Recurse -Force -ErrorAction SilentlyContinue
}

$ran = $script:pass + $script:fail
if ($script:fail -eq 0) {
    Write-Host "FILEDO-CLI: PASS ($ran cases)"
    exit 0
}
Write-Host "FILEDO-CLI: FAIL ($($script:fail) of $ran failed)"
exit 1
