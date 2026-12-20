<#
.SYNOPSIS
    Shared FileDO CLI wrapper with capability probing, friction detection, and native fallbacks.

.DESCRIPTION
    Dot-sourced helper library for FastMediaSorter for Web automation scripts (FMSWEB-0181, FMSWEB-0183).
    Works under both PowerShell 7 (pwsh) and Windows PowerShell 5.1 (powershell).
    Probes `filedo commands --json` once per process, appends `nohist` only on operations
    that advertise it in `commands --json`, appends `--json`, decodes FileDO output as UTF-8
    regardless of console OEM code page, detects unexpected exit codes or JSON/exitCode
    mismatches with concrete fix hints, and falls back cleanly to native PowerShell/.NET
    operations when `filedo.exe` is absent or lacks the operation.
    Set FILEDO_CLI_DISABLE=1 to force native fallback, or FILEDO_CLI_FRICTION_LOG to a
    JSONL path to capture structured friction records.

    Verified by: pwsh -NoProfile -File scripts/test-filedo-cli.ps1
#>

if (-not (Get-Variable -Name 'FileDoCliProbed' -Scope Script -ErrorAction SilentlyContinue)) {
    $script:FileDoCliProbed = $false
}
if (-not (Get-Variable -Name 'FileDoCliCache' -Scope Script -ErrorAction SilentlyContinue)) {
    $script:FileDoCliCache = $null
}

function Reset-FileDoCliCache {
    $script:FileDoCliCache = $null
    $script:FileDoCliProbed = $false
}

function Write-FileDoFrictionRecord {
    param(
        [Parameter(Mandatory)][string]$Operation,
        [Parameter(Mandatory)][string[]]$Arguments,
        [Parameter(Mandatory)][int]$ExitCode,
        [Parameter(Mandatory)][string]$Friction,
        [string]$FixHint = '',
        [string]$RawTail = ''
    )

    $logPath = $env:FILEDO_CLI_FRICTION_LOG
    if ([string]::IsNullOrWhiteSpace($logPath)) { return }

    try {
        $dir = Split-Path -Parent $logPath
        if ($dir -and -not [IO.Directory]::Exists($dir)) {
            [void][IO.Directory]::CreateDirectory($dir)
        }
        $tail = if ($RawTail.Length -gt 600) { $RawTail.Substring($RawTail.Length - 600) } else { $RawTail }
        $row = [ordered]@{
            timestampUtc = [DateTime]::UtcNow.ToString('o')
            operation    = $Operation
            arguments    = @($Arguments)
            exitCode     = $ExitCode
            friction     = $Friction
            fixHint      = $FixHint
            outputTail   = $tail
        }
        $line = ($row | ConvertTo-Json -Compress -Depth 4) + [Environment]::NewLine
        [IO.File]::AppendAllText($logPath, $line, [Text.UTF8Encoding]::new($false))
    } catch {
        # Never turn friction telemetry into a caller failure.
    }
}

function Get-FileDoFrictionFixHint {
    param(
        [string]$Operation,
        [int]$ExitCode,
        [string]$FrictionText,
        [string]$RawText
    )

    $combined = "$FrictionText $RawText"
    if ($combined -match 'nohist|Expected --name with one non-empty value') {
        return "Accept/ignore 'nohist' across all FileDO command families (query/vd) or filter by 'commands --json' options."
    }
    if ($combined -match 'non-JSON|JSON parse|empty output') {
        return "Ensure 'filedo $Operation --json' emits a single valid JSON object on stdout even on errors."
    }
    if ($combined -match 'ExitCode mismatch') {
        return "Align process exitCode with the JSON payload 'exitCode' field for 'filedo $Operation'."
    }
    if ($ExitCode -eq 10) {
        return "Verify CLI argument order/flags for 'filedo $Operation' against 'filedo commands --json' and consider accepting standard option aliases."
    }
    return "Inspect 'filedo $Operation' failure (exit $ExitCode) and log a FileDO fix ticket if unexpected."
}

function Invoke-FileDoExe {
    # FileDO writes UTF-8, while PowerShell decodes native stdout using [Console]::OutputEncoding:
    # an OEM console (such as cp866) would damage non-ASCII paths in the JSON response.
    param(
        [Parameter(Mandatory)][string]$Exe,
        [Parameter(Mandatory)][string[]]$Arguments
    )
    $saved = $null
    try {
        $saved = [Console]::OutputEncoding
        [Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
    } catch {
        $saved = $null
    }
    try {
        & $Exe @Arguments 2>&1
    } finally {
        if ($null -ne $saved) {
            try { [Console]::OutputEncoding = $saved } catch { }
        }
    }
}

function Resolve-FileDoCli {
    if ($env:FILEDO_CLI_DISABLE -eq '1') {
        return $null
    }
    if ($script:FileDoCliProbed) {
        return $script:FileDoCliCache
    }
    $script:FileDoCliProbed = $true

    $candidates = New-Object System.Collections.Generic.List[string]
    if (-not [string]::IsNullOrWhiteSpace($env:FILEDO_CLI_EXE)) {
        [void]$candidates.Add($env:FILEDO_CLI_EXE)
    }
    # On Windows a PATH entry may hold an extensionless 'filedo' (a Git Bash shim in ~/bin). PowerShell
    # resolves it first and calling it opens the "Select an app" dialog, which blocks the caller.
    $cmd = Get-Command filedo -CommandType Application -All -ErrorAction SilentlyContinue |
        Where-Object { $env:OS -ne 'Windows_NT' -or [IO.Path]::GetExtension($_.Source) } |
        Select-Object -First 1
    if ($cmd -and $cmd.Source) {
        [void]$candidates.Add($cmd.Source)
    }
    if (-not [string]::IsNullOrWhiteSpace($env:SZA_DELIVERY_ROOT)) {
        [void]$candidates.Add((Join-Path $env:SZA_DELIVERY_ROOT 'filedo.exe'))
    }

    $exe = $null
    foreach ($c in $candidates) {
        if ($c -and (Test-Path -LiteralPath $c -PathType Leaf)) {
            $exe = $c
            break
        }
    }
    if (-not $exe) {
        $script:FileDoCliCache = $null
        return $null
    }

    $ops = New-Object 'System.Collections.Generic.HashSet[string]' ([System.StringComparer]::OrdinalIgnoreCase)
    $noHistOps = New-Object 'System.Collections.Generic.HashSet[string]' ([System.StringComparer]::OrdinalIgnoreCase)
    $options = @{}
    try {
        $raw = Invoke-FileDoExe -Exe $exe -Arguments @('commands', '--json')
        $code = $LASTEXITCODE
        $text = ($raw | Out-String).Trim()
        if ($code -ne 0 -or -not $text) {
            $friction = "friction on 'commands --json': exit=$code"
            $hint = "Ensure 'filedo commands --json' returns exit 0 and valid JSON."
            Write-Warning "[filedo-cli] $friction | fix: $hint"
            Write-FileDoFrictionRecord -Operation 'commands' -Arguments @('commands', '--json') -ExitCode $code -Friction $friction -FixHint $hint -RawTail $text
            $script:FileDoCliCache = $null
            return $null
        }
        $manifest = $text | ConvertFrom-Json
        if ($manifest.PSObject.Properties['families']) {
            foreach ($fam in @($manifest.families)) {
                foreach ($op in @($fam.operations)) {
                    if ($op.name) {
                        $opName = [string]$op.name
                        [void]$ops.Add($opName)
                        if ($op.PSObject.Properties['options']) {
                            $optArr = [string[]]@($op.options)
                            $options[$opName] = $optArr
                            if ($optArr -contains 'nohist') {
                                [void]$noHistOps.Add($opName)
                            }
                        }
                    }
                }
            }
        }
        if ($manifest.PSObject.Properties['commands']) {
            foreach ($c in @($manifest.commands)) {
                if ($c.name) { [void]$ops.Add([string]$c.name) }
            }
        }
    } catch {
        $friction = "friction probing '$exe commands --json': $($_.Exception.Message)"
        $hint = "Ensure 'filedo commands --json' outputs valid UTF-8 JSON."
        Write-Warning "[filedo-cli] $friction | fix: $hint"
        Write-FileDoFrictionRecord -Operation 'commands' -Arguments @('commands', '--json') -ExitCode -1 -Friction $friction -FixHint $hint -RawTail $_.Exception.Message
        $script:FileDoCliCache = $null
        return $null
    }

    $script:FileDoCliCache = @{
        Exe       = $exe
        Ops       = $ops
        NoHistOps = $noHistOps
        Options   = $options
    }
    return $script:FileDoCliCache
}

function Test-FileDoCliOption {
    [CmdletBinding()]
    param(
        [Parameter(Mandatory)][string]$Operation,
        [Parameter(Mandatory)][string]$Option
    )
    $cli = Resolve-FileDoCli
    if ($null -eq $cli -or -not $cli.Options.ContainsKey($Operation)) { return $false }
    return ($cli.Options[$Operation] -contains $Option)
}

function Test-FileDoCliOperation {
    [CmdletBinding()]
    param(
        [Parameter(Mandatory)][string]$Name
    )
    $cli = Resolve-FileDoCli
    if ($null -eq $cli) { return $false }
    return $cli.Ops.Contains($Name)
}

function Invoke-FileDoJson {
    [CmdletBinding()]
    param(
        [Parameter(Mandatory)][string]$Operation,
        [Parameter(Mandatory)][string[]]$Arguments,
        [int[]]$AllowExitCodes = @(0)
    )
    $cli = Resolve-FileDoCli
    if ($null -eq $cli -or -not $cli.Ops.Contains($Operation)) {
        return [pscustomobject]@{
            Available = $false
            Ok        = $false
            ExitCode  = -1
            Json      = $null
            Raw       = ''
            Friction  = $null
            FixHint   = $null
        }
    }

    $argv = New-Object System.Collections.Generic.List[string]
    foreach ($a in $Arguments) {
        if ($null -ne $a -and $a -ne '') { [void]$argv.Add([string]$a) }
    }
    if ($cli.NoHistOps.Contains($Operation) -and ($argv -notcontains 'nohist') -and ($argv -notcontains 'no_history')) {
        [void]$argv.Add('nohist')
    }
    if ($argv -notcontains '--json') {
        [void]$argv.Add('--json')
    }

    $rawLines = @(Invoke-FileDoExe -Exe $cli.Exe -Arguments $argv.ToArray())
    $exitCode = $LASTEXITCODE
    $rawText = ($rawLines | ForEach-Object { [string]$_ }) -join "`n"
    $lastLine = @($rawLines | ForEach-Object { ([string]$_).Trim() } | Where-Object { $_ }) | Select-Object -Last 1

    $parsed = $null
    $parseErr = $null
    if ($lastLine -and $lastLine.StartsWith('{')) {
        try {
            $parsed = $lastLine | ConvertFrom-Json
        } catch {
            $parseErr = $_.Exception.Message
        }
    } elseif ($lastLine) {
        $parseErr = "non-JSON output: $lastLine"
    } else {
        $parseErr = 'empty output'
    }

    $friction = $null
    if ($parseErr) {
        $friction = "JSON parse friction on '$Operation' (exit $exitCode): $parseErr"
    } elseif ($parsed.PSObject.Properties['exitCode'] -and [int]$parsed.exitCode -ne $exitCode) {
        $friction = "ExitCode mismatch on '$Operation': process=$exitCode json=$($parsed.exitCode)"
    } elseif ($AllowExitCodes -notcontains $exitCode) {
        $msg = if ($parsed.PSObject.Properties['message'] -and $parsed.message) { [string]$parsed.message } else { $lastLine }
        $friction = "Command '$Operation' exited $($exitCode): $msg"
    }

    $fixHint = $null
    if ($friction) {
        $fixHint = Get-FileDoFrictionFixHint -Operation $Operation -ExitCode $exitCode -FrictionText $friction -RawText $rawText
        Write-Warning "[filedo-cli] $friction | fix: $fixHint"
        Write-FileDoFrictionRecord -Operation $Operation -Arguments $argv.ToArray() -ExitCode $exitCode -Friction $friction -FixHint $fixHint -RawTail $rawText
    }

    $ok = ($AllowExitCodes -contains $exitCode) -and ($null -ne $parsed)
    return [pscustomobject]@{
        Available = $true
        Ok        = $ok
        ExitCode  = $exitCode
        Json      = $parsed
        Raw       = $rawText
        Friction  = $friction
        FixHint   = $fixHint
    }
}

function ConvertTo-FileDoFullPath([string]$Path) {
    if ([IO.Path]::IsPathRooted($Path)) {
        return [IO.Path]::GetFullPath($Path)
    }
    return [IO.Path]::GetFullPath((Join-Path (Get-Location).Path $Path))
}

function Get-FileDoSha256 {
    [CmdletBinding()]
    param(
        [Parameter(Mandatory)][string]$Path,
        [switch]$Upper
    )
    $full = ConvertTo-FileDoFullPath $Path
    $res = Invoke-FileDoJson -Operation 'hash' -Arguments @('hash', $full)
    if ($res.Available) {
        if (-not $res.Ok -or -not $res.Json.data -or -not $res.Json.data.hash) {
            throw "filedo hash failed for '$Path' (exit $($res.ExitCode)): $($res.Friction)"
        }
        $hex = [string]$res.Json.data.hash
        if ($Upper) { return $hex.ToUpperInvariant() }
        return $hex.ToLowerInvariant()
    }
    $hex = (Get-FileHash -LiteralPath $full -Algorithm SHA256).Hash
    if ($Upper) { return $hex.ToUpperInvariant() }
    return $hex.ToLowerInvariant()
}

function Get-FileDoDirSha256Map {
    [CmdletBinding()]
    param(
        [Parameter(Mandatory)][string]$Path,
        [switch]$Upper
    )
    $full = ConvertTo-FileDoFullPath $Path
    $map = @{}
    $res = Invoke-FileDoJson -Operation 'hash' -Arguments @('hash', $full)
    if ($res.Available) {
        if (-not $res.Ok -or -not $res.Json.data) {
            throw "filedo hash failed for folder '$Path' (exit $($res.ExitCode)): $($res.Friction)"
        }
        foreach ($entry in @($res.Json.data.files)) {
            if (-not $entry -or -not $entry.path -or -not $entry.hash) { continue }
            $rel = ([string]$entry.path) -replace '\\', '/'
            $hex = [string]$entry.hash
            $hex = if ($Upper) { $hex.ToUpperInvariant() } else { $hex.ToLowerInvariant() }
            $map[$rel] = $hex
            $abs = [IO.Path]::GetFullPath((Join-Path $full ($rel -replace '/', '\')))
            $map[$abs] = $hex
        }
        return $map
    }

    if (Test-Path -LiteralPath $full -PathType Container) {
        $basePrefix = $full.TrimEnd('\', '/') + '\'
        foreach ($f in (Get-ChildItem -LiteralPath $full -Recurse -File)) {
            $rel = if ($f.FullName.StartsWith($basePrefix, [System.StringComparison]::OrdinalIgnoreCase)) {
                $f.FullName.Substring($basePrefix.Length) -replace '\\', '/'
            } else {
                $f.Name
            }
            $hex = (Get-FileHash -LiteralPath $f.FullName -Algorithm SHA256).Hash
            $hex = if ($Upper) { $hex.ToUpperInvariant() } else { $hex.ToLowerInvariant() }
            $map[$rel] = $hex
            $map[$f.FullName] = $hex
        }
    }
    return $map
}

function Copy-FileDoItem {
    [CmdletBinding()]
    param(
        [Parameter(Mandatory)][string]$Source,
        [Parameter(Mandatory)][string]$Destination,
        [switch]$Replace,
        [switch]$Permanent,
        [switch]$Turbo
    )
    $srcFull = ConvertTo-FileDoFullPath $Source
    $dstFull = ConvertTo-FileDoFullPath $Destination

    if (Test-FileDoCliOperation 'copy') {
        $srcIsDir = Test-Path -LiteralPath $srcFull -PathType Container
        if ($srcIsDir) {
            if (-not (Test-Path -LiteralPath $dstFull -PathType Container)) {
                [void][IO.Directory]::CreateDirectory($dstFull)
            }
        } else {
            $dstParent = if (Test-Path -LiteralPath $dstFull -PathType Container) { $dstFull } else { Split-Path -Parent $dstFull }
            if ($dstParent -and -not (Test-Path -LiteralPath $dstParent -PathType Container)) {
                [void][IO.Directory]::CreateDirectory($dstParent)
            }
        }

        $argsList = New-Object System.Collections.Generic.List[string]
        [void]$argsList.Add('copy')
        [void]$argsList.Add($srcFull)
        [void]$argsList.Add($dstFull)
        if ($Replace) { [void]$argsList.Add('replace') }
        if ($Permanent) { [void]$argsList.Add('--permanent') }
        if ($Turbo -and (Test-FileDoCliOption -Operation 'copy' -Option '--turbo')) { [void]$argsList.Add('--turbo') }
        $allow = if ($Replace) { @(0) } else { @(0, 2) }
        $res = Invoke-FileDoJson -Operation 'copy' -Arguments $argsList.ToArray() -AllowExitCodes $allow
        if (-not $res.Ok) {
            throw "filedo copy failed '$Source' -> '$Destination' (exit $($res.ExitCode)): $($res.Friction)"
        }
        return
    }

    if (Test-Path -LiteralPath $srcFull -PathType Container) {
        if (-not (Test-Path -LiteralPath $dstFull -PathType Container)) {
            [void][IO.Directory]::CreateDirectory($dstFull)
        }
        foreach ($child in @(Get-ChildItem -LiteralPath $srcFull -Force)) {
            Copy-Item -LiteralPath $child.FullName -Destination $dstFull -Recurse -Force:$Replace
        }
    } else {
        $dstParent = if (Test-Path -LiteralPath $dstFull -PathType Container) { $dstFull } else { Split-Path -Parent $dstFull }
        if ($dstParent -and -not (Test-Path -LiteralPath $dstParent -PathType Container)) {
            [void][IO.Directory]::CreateDirectory($dstParent)
        }
        Copy-Item -LiteralPath $srcFull -Destination $dstFull -Force:$Replace
    }
}

function Move-FileDoItem {
    [CmdletBinding()]
    param(
        [Parameter(Mandatory)][string]$Source,
        [Parameter(Mandatory)][string]$Destination,
        [switch]$Replace,
        [switch]$Permanent
    )
    $srcFull = ConvertTo-FileDoFullPath $Source
    $dstFull = ConvertTo-FileDoFullPath $Destination

    $dstParent = Split-Path -Parent $dstFull
    if ($dstParent -and -not (Test-Path -LiteralPath $dstParent -PathType Container)) {
        [void][IO.Directory]::CreateDirectory($dstParent)
    }

    if (Test-FileDoCliOperation 'move') {
        $argsList = New-Object System.Collections.Generic.List[string]
        [void]$argsList.Add('move')
        [void]$argsList.Add($srcFull)
        [void]$argsList.Add($dstFull)
        [void]$argsList.Add('--yes')
        if ($Replace) { [void]$argsList.Add('--replace') }
        if ($Permanent) {
            [void]$argsList.Add('--permanent')
            if (Test-FileDoCliOption -Operation 'move' -Option '--no-undo') { [void]$argsList.Add('--no-undo') }
        }
        $res = Invoke-FileDoJson -Operation 'move' -Arguments $argsList.ToArray() -AllowExitCodes @(0)
        if (-not $res.Ok) {
            throw "filedo move failed '$Source' -> '$Destination' (exit $($res.ExitCode)): $($res.Friction)"
        }
        return
    }

    Move-Item -LiteralPath $srcFull -Destination $dstFull -Force:$Replace
}

function Remove-FileDoItem {
    [CmdletBinding()]
    param(
        [Parameter(Mandatory)][string]$Path,
        [switch]$Permanent,
        [switch]$IgnoreErrors
    )
    $full = ConvertTo-FileDoFullPath $Path
    if (-not (Test-Path -LiteralPath $full)) {
        return
    }

    if (Test-FileDoCliOperation 'delete') {
        $argsList = New-Object System.Collections.Generic.List[string]
        [void]$argsList.Add('delete')
        [void]$argsList.Add($full)
        [void]$argsList.Add('--yes')
        if ($Permanent) {
            [void]$argsList.Add('--permanent')
            if (Test-FileDoCliOption -Operation 'delete' -Option '--no-undo') { [void]$argsList.Add('--no-undo') }
        }
        $res = Invoke-FileDoJson -Operation 'delete' -Arguments $argsList.ToArray() -AllowExitCodes @(0, 11)
        if ($res.Ok -and -not (Test-Path -LiteralPath $full)) {
            return
        }
        if ($res.ExitCode -eq 11 -and -not (Test-Path -LiteralPath $full)) {
            return
        }
        if ($IgnoreErrors) {
            Remove-Item -LiteralPath $full -Recurse -Force -ErrorAction SilentlyContinue
            return
        }
        throw "filedo delete failed for '$Path' (exit $($res.ExitCode)): $($res.Friction)"
    }

    if ($IgnoreErrors) {
        Remove-Item -LiteralPath $full -Recurse -Force -ErrorAction SilentlyContinue
    } else {
        Remove-Item -LiteralPath $full -Recurse -Force
    }
}

function Test-FileDoProcessRunning {
    [CmdletBinding()]
    param(
        [Parameter(Mandatory)][string]$Name
    )
    $exeName = if ($Name.EndsWith('.exe', [System.StringComparison]::OrdinalIgnoreCase)) { $Name } else { "$Name.exe" }
    $res = Invoke-FileDoJson -Operation 'query processes' -Arguments @('query', 'processes', '--name', $exeName)
    if ($res.Available -and $res.Ok -and $res.Json.data) {
        return (@($res.Json.data.processes).Count -gt 0)
    }
    $short = [IO.Path]::GetFileNameWithoutExtension($Name)
    return [bool](Get-Process -Name $short -ErrorAction SilentlyContinue | Select-Object -First 1)
}

function New-FileDoZip {
    [CmdletBinding()]
    param(
        [Parameter(Mandatory)][string]$Source,
        [Parameter(Mandatory)][string]$Destination,
        [ValidateRange(0, 9)][int]$Level = 6,
        [switch]$IncludeRoot
    )
    $srcFull = ConvertTo-FileDoFullPath $Source
    $dstFull = ConvertTo-FileDoFullPath $Destination
    $dstParent = Split-Path -Parent $dstFull
    if ($dstParent -and -not (Test-Path -LiteralPath $dstParent -PathType Container)) {
        [void][IO.Directory]::CreateDirectory($dstParent)
    }
    if (Test-Path -LiteralPath $dstFull) {
        Remove-FileDoItem -Path $dstFull -Permanent
    }

    # `filedo backup <dir> to <zip>` packs folder contents at archive root; `--include-root` keeps
    # `<dir>/` as the top entry, and builds without it fall back to ZipFile::CreateFromDirectory.
    # Passing an explicit `level` avoids FileDO's up-to-10-second sample compression probe.
    if ((Test-FileDoCliOperation 'backup') -and (-not $IncludeRoot -or (Test-FileDoCliOption -Operation 'backup' -Option '--include-root'))) {
        $argsList = New-Object System.Collections.Generic.List[string]
        [void]$argsList.Add('backup')
        [void]$argsList.Add($srcFull)
        [void]$argsList.Add('to')
        [void]$argsList.Add($dstFull)
        [void]$argsList.Add('level')
        [void]$argsList.Add([string]$Level)
        [void]$argsList.Add('y')
        if ($IncludeRoot) { [void]$argsList.Add('--include-root') }
        $res = Invoke-FileDoJson -Operation 'backup' -Arguments $argsList.ToArray()
        if ($res.Ok -and (Test-Path -LiteralPath $dstFull -PathType Leaf)) {
            return
        }
        throw "filedo backup failed '$Source' -> '$Destination' (exit $($res.ExitCode)): $($res.Friction)"
    }

    Add-Type -AssemblyName System.IO.Compression.FileSystem
    $compression = if ($Level -eq 0) {
        [System.IO.Compression.CompressionLevel]::NoCompression
    } elseif ($Level -le 3) {
        [System.IO.Compression.CompressionLevel]::Fastest
    } else {
        [System.IO.Compression.CompressionLevel]::Optimal
    }
    [System.IO.Compression.ZipFile]::CreateFromDirectory($srcFull, $dstFull, $compression, [bool]$IncludeRoot)
}

function Get-FileDoZipEntry {
    [CmdletBinding()]
    param([Parameter(Mandatory)][string]$Path)
    $full = ConvertTo-FileDoFullPath $Path
    if (Test-FileDoCliOperation 'archive list') {
        $res = Invoke-FileDoJson -Operation 'archive list' -Arguments @('archive', 'list', $full) -AllowExitCodes @(0, 11)
        if (-not $res.Ok -or $res.ExitCode -ne 0) {
            $why = if ($res.Json -and $res.Json.PSObject.Properties['message']) { [string]$res.Json.message } else { [string]$res.Friction }
            throw "filedo archive list failed for '$Path' (exit $($res.ExitCode)): $why"
        }
        foreach ($e in @($res.Json.data.entries)) {
            if ($e) {
                [pscustomobject]@{
                    Name   = [string]$e.path
                    Length = [long]$e.uncompressedSize
                }
            }
        }
        return
    }
    Add-Type -AssemblyName System.IO.Compression.FileSystem
    $zip = [IO.Compression.ZipFile]::OpenRead($full)
    try {
        foreach ($e in $zip.Entries) {
            [pscustomobject]@{
                Name   = [string]$e.FullName
                Length = [long]$e.Length
            }
        }
    } finally {
        $zip.Dispose()
    }
}

function Get-FileDoZipEntryText {
    [CmdletBinding()]
    param(
        [Parameter(Mandatory)][string]$Path,
        [Parameter(Mandatory)][string]$Entry,
        [switch]$IgnoreCase,
        [object[]]$Listed
    )
    $full = ConvertTo-FileDoFullPath $Path
    $matching = { param($name) if ($IgnoreCase) { $name -ieq $Entry } else { $name -ceq $Entry } }
    if ((Test-FileDoCliOperation 'archive list') -and (Test-FileDoCliOperation 'archive extract')) {
        # Listed first: `archive extract` answers a missing entry with exit 10 (FILEDO-0391).
        if (-not $PSBoundParameters.ContainsKey('Listed')) { $Listed = @(Get-FileDoZipEntry -Path $full) }
        $stored = @($Listed | Where-Object { & $matching $_.Name } | ForEach-Object { $_.Name }) | Select-Object -First 1
        if (-not $stored) { return $null }
        $tmp = Join-Path ([IO.Path]::GetTempPath()) ('fms-zip-entry-' + [guid]::NewGuid().ToString('N'))
        try {
            $res = Invoke-FileDoJson -Operation 'archive extract' -Arguments @('archive', 'extract', $full, '--entry', $stored, '--out', $tmp)
            if (-not $res.Ok) {
                throw "filedo archive extract failed for '$Entry' in '$Path' (exit $($res.ExitCode)): $($res.Friction)"
            }
            return [IO.File]::ReadAllText($tmp)
        } finally {
            if ([IO.File]::Exists($tmp)) { [IO.File]::Delete($tmp) }
        }
    }
    Add-Type -AssemblyName System.IO.Compression.FileSystem
    $zip = [IO.Compression.ZipFile]::OpenRead($full)
    try {
        $found = @($zip.Entries | Where-Object { & $matching $_.FullName }) | Select-Object -First 1
        if (-not $found) { return $null }
        $stream = $found.Open()
        try {
            $reader = [IO.StreamReader]::new($stream, [Text.Encoding]::UTF8, $true)
            try { return $reader.ReadToEnd() } finally { $reader.Dispose() }
        } finally {
            $stream.Dispose()
        }
    } finally {
        $zip.Dispose()
    }
}

function Expand-FileDoZip {
    [CmdletBinding()]
    param(
        [Parameter(Mandatory)][string]$Path,
        [Parameter(Mandatory)][string]$Destination,
        [switch]$Force
    )
    $srcFull = ConvertTo-FileDoFullPath $Path
    $dstFull = ConvertTo-FileDoFullPath $Destination
    if (Test-Path -LiteralPath $dstFull) {
        if (-not $Force) {
            throw "Destination already exists: $Destination"
        }
        Remove-FileDoItem -Path $dstFull -Permanent
    }
    $dstParent = Split-Path -Parent $dstFull
    if ($dstParent -and -not (Test-Path -LiteralPath $dstParent -PathType Container)) {
        [void][IO.Directory]::CreateDirectory($dstParent)
    }

    if (Test-FileDoCliOperation 'restore') {
        $res = Invoke-FileDoJson -Operation 'restore' -Arguments @('restore', $srcFull, 'to', $dstFull, 'y') -AllowExitCodes @(0)
        if ($res.Ok -and (Test-Path -LiteralPath $dstFull -PathType Container)) {
            return
        }
        throw "filedo restore failed '$Path' -> '$Destination' (exit $($res.ExitCode)): $($res.Friction)"
    }

    Add-Type -AssemblyName System.IO.Compression.FileSystem
    [System.IO.Compression.ZipFile]::ExtractToDirectory($srcFull, $dstFull)
}

function Compare-FileDoDirectory {
    [CmdletBinding()]
    param(
        [Parameter(Mandatory)][string]$Source,
        [Parameter(Mandatory)][string]$Target
    )
    $srcFull = ConvertTo-FileDoFullPath $Source
    $dstFull = ConvertTo-FileDoFullPath $Target
    if (Test-FileDoCliOperation 'compare') {
        $res = Invoke-FileDoJson -Operation 'compare' -Arguments @('compare', $srcFull, $dstFull, '--strict', '--by-hash') -AllowExitCodes @(0, 1)
        if (-not $res.Ok) {
            throw "filedo compare failed '$Source' vs '$Target' (exit $($res.ExitCode)): $($res.Friction)"
        }
        $nums = if ($res.Json.PSObject.Properties['numbers']) { $res.Json.numbers } else { $null }
        return [pscustomobject]@{
            Equal          = ($res.ExitCode -eq 0)
            ExitCode       = $res.ExitCode
            DifferentFiles = if ($nums -and $nums.PSObject.Properties['differentFiles']) { [int]$nums.differentFiles } else { 0 }
            OnlyInSource   = if ($nums -and $nums.PSObject.Properties['onlyInSource']) { [int]$nums.onlyInSource } else { 0 }
            OnlyInTarget   = if ($nums -and $nums.PSObject.Properties['onlyInTarget']) { [int]$nums.onlyInTarget } else { 0 }
            SameFiles      = if ($nums -and $nums.PSObject.Properties['sameFiles']) { [int]$nums.sameFiles } else { 0 }
        }
    }

    $srcRel = @{}
    if (Test-Path -LiteralPath $srcFull -PathType Container) {
        $srcBase = $srcFull.TrimEnd('\', '/') + '\'
        foreach ($f in (Get-ChildItem -LiteralPath $srcFull -Recurse -File)) {
            $rel = if ($f.FullName.StartsWith($srcBase, [System.StringComparison]::OrdinalIgnoreCase)) {
                $f.FullName.Substring($srcBase.Length) -replace '\\', '/'
            } else { $f.Name }
            $srcRel[$rel] = (Get-FileHash -LiteralPath $f.FullName -Algorithm SHA256).Hash.ToLowerInvariant()
        }
    }
    $dstRel = @{}
    if (Test-Path -LiteralPath $dstFull -PathType Container) {
        $dstBase = $dstFull.TrimEnd('\', '/') + '\'
        foreach ($f in (Get-ChildItem -LiteralPath $dstFull -Recurse -File)) {
            $rel = if ($f.FullName.StartsWith($dstBase, [System.StringComparison]::OrdinalIgnoreCase)) {
                $f.FullName.Substring($dstBase.Length) -replace '\\', '/'
            } else { $f.Name }
            $dstRel[$rel] = (Get-FileHash -LiteralPath $f.FullName -Algorithm SHA256).Hash.ToLowerInvariant()
        }
    }
    $same = 0; $diff = 0; $onlySrc = 0; $onlyDst = 0
    foreach ($k in $srcRel.Keys) {
        if (-not $dstRel.ContainsKey($k)) { $onlySrc++ }
        elseif ($srcRel[$k] -ceq $dstRel[$k]) { $same++ }
        else { $diff++ }
    }
    foreach ($k in $dstRel.Keys) {
        if (-not $srcRel.ContainsKey($k)) { $onlyDst++ }
    }
    $eq = ($diff -eq 0 -and $onlySrc -eq 0 -and $onlyDst -eq 0)
    return [pscustomobject]@{
        Equal          = $eq
        ExitCode       = if ($eq) { 0 } else { 1 }
        DifferentFiles = $diff
        OnlyInSource   = $onlySrc
        OnlyInTarget   = $onlyDst
        SameFiles      = $same
    }
}

function Get-FileDoZipSha256Map {
    [CmdletBinding()]
    param(
        [Parameter(Mandatory)][string]$Path,
        [switch]$Upper
    )
    $full = ConvertTo-FileDoFullPath $Path
    $map = @{}
    if ((Test-FileDoCliOperation 'restore') -and (Test-FileDoCliOperation 'hash') -and (Test-FileDoCliOperation 'delete')) {
        $extractDir = Join-Path ([IO.Path]::GetTempPath()) ('fms-zip-hash-' + [guid]::NewGuid().ToString('N'))
        try {
            Expand-FileDoZip -Path $full -Destination $extractDir
            $res = Invoke-FileDoJson -Operation 'hash' -Arguments @('hash', $extractDir)
            if (-not $res.Ok -or -not $res.Json.data) {
                throw "filedo hash failed for extracted archive '$Path' (exit $($res.ExitCode)): $($res.Friction)"
            }
            foreach ($entry in @($res.Json.data.files)) {
                if (-not $entry -or -not $entry.path -or -not $entry.hash) { continue }
                $rel = ([string]$entry.path) -replace '\\', '/'
                $hex = [string]$entry.hash
                $map[$rel] = if ($Upper) { $hex.ToUpperInvariant() } else { $hex.ToLowerInvariant() }
            }
            return $map
        } finally {
            if (Test-Path -LiteralPath $extractDir) {
                Remove-FileDoItem -Path $extractDir -Permanent -IgnoreErrors
            }
        }
    }

    Add-Type -AssemblyName System.IO.Compression.FileSystem
    $zip = [IO.Compression.ZipFile]::OpenRead($full)
    try {
        foreach ($entry in $zip.Entries) {
            if ($entry.FullName.EndsWith('/') -or $entry.FullName.EndsWith('\')) { continue }
            $stream = $entry.Open()
            try {
                $sha = [System.Security.Cryptography.SHA256]::Create()
                try {
                    $hex = ([System.BitConverter]::ToString($sha.ComputeHash($stream)) -replace '-', '')
                } finally {
                    $sha.Dispose()
                }
            } finally {
                $stream.Dispose()
            }
            $rel = $entry.FullName -replace '\\', '/'
            $map[$rel] = if ($Upper) { $hex.ToUpperInvariant() } else { $hex.ToLowerInvariant() }
        }
        return $map
    } finally {
        $zip.Dispose()
    }
}

function Wait-FileDoPid {
    [CmdletBinding()]
    param(
        [Parameter(Mandatory)][int]$ProcessId,
        [string]$Timeout = '10s'
    )
    # Exit 11 is 'target-missing': the process was gone before the wait began, so the wait is satisfied.
    $argsList = New-Object System.Collections.Generic.List[string]
    [void]$argsList.Add('wait')
    [void]$argsList.Add('--pid')
    [void]$argsList.Add([string]$ProcessId)
    [void]$argsList.Add('--timeout')
    [void]$argsList.Add($Timeout)
    if (Test-FileDoCliOption -Operation 'wait' -Option '--allow-missing') {
        [void]$argsList.Add('--allow-missing')
    }
    $res = Invoke-FileDoJson -Operation 'wait' -Arguments $argsList.ToArray() -AllowExitCodes @(0, 2, 11)
    if ($res.Available) {
        return ($res.ExitCode -eq 0 -or $res.ExitCode -eq 11)
    }
    try {
        $p = Get-Process -Id $ProcessId -ErrorAction SilentlyContinue
        if (-not $p) { return $true }
        $ms = 10000
        if ($Timeout -match '^(\d+)s$') { $ms = [int]$Matches[1] * 1000 }
        elseif ($Timeout -match '^(\d+)ms$') { $ms = [int]$Matches[1] }
        return $p.WaitForExit($ms)
    } catch {
        return $true
    }
}

function Wait-FileDoPath {
    [CmdletBinding()]
    param(
        [Parameter(Mandatory)][string]$Path,
        [Parameter(Mandatory)][ValidateSet('exists', 'absent', 'stable', 'unlocked')][string]$Condition,
        [string]$Timeout = '10s'
    )
    $full = ConvertTo-FileDoFullPath $Path
    $res = Invoke-FileDoJson -Operation 'wait' -Arguments @('wait', $full, "--$Condition", '--timeout', $Timeout) -AllowExitCodes @(0, 2)
    if ($res.Available) {
        return ($res.ExitCode -eq 0)
    }
    $ms = 10000
    if ($Timeout -match '^(\d+)s$') { $ms = [int]$Matches[1] * 1000 }
    elseif ($Timeout -match '^(\d+)ms$') { $ms = [int]$Matches[1] }
    $deadline = [datetime]::UtcNow.AddMilliseconds($ms)
    while ([datetime]::UtcNow -lt $deadline) {
        $exists = Test-Path -LiteralPath $full
        if ($Condition -eq 'exists' -and $exists) { return $true }
        if ($Condition -eq 'absent' -and -not $exists) { return $true }
        Start-Sleep -Milliseconds 100
    }
    return $false
}

function Get-FileDoTextInfo {
    [CmdletBinding()]
    param(
        [Parameter(Mandatory)][string]$Path,
        [switch]$OnlyMixed,
        [switch]$OnlyIssues
    )
    $full = ConvertTo-FileDoFullPath $Path
    $argsList = New-Object System.Collections.Generic.List[string]
    [void]$argsList.Add('text-info')
    [void]$argsList.Add($full)
    if ($OnlyMixed) { [void]$argsList.Add('--only-mixed') }
    if ($OnlyIssues) { [void]$argsList.Add('--only-issues') }
    $res = Invoke-FileDoJson -Operation 'text-info' -Arguments $argsList.ToArray() -AllowExitCodes @(0)
    if ($res.Available) {
        if (-not $res.Ok) {
            throw "filedo text-info failed for '$Path' (exit $($res.ExitCode)): $($res.Friction)"
        }
        return $res.Json.data
    }

    $items = New-Object System.Collections.Generic.List[object]
    $targets = if (Test-Path -LiteralPath $full -PathType Container) {
        @(Get-ChildItem -LiteralPath $full -Recurse -File)
    } elseif (Test-Path -LiteralPath $full -PathType Leaf) {
        @(Get-Item -LiteralPath $full)
    } else {
        @()
    }
    foreach ($f in $targets) {
        $raw = [IO.File]::ReadAllText($f.FullName)
        $hasCrLf = $raw.Contains("`r`n")
        $hasBareLf = ($raw -replace "`r`n", '').Contains("`n")
        $mixed = ($hasCrLf -and $hasBareLf)
        $eol = if ($mixed) { 'mixed' } elseif ($hasCrLf) { 'crlf' } elseif ($hasBareLf) { 'lf' } else { 'none' }
        if ($OnlyMixed -and -not $mixed) { continue }
        [void]$items.Add([pscustomobject]@{
            path     = $f.FullName
            lineEnd  = $eol
            mixedEol = $mixed
        })
    }
    return [pscustomobject]@{ files = $items.ToArray() }
}

function Invoke-FileDoReplaceText {
    [CmdletBinding()]
    param(
        [Parameter(Mandatory)][string[]]$Path,
        [Parameter(Mandatory)][string]$OldFile,
        [Parameter(Mandatory)][string]$NewFile,
        [string]$Expect = '',
        [switch]$DryRun
    )
    $oldFull = ConvertTo-FileDoFullPath $OldFile
    $newFull = ConvertTo-FileDoFullPath $NewFile

    if (Test-FileDoCliOperation 'replace-text') {
        $argsList = New-Object System.Collections.Generic.List[string]
        [void]$argsList.Add('replace-text')
        foreach ($p in $Path) {
            [void]$argsList.Add((ConvertTo-FileDoFullPath $p))
        }
        [void]$argsList.Add('--old-file')
        [void]$argsList.Add($oldFull)
        [void]$argsList.Add('--new-file')
        [void]$argsList.Add($newFull)
        if (-not [string]::IsNullOrWhiteSpace($Expect)) {
            [void]$argsList.Add('--expect')
            [void]$argsList.Add($Expect)
        }
        if ($DryRun) { [void]$argsList.Add('--dry-run') }
        $res = Invoke-FileDoJson -Operation 'replace-text' -Arguments $argsList.ToArray() -AllowExitCodes @(0)
        if (-not $res.Ok) {
            throw "filedo replace-text failed (exit $($res.ExitCode)): $($res.Friction)"
        }
        return $res.Json.data
    }

    $oldText = [IO.File]::ReadAllText($oldFull)
    $newText = [IO.File]::ReadAllText($newFull)
    $total = 0
    foreach ($p in $Path) {
        $full = ConvertTo-FileDoFullPath $p
        $raw = [IO.File]::ReadAllText($full)
        $idx = 0
        $count = 0
        while (($idx = $raw.IndexOf($oldText, $idx, [System.StringComparison]::Ordinal)) -ge 0) {
            $count++
            $idx += $oldText.Length
        }
        if ($Expect -and $Expect -ne 'all') {
            $want = [int]$Expect
            if ($count -ne $want) {
                throw "replace-text expected $want match(es) in '$p', found $count"
            }
        } elseif ($count -eq 0) {
            throw "replace-text found 0 matches in '$p'"
        }
        $total += $count
        if (-not $DryRun) {
            $updated = $raw.Replace($oldText, $newText)
            [IO.File]::WriteAllText($full, $updated, [Text.UTF8Encoding]::new($false))
        }
    }
    return [pscustomobject]@{ replacements = $total; dryRun = [bool]$DryRun }
}
