<#
.SYNOPSIS
Builds the release bundle ZIP of the served web/ files, stamped with a tag-derived version, and the SHA-256
checksums of the final packaged bytes. No git tag, upload, or GitHub release is performed by this script.

The bundle is made from a staged copy of web/, never from the working tree in place:
  * test and debug bundles use the family debug badge on their identity artwork;
  * `index.html` gets `<meta name="fms-build" content="<version>">` (read by web/data/browser-facts.js, shown in
    About and the diagnostic report);
  * `version.json` is written beside it: the product name, the version and the tag;
  * `sw.js`, when present, has its two placeholders filled: the build and the list of the application files it
    caches (every staged file except `sw.js` and `version.json`).
The checksums and the ZIP are taken from the staged bytes, so SHA256SUMS.txt names what the person receives. A
successful build then reads the ZIP back and checks one stamp in the page, the version record, the worker and
every file hash.

As its last step a successful build records itself in the release ledger (RELEASE-LEDGER 0.5, folder
`dev/releases/`): package `app`, the given -Kind (release, test or debug; default release), the tag-derived version and
the ZIP as artifact. A ledger failure is reported as a warning and never fails the build; -DryRun stages and
prints but builds no ZIP, writes no checksum file and records nothing; -NoLedger builds and verifies the bundle
and records nothing (a check of the packager itself, not a release step); -SelfTest verifies the ZIP read-back
contract on a tiny scratch bundle without touching dist/.
Exit codes: 0 built (or dry run / self-test passed); 1 self-test failed; a thrown error otherwise.
#>
[CmdletBinding()]
param(
    [string]$Tag = '',
    [string]$OutDir = 'dist',
    [ValidateSet('release', 'test', 'debug')][string]$Kind = 'release',
    [switch]$DryRun,
    [switch]$NoLedger,
    [switch]$SelfTest
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

. (Join-Path $PSScriptRoot 'filedo-cli.ps1')

$repoRoot = Split-Path -Parent $PSScriptRoot
$webRoot = Join-Path $repoRoot 'web'
$licenseFile = Join-Path $repoRoot 'LICENSE'
$productName = 'FastMediaSorter for Web'
$utf8 = [System.Text.UTF8Encoding]::new($false)

function Read-Text([string]$path) { [System.IO.File]::ReadAllText($path, $utf8) }
function Write-Text([string]$path, [string]$text) { [System.IO.File]::WriteAllText($path, $text, $utf8) }

# Replaces a placeholder that must appear exactly once; anything else means the source and this script disagree.
function Set-Placeholder([string]$text, [string]$name, [string]$value, [string]$file) {
    $count = ([regex]::Matches($text, [regex]::Escape($name))).Count
    if ($count -ne 1) { throw "$file must carry $name exactly once (found $count)." }
    return $text.Replace($name, $value)
}

function Get-StagedEntries([string]$stageDir) {
    $hashMap = Get-FileDoDirSha256Map -Path $stageDir
    $entries = @()
    foreach ($f in (Get-ChildItem -LiteralPath $stageDir -Recurse -File | Sort-Object FullName)) {
        $rel = [System.IO.Path]::GetRelativePath($stageDir, $f.FullName) -replace '\\', '/'
        $sha = if ($hashMap.ContainsKey($rel)) { $hashMap[$rel] } else { Get-FileDoSha256 -Path $f.FullName }
        $entries += [PSCustomObject]@{
            RelativePath = $rel
            FullPath     = $f.FullName
            Sha256       = $sha
        }
    }
    return $entries
}

function Test-ReleaseBundleZip {
    param(
        [Parameter(Mandatory)][string]$ZipPath,
        [Parameter(Mandatory)][object[]]$ExpectedEntries,
        [Parameter(Mandatory)][string]$ExpectedVersion
    )
    $problems = [System.Collections.Generic.List[string]]::new()
    $zipEntries = @(Get-FileDoZipEntry -Path $ZipPath)
    $inZip = Get-FileDoZipSha256Map -Path $ZipPath
    if ($inZip.Count -ne $ExpectedEntries.Count) {
        $problems.Add("ZIP holds $($inZip.Count) files, checksums name $($ExpectedEntries.Count)")
    }
    foreach ($e in $ExpectedEntries) {
        if (-not $inZip.ContainsKey($e.RelativePath)) {
            $problems.Add("missing in ZIP: $($e.RelativePath)")
        } elseif ($inZip[$e.RelativePath] -cne $e.Sha256) {
            $problems.Add("hash differs in ZIP: $($e.RelativePath)")
        }
    }
    $pageText = Get-FileDoZipEntryText -Path $ZipPath -Entry 'web/index.html' -Listed $zipEntries
    $recordText = Get-FileDoZipEntryText -Path $ZipPath -Entry 'web/version.json' -Listed $zipEntries
    if ($null -eq $pageText -or $null -eq $recordText) {
        $problems.Add('web/index.html or web/version.json is not in the ZIP')
    } else {
        $stamps = [regex]::Matches($pageText, '<meta name="fms-build" content="([^"]*)">')
        if ($stamps.Count -ne 1 -or $stamps[0].Groups[1].Value -ne $ExpectedVersion) {
            $problems.Add("page stamp is not exactly one '$ExpectedVersion'")
        }
        $parsedRec = $recordText | ConvertFrom-Json
        if (-not $parsedRec -or -not $parsedRec.PSObject.Properties['version'] -or $parsedRec.version -ne $ExpectedVersion) {
            $problems.Add("version record is not '$ExpectedVersion'")
        }
    }
    $workerText = Get-FileDoZipEntryText -Path $ZipPath -Entry 'web/sw.js' -Listed $zipEntries
    if ($null -ne $workerText) {
        if ($workerText.Contains('__FMS_') -or -not $workerText.Contains("'$ExpectedVersion'")) {
            $problems.Add('worker is not stamped with the version')
        }
    }
    return $problems.ToArray()
}

if ($SelfTest) {
    $scratchParent = Join-Path $repoRoot 'temp/FMSWEB-0183'
    [void][IO.Directory]::CreateDirectory($scratchParent)
    $scratch = Join-Path $scratchParent ('bundle-selftest-' + [guid]::NewGuid().ToString('N').Substring(0, 8))
    $testVer = '0.0.0-selftest'
    $cases = 0
    $failures = 0
    function Assert-BundleTest([string]$Name, [bool]$Ok, [string]$Detail = '') {
        $script:cases++
        if ($Ok) { Write-Output "ok $Name" } else { $script:failures++; Write-Output "FAIL $Name ($Detail)" }
    }
    try {
        $stDir = Join-Path $scratch 'stage'
        $stWeb = Join-Path $stDir 'web'
        [void][IO.Directory]::CreateDirectory($stWeb)
        Write-Text (Join-Path $stWeb 'index.html') "<html><head><meta name=`"viewport`" content=`"width=device-width`">`n  <meta name=`"fms-build`" content=`"$testVer`">`n</head></html>`n"
        Write-Text (Join-Path $stWeb 'version.json') "{`"product`":`"$productName`",`"version`":`"$testVer`",`"tag`":`"v$testVer`"}`n"
        Write-Text (Join-Path $stWeb 'sw.js') "const BUILD = '$testVer';`n"
        Write-Text (Join-Path $stDir 'LICENSE') "MIT`n"

        $testEntries = @(Get-StagedEntries $stDir)
        $testZip = Join-Path $scratch 'bundle.zip'
        New-FileDoZip -Source $stDir -Destination $testZip -Level 6

        $p1 = @(Test-ReleaseBundleZip -ZipPath $testZip -ExpectedEntries $testEntries -ExpectedVersion $testVer)
        Assert-BundleTest 'valid bundle ZIP passes verification' ($p1.Count -eq 0) ($p1 -join '; ')

        $p2 = @(Test-ReleaseBundleZip -ZipPath $testZip -ExpectedEntries $testEntries -ExpectedVersion '9.9.9-wrong')
        Assert-BundleTest 'wrong expected version fails verification' ($p2.Count -ge 1) ($p2 -join '; ')

        $tampered = @($testEntries | ForEach-Object {
            if ($_.RelativePath -eq 'LICENSE') {
                [PSCustomObject]@{ RelativePath = $_.RelativePath; FullPath = $_.FullPath; Sha256 = ('0' * 64) }
            } else { $_ }
        })
        $p3 = @(Test-ReleaseBundleZip -ZipPath $testZip -ExpectedEntries $tampered -ExpectedVersion $testVer)
        Assert-BundleTest 'tampered expected hash fails verification' ((@($p3 | Where-Object { $_ -like 'hash differs in ZIP:*' }).Count) -ge 1) ($p3 -join '; ')

        $extra = @($testEntries) + @([PSCustomObject]@{ RelativePath = 'web/missing.js'; FullPath = ''; Sha256 = ('1' * 64) })
        $p4 = @(Test-ReleaseBundleZip -ZipPath $testZip -ExpectedEntries $extra -ExpectedVersion $testVer)
        Assert-BundleTest 'missing ZIP entry fails verification' ((@($p4 | Where-Object { $_ -like 'missing in ZIP:*' }).Count) -ge 1) ($p4 -join '; ')
    } finally {
        if (Test-Path -LiteralPath $scratch) {
            Remove-FileDoItem -Path $scratch -Permanent -IgnoreErrors
        }
    }
    $verdict = if ($failures -eq 0) { 'PASS' } else { 'FAIL' }
    Write-Output "SELFTEST: $verdict ($cases cases, $failures failed)"
    exit ([int]($failures -ne 0))
}

if (-not (Test-Path -LiteralPath $webRoot -PathType Container)) {
    throw "Source root not found: $webRoot"
}

if ([string]::IsNullOrWhiteSpace($Tag)) {
    $gitTag = (& git -C $repoRoot describe --tags --exact-match 2>$null)
    if ($LASTEXITCODE -eq 0 -and -not [string]::IsNullOrWhiteSpace($gitTag)) {
        $Tag = $gitTag.Trim()
    } elseif ($DryRun) {
        $Tag = 'v0.0.0-dryrun'
    } else {
        throw 'No git tag on HEAD and -Tag was not provided. Pass -Tag <vYY.MMDD.HHmm> or -DryRun.'
    }
}

$version = $Tag.Trim() -replace '^v', ''
if ([string]::IsNullOrWhiteSpace($version)) {
    throw "Derived version is empty from tag '$Tag'."
}
# The page reads a stamp of exactly this shape and nothing else (buildPattern in web/data/browser-facts.js), and the
# value is written into an HTML attribute and a JavaScript string unescaped.
if ($version -notmatch '^[A-Za-z0-9._+-]{1,64}$') {
    throw "Version '$version' is not a stamp the page accepts (letters, digits and . _ + -, at most 64)."
}

$bundleName = "FastMediaSorter-Web-$version.zip"
$resolvedOutDir = if ([System.IO.Path]::IsPathRooted($OutDir)) { $OutDir } else { Join-Path $repoRoot $OutDir }
$zipPath = Join-Path $resolvedOutDir $bundleName
$sumsPath = Join-Path $resolvedOutDir 'SHA256SUMS.txt'

$stageDir = Join-Path ([System.IO.Path]::GetTempPath()) ('fms-web-bundle-' + [System.Guid]::NewGuid().ToString('N'))
try {
    New-Item -ItemType Directory -Force -Path $stageDir | Out-Null
    $stagedWeb = Join-Path $stageDir 'web'
    Copy-FileDoItem -Source $webRoot -Destination $stagedWeb -Replace -Permanent -Turbo
    if ($Kind -ne 'release') {
        $stagedIdentity = Join-Path $stagedWeb 'assets/identity'
        $debugIdentity = Join-Path $repoRoot 'assets/identity/debug'
        foreach ($image in Get-ChildItem -LiteralPath $stagedIdentity -File) {
            Copy-FileDoItem -Source (Join-Path $debugIdentity $image.Name) -Destination $image.FullName -Replace -Permanent
        }
    }
    if (Test-Path -LiteralPath $licenseFile -PathType Leaf) {
        Copy-FileDoItem -Source $licenseFile -Destination (Join-Path $stageDir 'LICENSE') -Replace -Permanent
    }
    # One-click local launchers for Windows, macOS and Linux sit at the bundle root beside web/ (FMSWEB-0199).
    $launcherRoot = Join-Path $repoRoot 'launchers'
    if (Test-Path -LiteralPath $launcherRoot -PathType Container) {
        foreach ($launcher in Get-ChildItem -LiteralPath $launcherRoot -File) {
            Copy-FileDoItem -Source $launcher.FullName -Destination (Join-Path $stageDir $launcher.Name) -Replace -Permanent
        }
    }

    # The page: one build stamp after the viewport tag, on its own line in the file's own line ending.
    $indexPath = Join-Path $stagedWeb 'index.html'
    $index = Read-Text $indexPath
    if ($index -match 'name="fms-build"') { throw 'web/index.html already carries a build stamp.' }
    $viewport = [regex]'(<meta name="viewport"[^>]*>)(\r?\n)'
    if (-not $viewport.IsMatch($index)) { throw 'web/index.html has no viewport meta line to stamp after.' }
    $index = $viewport.Replace($index, "`$1`$2  <meta name=`"fms-build`" content=`"$version`">`$2", 1)
    Write-Text $indexPath $index

    # The version record.
    $record = [ordered]@{ product = $productName; version = $version; tag = $Tag.Trim() } | ConvertTo-Json -Compress
    Write-Text (Join-Path $stagedWeb 'version.json') ($record + "`n")

    # The worker: the build, and the application files it keeps (everything served except itself and the record).
    $workerPath = Join-Path $stagedWeb 'sw.js'
    if (Test-Path -LiteralPath $workerPath -PathType Leaf) {
        $assets = @(Get-ChildItem -LiteralPath $stagedWeb -Recurse -File |
            ForEach-Object { [System.IO.Path]::GetRelativePath($stagedWeb, $_.FullName) -replace '\\', '/' } |
            Where-Object { $_ -ne 'sw.js' -and $_ -ne 'version.json' } | Sort-Object)
        $worker = Read-Text $workerPath
        $worker = Set-Placeholder $worker '__FMS_BUILD__' $version 'web/sw.js'
        $worker = Set-Placeholder $worker '__FMS_ASSETS__' (ConvertTo-Json -InputObject $assets -Compress) 'web/sw.js'
        Write-Text $workerPath $worker
    }

    $entries = @(Get-StagedEntries $stageDir)

    if ($DryRun) {
        Write-Output "DRY-RUN: version=$version (tag=$Tag)"
        Write-Output "DRY-RUN: bundle=$zipPath"
        Write-Output "DRY-RUN: checksums=$sumsPath"
        Write-Output "DRY-RUN: files=$($entries.Count)"
        foreach ($e in $entries) {
            Write-Output "$($e.Sha256)  $($e.RelativePath)"
        }
    } else {
        New-Item -ItemType Directory -Force -Path $resolvedOutDir | Out-Null
        New-FileDoZip -Source $stageDir -Destination $zipPath -Level 6
        $zipHash = Get-FileDoSha256 -Path $zipPath

        $lines = @("$zipHash  $bundleName")
        foreach ($e in $entries) {
            $lines += "$($e.Sha256)  $($e.RelativePath)"
        }
        Set-Content -LiteralPath $sumsPath -Value $lines -Encoding UTF8

        # Read the finished ZIP back: what is checked is the file the person receives, not the staging copy.
        $problems = @(Test-ReleaseBundleZip -ZipPath $zipPath -ExpectedEntries $entries -ExpectedVersion $version)
        if ($problems.Count -gt 0) {
            throw ("BUNDLE-VERIFY: FAIL`n" + ($problems -join "`n"))
        }
        Write-Output "BUNDLE-VERIFY: PASS files=$($entries.Count) stamp=$version"
        Write-Output "BUNDLE: PASS version=$version zip=$zipPath sha256=$zipHash files=$($entries.Count)"
    }
} finally {
    if (Test-Path -LiteralPath $stageDir) {
        Remove-FileDoItem -Path $stageDir -Permanent -IgnoreErrors
    }
}

if ($DryRun -or $NoLedger) { exit 0 }

# Release ledger: the last step of a successful build; reported, never fatal.
$harnessPath = Join-Path $PSScriptRoot 'harness.ps1'
if (-not (Test-Path -LiteralPath $harnessPath -PathType Leaf)) {
    Write-Warning 'release ledger not updated: scripts/harness.ps1 is not present'
} else {
    try {
        & pwsh -NoProfile -File $harnessPath 'releases/release-ledger' 'build' `
            -Package app -Kind $Kind -Version $version -Artifact $zipPath
        if ($LASTEXITCODE -ne 0) { Write-Warning "release ledger not updated (exit $LASTEXITCODE)" }
    } catch {
        Write-Warning "release ledger not updated: $($_.Exception.Message)"
    }
}
