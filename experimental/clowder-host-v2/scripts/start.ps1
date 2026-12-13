param(
  [ValidatePattern('^[a-zA-Z0-9_-]+$')][string]$Instance='dev',
  [ValidateRange(1024,65534)][int]$Port=$env:SPIKE_WEB_PORT,
  [string]$Dist='dist',
  [Parameter(Mandatory)][string]$AcpModel
)
$ErrorActionPreference='Stop'
$repo=Split-Path $PSScriptRoot
. "$repo\env.ps1"
Set-Location -LiteralPath $repo
$bundle=(Resolve-Path $Dist).Path
if(!$bundle.StartsWith("$repo\")){throw 'Bundle must be isolated'}
if ($Port -lt 1024 -or $Port -gt 65534) {throw 'Set SPIKE_WEB_PORT or supply -Port'}
$env:SPIKE_DATA="$repo\local-data\$Instance"
$env:SPIKE_WEB_PORT=[string]$Port
$profileRoot="$env:TEMP\clients-$Instance"
$env:SPIKE_CLIENT_ROOT=$profileRoot
$env:CODEX_HOME=$env:CODEX_SQLITE_HOME="$profileRoot\.codex"
$env:KIMI_CODE_HOME="$profileRoot\.kimi-code"
$env:KIMI_HOME=$env:KIMI_CODE_HOME
$env:DSH_HOME="$profileRoot\.dsh"
$env:SPIKE_MODEL=$AcpModel
$codex=if($env:SPIKE_CODEX){(Resolve-Path -LiteralPath $env:SPIKE_CODEX).Path}else{(Get-Command codex.exe).Source}
$kimi=(Get-Command kimi.exe).Source
if(!$codex -or !$kimi){throw 'Native CLI binary unavailable'}
$env:SPIKE_EXEC_JSON=@{codex=@($codex);kimi=@($kimi,'acp')} | ConvertTo-Json -Compress
node scripts/prepare-clients.mjs
if($LASTEXITCODE){throw 'Client environment failed'}
$env:HOME=$env:USERPROFILE=$profileRoot
$env:APPDATA="$profileRoot\Roaming"
$env:LOCALAPPDATA="$profileRoot\Local"
$env:XDG_CONFIG_HOME="$profileRoot\.config"
$env:XDG_DATA_HOME="$profileRoot\.local"
$env:KIMI_CODE_NO_TELEMETRY='1'
$env:CODEX_CLI_NO_UPDATE='1'
$env:PATH="$(Split-Path $codex);$(Split-Path $kimi);$bundle;$env:PATH"
foreach($key in (Get-ChildItem Env: | Where-Object { $_.Name -match '^CODEX_' -and $_.Name -notin 'CODEX_HOME','CODEX_SQLITE_HOME','CODEX_CLI_NO_UPDATE' })) {
  [Environment]::SetEnvironmentVariable($key.Name,$null,'Process')
}
& "$bundle\node.exe" "$bundle\src\host\index.mjs"
exit $LASTEXITCODE
