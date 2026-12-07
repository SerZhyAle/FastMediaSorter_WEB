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

As its last step a successful build records itself in the release ledger (RELEASE-LEDGER 0.1, folder
`releases/`): package `app`, the given -Kind (release, test or debug; default release), the tag-derived version and
the ZIP as artifact. A ledger failure is reported as a warning and never fails the build; -DryRun stages and
prints but builds no ZIP, writes no checksum file and records nothing; -NoLedger builds and verifies the bundle
and records nothing (a check of the packager itself, not a release step).
Exit codes: 0 built (or dry run); a thrown error otherwise.
#>
[CmdletBinding()]
param(
    [string]$Tag = '',
    [string]$OutDir = 'dist',
    [ValidateSet('release', 'test', 'debug')][string]$Kind = 'release',
    [switch]$DryRun,
    [switch]$NoLedger
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

$repoRoot = Split-Path -Parent $PSScriptRoot
$webRoot = Join-Path $repoRoot 'web'
$licenseFile = Join-Path $repoRoot 'LICENSE'
$productName = 'FastMediaSorter for Web'
$utf8 = [System.Text.UTF8Encoding]::new($false)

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

function Read-Text([string]$path) { [System.IO.File]::ReadAllText($path, $utf8) }
function Write-Text([string]$path, [string]$text) { [System.IO.File]::WriteAllText($path, $text, $utf8) }

# Replaces a placeholder that must appear exactly once; anything else means the source and this script disagree.
function Set-Placeholder([string]$text, [string]$name, [string]$value, [string]$file) {
    $count = ([regex]::Matches($text, [regex]::Escape($name))).Count
    if ($count -ne 1) { throw "$file must carry $name exactly once (found $count)." }
    return $text.Replace($name, $value)
}

function Get-StagedEntries([string]$stageDir) {
    $entries = @()
    foreach ($f in (Get-ChildItem -LiteralPath $stageDir -Recurse -File | Sort-Object FullName)) {
        $entries += [PSCustomObject]@{
            RelativePath = [System.IO.Path]::GetRelativePath($stageDir, $f.FullName) -replace '\\', '/'
            FullPath     = $f.FullName
            Sha256       = (Get-FileHash -LiteralPath $f.FullName -Algorithm SHA256).Hash.ToLowerInvariant()
        }
    }
    return $entries
}

$stageDir = Join-Path ([System.IO.Path]::GetTempPath()) ('fms-web-bundle-' + [System.Guid]::NewGuid().ToString('N'))
try {
    New-Item -ItemType Directory -Force -Path $stageDir | Out-Null
    $stagedWeb = Join-Path $stageDir 'web'
    Copy-Item -LiteralPath $webRoot -Destination $stagedWeb -Recurse -Force
    if ($Kind -ne 'release') {
        $stagedIdentity = Join-Path $stagedWeb 'assets/identity'
        $debugIdentity = Join-Path $repoRoot 'assets/identity/debug'
        foreach ($image in Get-ChildItem -LiteralPath $stagedIdentity -File) {
            Copy-Item -LiteralPath (Join-Path $debugIdentity $image.Name) -Destination $image.FullName -Force
        }
    }
    if (Test-Path -LiteralPath $licenseFile -PathType Leaf) {
        Copy-Item -LiteralPath $licenseFile -Destination (Join-Path $stageDir 'LICENSE') -Force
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

    $entries = Get-StagedEntries $stageDir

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
        if (Test-Path -LiteralPath $zipPath) {
            Remove-Item -LiteralPath $zipPath -Force
        }
        Compress-Archive -Path (Join-Path $stageDir '*') -DestinationPath $zipPath -CompressionLevel Optimal
        $zipHash = (Get-FileHash -LiteralPath $zipPath -Algorithm SHA256).Hash.ToLowerInvariant()

        $lines = @("$zipHash  $bundleName")
        foreach ($e in $entries) {
            $lines += "$($e.Sha256)  $($e.RelativePath)"
        }
        Set-Content -LiteralPath $sumsPath -Value $lines -Encoding UTF8

        # Read the finished ZIP back: what is checked is the file the person receives, not the staging copy.
        Add-Type -AssemblyName System.IO.Compression.FileSystem
        $archive = [System.IO.Compression.ZipFile]::OpenRead($zipPath)
        try {
            $inZip = @{}
            foreach ($entry in $archive.Entries) {
                if ($entry.FullName.EndsWith('/') -or $entry.FullName.EndsWith('\')) { continue }
                $stream = $entry.Open()
                try {
                    $sha = [System.Security.Cryptography.SHA256]::Create()
                    $inZip[($entry.FullName -replace '\\', '/')] = ([System.BitConverter]::ToString($sha.ComputeHash($stream)) -replace '-', '').ToLowerInvariant()
                } finally { $stream.Dispose() }
            }
            $problems = @()
            if ($inZip.Count -ne $entries.Count) { $problems += "ZIP holds $($inZip.Count) files, checksums name $($entries.Count)" }
            foreach ($e in $entries) {
                if (-not $inZip.ContainsKey($e.RelativePath)) { $problems += "missing in ZIP: $($e.RelativePath)" }
                elseif ($inZip[$e.RelativePath] -ne $e.Sha256) { $problems += "hash differs in ZIP: $($e.RelativePath)" }
            }
            $pageEntry = $archive.GetEntry('web/index.html')
            $recordEntry = $archive.GetEntry('web/version.json')
            if ($null -eq $pageEntry -or $null -eq $recordEntry) {
                $problems += 'web/index.html or web/version.json is not in the ZIP'
            } else {
                $reader = [System.IO.StreamReader]::new($pageEntry.Open(), $utf8)
                try { $pageText = $reader.ReadToEnd() } finally { $reader.Dispose() }
                $reader = [System.IO.StreamReader]::new($recordEntry.Open(), $utf8)
                try { $recordText = $reader.ReadToEnd() } finally { $reader.Dispose() }
                $stamps = [regex]::Matches($pageText, '<meta name="fms-build" content="([^"]*)">')
                if ($stamps.Count -ne 1 -or $stamps[0].Groups[1].Value -ne $version) { $problems += "page stamp is not exactly one '$version'" }
                if (($recordText | ConvertFrom-Json).version -ne $version) { $problems += "version record is not '$version'" }
            }
            $workerEntry = $archive.GetEntry('web/sw.js')
            if ($null -ne $workerEntry) {
                $reader = [System.IO.StreamReader]::new($workerEntry.Open(), $utf8)
                try { $workerText = $reader.ReadToEnd() } finally { $reader.Dispose() }
                if ($workerText.Contains('__FMS_') -or -not $workerText.Contains("'$version'")) { $problems += 'worker is not stamped with the version' }
            }
        } finally { $archive.Dispose() }
        if ($problems.Count -gt 0) {
            throw ("BUNDLE-VERIFY: FAIL`n" + ($problems -join "`n"))
        }
        Write-Output "BUNDLE-VERIFY: PASS files=$($entries.Count) stamp=$version"
        Write-Output "BUNDLE: PASS version=$version zip=$zipPath sha256=$zipHash files=$($entries.Count)"
    }
} finally {
    if (Test-Path -LiteralPath $stageDir) {
        Remove-Item -LiteralPath $stageDir -Recurse -Force
    }
}

if ($DryRun -or $NoLedger) { exit 0 }

# Release ledger: the last step of a successful build; reported, never fatal.
$harnessPath = Join-Path $PSScriptRoot 'harness.ps1'
if (-not (Test-Path -LiteralPath $harnessPath -PathType Leaf)) {
    Write-Warning 'release ledger not updated: tools/harness.ps1 is not present'
} else {
    try {
        & pwsh -NoProfile -File $harnessPath 'releases/release-ledger' 'build' `
            -Package app -Kind $Kind -Version $version -Artifact $zipPath
        if ($LASTEXITCODE -ne 0) { Write-Warning "release ledger not updated (exit $LASTEXITCODE)" }
    } catch {
        Write-Warning "release ledger not updated: $($_.Exception.Message)"
    }
}
