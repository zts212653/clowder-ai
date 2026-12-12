# Rebuild only the plugin. Keep the upstream archive and its version immutable.
$ErrorActionPreference='Stop'
if(!$env:SPIKE_PLUGINS_REPO){throw 'Set SPIKE_PLUGINS_REPO to a local checkout of the plugin repository'}
$repo=Split-Path $PSScriptRoot
. "$repo\env.ps1"
$sha='0b1b982d348886111ca991cc90ebbe2cb0441077'
$work="$repo\.vendor-plugins-src\cli-compat-v4"
$target="$repo\packages-local"
if(Test-Path $work){throw 'Choose a fresh export directory'}
New-Item -ItemType Directory -Path $work | Out-Null
git -C $env:SPIKE_PLUGINS_REPO archive --format=tar -o "$env:TEMP\cli-compat-v4.tar" $sha packages/agent-codex
if($LASTEXITCODE){throw 'Cannot export Codex plugin'}
tar -xf "$env:TEMP\cli-compat-v4.tar" -C $work
if($LASTEXITCODE){throw 'Cannot extract Codex plugin'}
Push-Location "$work\packages\agent-codex"
try {
  $encoding=[System.Text.UTF8Encoding]::new($false)
  node "$repo\scripts\patch-cli.mjs"
  if($LASTEXITCODE){throw "Plugin patch failed"}
  $version='0.2.0-alpha.16.spike.4'
  foreach($entry in 'package.json','npm-shrinkwrap.json','plugin.yaml'){
    $path=(Resolve-Path $entry).Path
    $content=[System.IO.File]::ReadAllText($path)
    [System.IO.File]::WriteAllText($path,$content.Replace('0.2.0-alpha.16',$version),$encoding)
  }
  node --check src/exec-helper.mjs
  if($LASTEXITCODE){throw "Helper syntax"}
  npm.cmd run build
  if($LASTEXITCODE){throw 'Build failed'}
  $packed=npm.cmd pack --ignore-scripts --pack-destination $target --json | ConvertFrom-Json
  if($LASTEXITCODE){throw 'Pack failed'}
  $file=[string]$packed[0].filename
  $digest=(Get-FileHash -LiteralPath "$target\$file" -Algorithm SHA256).Hash.ToLowerInvariant()
  $receipt=[ordered]@{id='official.agent-codex';version=$version;sha256=$digest;file=$file;source=$sha;bytes=(Get-Item "$target\$file").Length;localChange='MCP key, client tool allowlist and MCP catalog with current instructions on resume'}
  $receipt | ConvertTo-Json | Set-Content -LiteralPath "$target\agent-codex-compat.json" -Encoding utf8NoBOM
  $receipt | ConvertTo-Json -Compress
} finally {Pop-Location}
