param([Parameter(Mandatory)][string]$ScratchRoot)

$ErrorActionPreference = 'Stop'
$root = Join-Path (Resolve-Path -LiteralPath $ScratchRoot).Path "windows-release-plan-$([Guid]::NewGuid())"
$script = Join-Path $PSScriptRoot 'windows-release-artifact-plan.ps1'
$planPath = Join-Path $root 'plan.json'

function Write-FixtureJson([string]$Path, $Value) {
    $Value | ConvertTo-Json -Depth 8 | Set-Content -LiteralPath $Path -Encoding utf8
}

function New-FixtureBuild([string]$Directory, [string]$Version, [string]$Revision) {
    $dist = (New-Item -ItemType Directory -Path (Join-Path $root "$Directory/dist")).FullName
    $name = "ClowderAI-Setup-$Version.exe"
    $setup = Join-Path $dist $name
    Set-Content -LiteralPath $setup -Value "synthetic Setup $Version $Revision" -NoNewline
    $manifest = @{
        schemaVersion = 1
        sourceSha = $Revision
        version = $Version
        diagnosticOnly = $false
        installer = @{
            path = "dist/$name"
            sizeBytes = (Get-Item -LiteralPath $setup).Length
            sha256 = (Get-FileHash -LiteralPath $setup -Algorithm SHA256).Hash.ToLowerInvariant()
        }
        buildIdentity = @{ api = @{ value = $Revision }; web = @{ value = $Revision } }
    }
    Write-FixtureJson (Join-Path $dist 'build-manifest.json') $manifest
    return @{
        input = @{ manifest = "$Directory/dist/build-manifest.json"; version = $Version; revision = $Revision }
        manifest = $manifest
        setup = $setup
    }
}

function Assert-Equal($Actual, $Expected, [string]$Label) {
    if ($Actual -cne $Expected) { throw "Expected $Label to be $Expected, got $Actual." }
}

function Invoke-FixturePlan($ExpectedProtection, [string]$Message, [string]$ExpectedCandidate) {
    Write-FixtureJson $planPath $plan
    $before = @(Get-ChildItem -LiteralPath $root -File -Recurse | Get-FileHash)
    $result = & $script -PlanPath $planPath | ConvertFrom-Json
    Assert-Equal $result.protectionVerified $ExpectedProtection $Message
    Assert-Equal $result.candidates[0].decision $ExpectedCandidate "$Message decision"
    $after = @(Get-ChildItem -LiteralPath $root -File -Recurse | Get-FileHash)
    if (Compare-Object $before $after -Property Path,Hash) { throw "$Message modified fixture files." }
    return $result
}

$current = New-FixtureBuild 'current' '1.14.2' ('a' * 40)
$rollback = New-FixtureBuild 'rollback' '1.14.1' ('b' * 40)
$older = New-FixtureBuild 'older' '1.14.0' ('c' * 40)
$plan = @{ schemaVersion = 1; current = $current.input; rollback = $rollback.input; candidates = @($older.input) }

$complete = Invoke-FixturePlan $true 'complete file evidence' 'review'
foreach ($fixture in @($current, $rollback)) {
    $evidence = $complete.protected | Where-Object { $_.revision -ceq $fixture.input.revision }
    Assert-Equal $evidence.installerPath $fixture.setup 'protected path'
    Assert-Equal $evidence.version $fixture.input.version 'protected version'
    Assert-Equal $evidence.sha256 $fixture.manifest.installer.sha256 'protected digest'
}
Assert-Equal $complete.candidates[0].installerPath $older.setup 'candidate path'

$plan.rollback = @{ matches = $true }
$blocked = Invoke-FixturePlan $false 'summary-only evidence' 'retain'
Assert-Equal $blocked.protected[1].verified $false 'unidentified protected file'
$plan.rollback = @{ manifest = 'absent/dist/build-manifest.json'; revision = 'b' * 40; version = '1.14.1' }
$null = Invoke-FixturePlan $false 'missing rollback build' 'retain'
$plan.rollback = @{ manifest = $rollback.input.manifest; revision = 'b' * 40; version = '1.14.9' }
$null = Invoke-FixturePlan $false 'wrong rollback version' 'retain'
$plan.rollback = @{ manifest = $rollback.input.manifest; revision = 'e' * 40; version = '1.14.1' }
$null = Invoke-FixturePlan $false 'wrong rollback source revision' 'retain'
$plan.rollback = $current.input
$null = Invoke-FixturePlan $false 'current reused as rollback' 'retain'
$plan.rollback = $rollback.input
$plan.candidates = @($current.input)
$null = Invoke-FixturePlan $true 'protected file listed as candidate' 'retain'
$plan.candidates = @($older.input)
$manifestPath = Join-Path $root $rollback.input.manifest
$rollback.manifest.buildIdentity.web.value = 'd' * 40
Write-FixtureJson $manifestPath $rollback.manifest
$null = Invoke-FixturePlan $false 'wrong rollback Web build stamp' 'retain'
$rollback.manifest.buildIdentity.web.value = $rollback.input.revision
$rollback.manifest.installer.path = $older.setup
Write-FixtureJson $manifestPath $rollback.manifest
$null = Invoke-FixturePlan $false 'substituted installer path' 'retain'
$rollback.manifest.installer.path = 'dist/ClowderAI-Setup-1.14.1.exe'
Write-FixtureJson $manifestPath $rollback.manifest
[IO.File]::WriteAllBytes($rollback.setup, [byte[]]::new($rollback.manifest.installer.sizeBytes))
$null = Invoke-FixturePlan $false 'rollback digest mismatch at the same size' 'retain'

Move-Item -LiteralPath $rollback.setup -Destination ($rollback.setup + '.fixture-saved')
$null = Invoke-FixturePlan $false 'manifest without rollback installer' 'retain'

Write-Output 'Windows release artifact plan: 11 isolated cases passed.'
