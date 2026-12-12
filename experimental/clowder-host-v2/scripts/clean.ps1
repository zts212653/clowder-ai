param([Parameter(Mandatory)][ValidatePattern('^[a-zA-Z0-9-]+$')][string]$Label)
$ErrorActionPreference='Stop'
$repo=Split-Path $PSScriptRoot
. "$repo\env.ps1"
$checkout=Join-Path $env:TEMP "clean-$Label"
if(Test-Path $checkout){throw 'Choose a fresh label'}
$top=git -C $repo rev-parse --show-toplevel
$project=git -C $repo rev-parse --show-prefix
$ref=git -C $repo branch --show-current
if(!$top -or !$ref) {throw 'Run in a Git checkout with an active branch'}
git clone --no-local --quiet --no-tags --single-branch --branch $ref "$top" "$checkout"
if($LASTEXITCODE){throw 'clone failed'}
Push-Location -LiteralPath (Join-Path $checkout $project)
try {
  git rev-parse HEAD
  if(git status --porcelain){throw 'dirty checkout'}
  npm.cmd ci --ignore-scripts --no-fund --no-audit --prefer-offline
  if($LASTEXITCODE){throw 'npm ci failed'}
  npm.cmd run build
  if($LASTEXITCODE){throw 'build failed'}
  npm.cmd test
  if($LASTEXITCODE){throw 'tests failed'}
  if (git status --porcelain){throw 'build dirtied checkout'}
} finally { Pop-Location }
