#requires -Version 7.0
<#
.SYNOPSIS
    Capture a dated, zero-telemetry promotion metrics checkpoint for FastMediaSorter for Web.

.DESCRIPTION
    Implements PROMOTION.md section 7 (measurement without telemetry): reads only
    published or owner-held counters via gh api and live HTTP HEAD/GET probes,
    never estimates, and writes "unknown" whenever a counter cannot be read.
    Checksum files (SHA256SUMS.txt, *.sha256) are excluded from release download counts.

.PARAMETER Out
    Destination Markdown file path. Defaults to
    PLAN/FMSWEB-0061_promotion-before-first-release/evidence/metrics-<yyyy-MM-dd>.md.

.PARAMETER Repo
    GitHub repository slug (owner/name). Defaults to SerZhyAle/FastMediaSorter_WEB.

.PARAMETER SiteUrl
    Base URL of the product site. Defaults to https://serzhyale.github.io/FastMediaSorter_WEB/.

.EXAMPLE
    pwsh -NoProfile -File scripts/metrics-checkpoint.ps1
    pwsh -NoProfile -File scripts/metrics-checkpoint.ps1 -Out temp/FMSWEB-0061/metrics.md

    Exit codes: 0 PASS, 1 write or probe error, 2 missing gh CLI.
#>
[CmdletBinding()]
param(
    [string] $Out,
    [string] $Repo = 'SerZhyAle/FastMediaSorter_WEB',
    [string] $SiteUrl = 'https://serzhyale.github.io/FastMediaSorter_WEB/'
)

$ErrorActionPreference = 'Stop'
$repoRoot = Split-Path -Parent $PSScriptRoot
$today = (Get-Date).ToUniversalTime().ToString('yyyy-MM-dd')
$nowIso = (Get-Date).ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ssZ')

if (-not $Out) {
    $Out = Join-Path $repoRoot "PLAN/FMSWEB-0061_promotion-before-first-release/evidence/metrics-$today.md"
}
if (-not (Get-Command gh -ErrorAction SilentlyContinue)) {
    Write-Error 'METRICS: ERROR - gh CLI not found on PATH' -ErrorAction Continue
    exit 2
}

function Invoke-GhJson([string[]] $GhArgs) {
    $raw = & gh @GhArgs 2>$null
    if ($LASTEXITCODE -ne 0 -or -not $raw) { return $null }
    try { return ($raw -join "`n") | ConvertFrom-Json -DateKind String } catch { return $null }
}

function Get-HttpStatus([string] $Url) {
    try {
        $resp = Invoke-WebRequest -Uri $Url -Method Head -MaximumRedirection 5 -TimeoutSec 15 -SkipHttpErrorCheck
        return [int]$resp.StatusCode
    } catch {
        return 'unknown'
    }
}

$owner, $name = $Repo -split '/', 2
$repoObj = Invoke-GhJson @('api', "repos/$Repo")
$ogQuery = 'query($o:String!,$n:String!){repository(owner:$o,name:$n){usesCustomOpenGraphImage}}'
$ogObj = Invoke-GhJson @('api', 'graphql', '-f', "query=$ogQuery", '-f', "o=$owner", '-f', "n=$name")
$trafficObj = Invoke-GhJson @('api', "repos/$Repo/traffic/views")
$releasesObj = Invoke-GhJson @('api', "repos/$Repo/releases?per_page=100")

$stars = if ($null -ne $repoObj) { [string]$repoObj.stargazers_count } else { 'unknown' }
$forks = if ($null -ne $repoObj) { [string]$repoObj.forks_count } else { 'unknown' }
$issues = if ($null -ne $repoObj) { [string]$repoObj.open_issues_count } else { 'unknown' }
$desc = if ($null -ne $repoObj) { [string]$repoObj.description } else { 'unknown' }
$homepage = if ($null -ne $repoObj) { [string]$repoObj.homepage } else { 'unknown' }
$topics = if ($null -ne $repoObj -and $null -ne $repoObj.topics) { (@($repoObj.topics) -join ', ') } else { 'unknown' }
$customOg = if ($null -ne $ogObj -and $null -ne $ogObj.data -and $null -ne $ogObj.data.repository) {
    [string]$ogObj.data.repository.usesCustomOpenGraphImage
} else {
    'unknown'
}
$viewsCount = if ($null -ne $trafficObj -and $null -ne $trafficObj.count) { [string]$trafficObj.count } else { 'unknown' }
$viewsUniques = if ($null -ne $trafficObj -and $null -ne $trafficObj.uniques) { [string]$trafficObj.uniques } else { 'unknown' }

$releaseLines = [System.Collections.Generic.List[string]]::new()
$totalDownloads = 0
if ($null -eq $releasesObj) {
    $releaseLines.Add('| unknown | unknown | unknown | unknown |')
    $totalDownloadsDisplay = 'unknown'
} else {
    $rels = @($releasesObj)
    if ($rels.Count -eq 0) {
        $releaseLines.Add('| none | - | - | 0 |')
    } else {
        foreach ($rel in $rels) {
            $assets = @($rel.assets | Where-Object { $_.name -notmatch '(?i)(^SHA256SUMS\.txt$|\.sha256$)' })
            if ($assets.Count -eq 0) {
                $releaseLines.Add("| $($rel.tag_name) | $($rel.published_at) | (no non-checksum assets) | 0 |")
            } else {
                foreach ($asset in $assets) {
                    $dl = [int]$asset.download_count
                    $totalDownloads += $dl
                    $releaseLines.Add("| $($rel.tag_name) | $($rel.published_at) | $($asset.name) | $dl |")
                }
            }
        }
    }
    $totalDownloadsDisplay = [string]$totalDownloads
}

$base = $SiteUrl.TrimEnd('/') + '/'
$probeTargets = @(
    $base,
    "${base}ru/",
    "${base}uk/",
    "${base}guide.html",
    "${base}privacy.html",
    "${base}support.html",
    "${base}whats-new.html",
    "${base}sitemap.xml",
    "${base}robots.txt",
    "${base}assets/og-image.png"
)
$probeLines = [System.Collections.Generic.List[string]]::new()
foreach ($u in $probeTargets) {
    $code = Get-HttpStatus $u
    $probeLines.Add("| $u | $code |")
}

$hostRobotsStatus = 'unknown'
$hostRobotsHasSitemap = 'unknown'
try {
    $hr = Invoke-WebRequest -Uri 'https://serzhyale.github.io/robots.txt' -Method Get -TimeoutSec 15 -SkipHttpErrorCheck
    $hostRobotsStatus = [string]([int]$hr.StatusCode)
    $hostRobotsHasSitemap = [string]([bool]($hr.Content -match [regex]::Escape("${base}sitemap.xml")))
} catch {
    $hostRobotsStatus = 'unknown'
    $hostRobotsHasSitemap = 'unknown'
}

$lines = @(
    "# Metrics checkpoint - $today"
    ''
    "- Captured at (UTC): ``$nowIso``"
    "- Repository: ``$Repo``"
    "- Site base URL: ``$base``"
    '- Method: `pwsh -NoProfile -File scripts/metrics-checkpoint.ps1` (zero telemetry; GitHub API and HTTP probes only; checksum files excluded from download totals).'
    ''
    '## Repository counters'
    ''
    '| Metric | Value |'
    '| --- | --- |'
    "| Stars | $stars |"
    "| Forks | $forks |"
    "| Open issues | $issues |"
    "| Custom social preview (``usesCustomOpenGraphImage``) | $customOg |"
    "| Traffic views (14-day total) | $viewsCount |"
    "| Traffic views (14-day uniques) | $viewsUniques |"
    "| Total non-checksum release downloads | $totalDownloadsDisplay |"
    "| Homepage | $homepage |"
    "| Topics | $topics |"
    "| Description | $desc |"
    ''
    '## Release asset downloads (checksums excluded)'
    ''
    '| Tag | Published (UTC) | Asset | Downloads |'
    '| --- | --- | --- | --- |'
) + $releaseLines.ToArray() + @(
    ''
    '## Live site probes'
    ''
    '| URL | HTTP status |'
    '| --- | --- |'
) + $probeLines.ToArray() + @(
    ''
    "Host-root ``https://serzhyale.github.io/robots.txt``: HTTP ``$hostRobotsStatus``, lists ``${base}sitemap.xml``: ``$hostRobotsHasSitemap``."
    ''
    '## Consoles (owner-held; not queried headless)'
    ''
    '- Google Search Console (property `https://serzhyale.github.io/`): unknown in headless run (re-read at next attended sitting).'
    '- Bing Webmaster Tools (property `https://serzhyale.github.io/`): unknown in headless run (re-read at next attended sitting).'
)

$outDir = Split-Path -Parent $Out
if ($outDir) { New-Item -ItemType Directory -Force -Path $outDir | Out-Null }
[System.IO.File]::WriteAllText($Out, ($lines -join "`n") + "`n", [System.Text.UTF8Encoding]::new($false))
Write-Output "METRICS: PASS -> $Out"
exit 0
