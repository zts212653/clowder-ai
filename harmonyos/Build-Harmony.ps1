#Requires -Version 7.0
# Run in a fresh pwsh process so Vite uses the workstation Node, not DevEco's Node.
param([string]$Pnpm = 'pnpm', [string]$OutputRoot = $env:CLOWDER_SCRATCH_DIR)
$ErrorActionPreference = 'Stop'
if (!$OutputRoot) { throw 'Provide -OutputRoot or CLOWDER_SCRATCH_DIR.' }
$stage = Join-Path ([IO.Path]::GetFullPath($OutputRoot)) ('clowder-' + [guid]::NewGuid().ToString('N').Substring(0,8))
$project = Join-Path $stage 'harmonyos'
$dist = Join-Path $project 'entry/src/main/resources/rawfile/web'
New-Item -ItemType Directory -Path "$project/entry" -Force | Out-Null
foreach ($part in 'AppScope','hvigor','build-profile.json5','hvigorfile.ts','oh-package.json5') {
  Copy-Item -LiteralPath "$PSScriptRoot/$part" -Destination $project -Recurse
}
foreach ($part in 'src','build-profile.json5','hvigorfile.ts','oh-package.json5') {
  Copy-Item -LiteralPath "$PSScriptRoot/entry/$part" -Destination "$project/entry" -Recurse
}
if (Test-Path -LiteralPath $dist) { throw 'Remove generated web assets from the source project before building.' }
Push-Location "$PSScriptRoot/../web"
try {
  & $Pnpm install --frozen-lockfile
  if ($LASTEXITCODE) { throw 'Web dependencies failed' }
  & $Pnpm exec vite build --outDir $dist
  if ($LASTEXITCODE) { throw 'Vite build failed' }
  Copy-Item -LiteralPath "$PSScriptRoot/../LICENSE" -Destination "$dist/../LICENSE.txt"
  $env:CLOWDER_WEB_DIST = $dist
  node --test "$PSScriptRoot/routes.test.mjs" "$PSScriptRoot/bridge.test.mjs"
  if ($LASTEXITCODE) { throw 'Asset check failed' }
  Set-Location $project
  & "$PSScriptRoot/Enter-Harmony.ps1"
  ohpm install
  if ($LASTEXITCODE) { throw 'ohpm failed' }
  hvigorw assembleHap --mode module -p module=entry@default -p product=default -p buildMode=debug --no-daemon
  if ($LASTEXITCODE) { throw 'HAP build failed' }
  $hap = Get-Item 'entry/build/default/outputs/default/entry-default-unsigned.hap'
  Write-Output "Project: $project"
  Write-Output "Unsigned HAP: $($hap.FullName)"
} finally {
  Pop-Location
}
