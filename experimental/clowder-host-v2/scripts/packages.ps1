param([string[]]$Names = @('agent-codex','agent-codex-previous','agent-kimi','agent-dsh','paas-easter-egg'))
$ErrorActionPreference='Stop'
if(!$env:SPIKE_PLUGINS_REPO){throw 'Set SPIKE_PLUGINS_REPO to a local checkout of the plugin repository'}
$repo=Split-Path $PSScriptRoot
. "$repo\env.ps1"
$work="$repo\.vendor-plugins-src"
$target="$repo\packages-local"
$primary='0b1b982d348886111ca991cc90ebbe2cb0441077'
$previous='43b2954e3cc860c7220b039a0496ba63c0bd18c0'
$kimi='6553b84b1529efe1f7c13ba6ce57ee973bc5f6f5'
$env:PATH="$work\node_modules\.bin;$env:PATH"
foreach($name in $Names) {
  $source="$work\packages\$name"
  $sha=$primary
  if($name -eq 'agent-codex-previous') {
    $sha=$previous
    $source="$work\previous\packages\agent-codex"
    if(!(Test-Path $source)) {
      git -C $env:SPIKE_PLUGINS_REPO archive --format=tar -o "$env:TEMP\previous.tar" $previous packages/agent-codex
      if($LASTEXITCODE){throw 'Cannot read archive'}
      New-Item -ItemType Directory -Path "$work\previous" | Out-Null
      tar -xf "$env:TEMP\previous.tar" -C "$work\previous"
      if($LASTEXITCODE){throw 'Cannot extract archive'}
    }
  }
  if($name -eq 'agent-kimi') {
    $source="$work\kimi-fixed\packages\$name"
    $sha=$kimi
  }
  Push-Location -LiteralPath $source
  try {
    npm.cmd run build
    if($LASTEXITCODE){throw "Build failed for $name"}
    $packed=npm.cmd pack --ignore-scripts --pack-destination "$target" --json | ConvertFrom-Json
    if($LASTEXITCODE){throw "Pack failed for $name"}
    $file=[string]($packed[0].filename)
    $id=((Get-Content plugin.yaml -TotalCount 1) -replace '^pluginId:\s*','').Trim()
    $version=$packed[0].version
    $digest=(Get-FileHash -LiteralPath "$target\$file" -Algorithm SHA256).Hash.ToLowerInvariant()
    $receipt=[ordered]@{id=$id;version=$version;sha256=$digest;file=$file;source=$sha;bytes=(Get-Item "$target\$file").Length}
    $receipt | ConvertTo-Json | Set-Content -LiteralPath "$target\$name.json" -Encoding utf8NoBOM
    $receipt | ConvertTo-Json -Compress
  } finally {Pop-Location}
}
