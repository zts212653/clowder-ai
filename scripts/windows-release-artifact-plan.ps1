[CmdletBinding()]
param([Parameter(Mandatory)][string]$PlanPath)

$ErrorActionPreference = 'Stop'

function Get-PlainFile([string]$Path) {
    $file = Get-Item -LiteralPath $Path -Force
    if ($file -isnot [IO.FileInfo]) { throw "Expected a regular file: $Path" }
    for ($item = $file; $null -ne $item; $item = $(if ($item -is [IO.FileInfo]) { $item.Directory } else { $item.Parent })) {
        if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) {
            throw "Reparse point in file path: $($item.FullName)"
        }
    }
    return $file
}

$planFile = Get-PlainFile ([IO.Path]::GetFullPath($PlanPath, (Get-Location).ProviderPath))
$plan = Get-Content -LiteralPath $planFile.FullName -Raw -Encoding utf8 | ConvertFrom-Json
if ($plan.schemaVersion -ne 1 -or $plan.candidates -isnot [array] -or !$plan.candidates.Count) {
    throw 'Expected a version 1 plan with a nonempty candidates array.'
}

function Read-BuildArtifact([string]$Role, $Entry) {
    $evidence = [ordered]@{ role = $Role; verified = $false }
    try {
        if ($Entry.manifest -isnot [string] -or [string]::IsNullOrWhiteSpace($Entry.manifest) -or
            $Entry.revision -isnot [string] -or $Entry.revision -notmatch '^[0-9a-f]{40}$' -or
            $Entry.version -isnot [string] -or $Entry.version -notmatch '^\d+\.\d+\.\d+(?:[-+][a-zA-Z0-9.-]+)*$') {
            throw 'Expected a manifest path, a full source revision and a version.'
        }

        $manifestPath = [IO.Path]::GetFullPath($Entry.manifest, $planFile.DirectoryName)
        $evidence.manifestPath = $manifestPath
        $manifestFile = Get-PlainFile $manifestPath
        if ($manifestFile.Name -ne 'build-manifest.json' -or $manifestFile.Directory.Name -ne 'dist') {
            throw 'Expected the standard dist/build-manifest.json location.'
        }
        $manifest = Get-Content -LiteralPath $manifestFile.FullName -Raw -Encoding utf8 | ConvertFrom-Json
        if ($manifest.schemaVersion -ne 1 -or $manifest.diagnosticOnly -isnot [bool] -or $manifest.diagnosticOnly -or
            $manifest.sourceSha -ne $Entry.revision -or $manifest.version -cne $Entry.version -or
            $manifest.buildIdentity.api.value -ne $Entry.revision -or
            $manifest.buildIdentity.web.value -ne $Entry.revision) {
            throw 'Build manifest version or source/API/Web revision differs from the plan.'
        }

        $name = "ClowderAI-Setup-$($Entry.version).exe"
        $installer = $manifest.installer
        if ($installer.path -cne "dist/$name" -or
            ($installer.sizeBytes -isnot [int] -and $installer.sizeBytes -isnot [long]) -or $installer.sizeBytes -le 0 -or
            $installer.sha256 -isnot [string] -or $installer.sha256 -notmatch '^[0-9a-f]{64}$') {
            throw 'Expected the standard installer path, a positive size and its SHA-256.'
        }
        $file = Get-PlainFile (Join-Path $manifestFile.DirectoryName $name)
        $expectedHash = $installer.sha256.ToLowerInvariant()
        if ($file.Length -ne $installer.sizeBytes -or (Get-FileHash -LiteralPath $file.FullName -Algorithm SHA256).Hash.ToLowerInvariant() -ne $expectedHash) {
            throw 'Installer size or SHA-256 differs from its build manifest.'
        }

        $evidence.verified = $true
        $evidence.installerPath = $file.FullName
        $evidence.revision = $Entry.revision.ToLowerInvariant()
        $evidence.version = $Entry.version
        $evidence.sizeBytes = $file.Length
        $evidence.sha256 = $expectedHash
    } catch {
        $evidence.reason = $_.Exception.Message
    }
    return [pscustomobject]$evidence
}

$current = Read-BuildArtifact 'current' $plan.current
$rollback = Read-BuildArtifact 'rollback' $plan.rollback
$protected = @($current, $rollback)
$blocker = if (!$current.verified -or !$rollback.verified) {
    'Missing or invalid protected installer evidence.'
} elseif ($current.revision -eq $rollback.revision -or $current.installerPath -eq $rollback.installerPath -or
    $current.sha256 -eq $rollback.sha256) {
    'Current and rollback must identify distinct verified installers.'
}

$candidates = foreach ($entry in $plan.candidates) {
    $candidate = Read-BuildArtifact 'candidate' $entry
    $reason = if ($blocker) {
        $blocker
    } elseif (!$candidate.verified) {
        $candidate.reason
    } elseif ($candidate.revision -in $protected.revision -or $candidate.installerPath -in $protected.installerPath -or
        $candidate.sha256 -in $protected.sha256) {
        'Candidate matches a protected installer.'
    }
    $candidate | Add-Member -NotePropertyName decision -NotePropertyValue $(if ($reason) { 'retain' } else { 'review' })
    $candidate | Add-Member -NotePropertyName decisionReason -NotePropertyValue $reason
    $candidate
}

[ordered]@{
    schemaVersion = 1
    protectionVerified = !$blocker
    protectionBlocker = $blocker
    protected = $protected
    candidates = @($candidates)
} | ConvertTo-Json -Depth 6
