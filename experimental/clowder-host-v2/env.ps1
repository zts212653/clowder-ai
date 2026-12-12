$spikeRoot=$PSScriptRoot
$spikeTemp=Join-Path $spikeRoot '.tmp'
New-Item -ItemType Directory -Force -Path $spikeTemp | Out-Null
$env:SPIKE_ROOT=$spikeRoot
$env:TEMP=$env:TMP=$env:TMPDIR=$spikeTemp
$env:npm_config_cache="$spikeTemp\npm"
$env:npm_package_config_node_gyp_devdir="$spikeTemp\native"
$env:COREPACK_HOME="$spikeTemp\corepack"
$env:PNPM_HOME="$spikeTemp\pnpm"
$env:XDG_CACHE_HOME="$spikeTemp\cache"
$env:PLAYWRIGHT_BROWSERS_PATH="$spikeTemp\playwright"
$env:PYTHONDONTWRITEBYTECODE='1'
$env:NODE_COMPILE_CACHE="$spikeTemp\node-cache"
$env:DO_NOT_TRACK='1'
$env:NO_UPDATE_NOTIFIER='1'
$env:GIT_OPTIONAL_LOCKS='0'
if ((Get-Item -LiteralPath $spikeRoot).PSDrive.Free -lt 30GB) { throw 'Low workspace disk space. Stop.' }
