param()
$ErrorActionPreference='Stop'
if(!$env:SPIKE_PLUGINS_REPO){throw 'Set SPIKE_PLUGINS_REPO to a local checkout of the plugin repository'}
$root=Split-Path $PSScriptRoot
Set-Location -LiteralPath $root
. ./env.ps1
$pin='32d2140a6219476e00686616008c5954146cc81a'
$origin=$env:SPIKE_PLUGINS_REPO
$src=Join-Path $root '.vendor-plugins-src\m31-32d2140a'
$dest=Join-Path $root 'packages-local'
$cache=Join-Path $env:TEMP 'm31-32d2140a.tar'
New-Item -Type Directory -Force -Path $src,$dest,"$root\reports\m31" | Out-Null
git --no-optional-locks -c core.autocrlf=false -C $origin archive --format=tar -o $cache $pin packages/feedback packages/paas-easter-egg
if ($LASTEXITCODE) {throw 'archive failed'}
tar.exe -xf $cache -C $src
if ($LASTEXITCODE) {throw 'extract failed'}
if(!(Test-Path -LiteralPath "$src\node_modules\.bin\tsc.cmd")) {
  Copy-Item -LiteralPath "$root\scripts\m31-toolchain.json" -Destination "$src\package.json"
  Copy-Item -LiteralPath "$root\scripts\m31-toolchain-lock.json" -Destination "$src\package-lock.json"
  Push-Location $src
  try {
    npm.cmd ci --ignore-scripts --no-fund --no-audit --prefer-offline
    if($LASTEXITCODE){throw 'toolchain failed'}
  } finally { Pop-Location }
}
$receipts=foreach($name in 'paas-easter-egg','feedback'){
  Push-Location -LiteralPath "$src\packages\$name"
  try {
    # Distinct local prerelease identities. No changes to declarations, UI or implementation.
    $meta=Get-Content package.json -Raw | ConvertFrom-Json
    $version="$($meta.version).m31.32d2140a.1"
    $raw=Get-Content plugin.yaml -Raw
    $id=[regex]::Match($raw,'(?m)^pluginId:\s*(\S+)').Groups[1].Value
    if(!$id){throw 'no plugin id'}
    foreach($file in 'plugin.yaml','package.json') {
      $path=Join-Path $PWD $file
      $bytes=[IO.File]::ReadAllText($path)
      [IO.File]::WriteAllText($path,$bytes.Replace($meta.version,$version),[Text.UTF8Encoding]::new($false))
    }
    npm.cmd run build | Out-Host
    if($LASTEXITCODE){throw "Build failed $name"}
    $packed=npm.cmd pack --ignore-scripts --json --pack-destination "$env:TEMP" | ConvertFrom-Json
    if($LASTEXITCODE){throw "Pack failed $name"}
    $file=$packed[0].filename
    $bytes=(Get-Item "$env:TEMP\$file").Length
    $digest=(Get-FileHash -LiteralPath "$env:TEMP\$file" -Algorithm SHA256).Hash.ToLowerInvariant()
    if(Test-Path -LiteralPath "$dest\$file") {
      if ((Get-FileHash "$dest\$file").Hash -ne $digest) {throw 'same version / changed archive'}
    } else {Copy-Item -LiteralPath "$env:TEMP\$file" -Destination $dest}
    $yaml="packages/$name/console/pdl.yaml"
    $blob=git -C $origin rev-parse "${pin}:$yaml"
    if($blob -ne (git hash-object --no-filters console/pdl.yaml)) {throw 'declaration differs from source'}
    $proof=[ordered]@{id=$id;version=$version;sha256=$digest;file=$file;source=$pin;bytes=$bytes;originalVersion=$meta.version;declaration=$yaml;blob=$blob;pdlSha256=(Get-FileHash console/pdl.yaml).Hash.ToLowerInvariant()}
    $proof | ConvertTo-Json | Set-Content -LiteralPath "$dest\m31-$name.json" -Encoding utf8NoBOM
    $proof
  } finally {Pop-Location}
}
$receipts | ConvertTo-Json -Depth 6 | Set-Content -Encoding utf8NoBOM "$root\reports\m31\plugins.json"
Get-Content -Raw "$root\reports\m31\plugins.json"
