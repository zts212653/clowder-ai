param(
  [ValidateSet('all','clients','panels','declaration','original')][string]$Group='all',
  [Parameter(Mandatory)][string]$Origin
)
$ErrorActionPreference='Stop'
$Origin=(Resolve-Path -LiteralPath $Origin).Path
$root=Split-Path $PSScriptRoot
Set-Location -LiteralPath $root
. ./env.ps1
$pin='78ebb41bb9e28bbc9c94a5ca49aa23523112e1e9'
$src=Join-Path $root '.vendor-plugins-src\m32'
$dest=Join-Path $root 'packages-local\m32'
$staging=Join-Path $env:TEMP 'package-m32'
$clients=@('agent-codex','agent-claude-code','agent-agy','agent-dsh','agent-kimi','agent-opencode')
$panels=@('feedback','paas-easter-egg','quick-phrases')
$names=@()
if($Group -eq 'original'){$names+='quick-phrases'}
if($Group -in 'all','clients'){$names+=$clients}
if($Group -in 'all','panels'){$names+=$panels}
if($Group -in 'all','declaration'){$names+='memory-plugin'}
New-Item -Type Directory -Path $src,$dest,$staging,"$root\reports\m32" -Force|Out-Null
$archive=Join-Path $staging "$Group.tar"
$folders=$names|ForEach-Object {"packages/$_"}
git --no-optional-locks -c core.autocrlf=false -C $Origin archive --format=tar -o $archive $pin -- $folders packages/acp-runtime-utils scripts package.json
if($LASTEXITCODE){throw 'git archive'}
tar.exe -xf $archive -C $src
if($LASTEXITCODE){throw 'source extraction'}
function Connect-Toolchain([string]$Directory,[string]$Label,[string]$Link){
  $toolDir=Join-Path "$root\.vendor-plugins-src" $Directory
  if(!(Test-Path "$toolDir\node_modules")){
    New-Item -Path $toolDir -ItemType Directory -Force | Out-Null
    Copy-Item -LiteralPath "scripts/$Label.json" -Destination "$toolDir\package.json"
    Copy-Item -LiteralPath "scripts/$Label-lock.json" -Destination "$toolDir\package-lock.json"
    Push-Location $toolDir
    try {
      npm.cmd ci --ignore-scripts --no-fund --no-audit --prefer-offline
      if($LASTEXITCODE){throw "toolchain $Label"}
    } finally {Pop-Location}
  }
  if(!(Test-Path -LiteralPath $Link)){
    New-Item -Type Junction -Path $Link -Target "$toolDir\node_modules" |Out-Null
  }
  if((Get-Item -LiteralPath $Link).Target -ne "$toolDir\node_modules"){throw 'Unrecognized build toolchain path'}
}
Connect-Toolchain 'toolchain' 'm32-base-toolchain' "$root\.vendor-plugins-src\node_modules"
if($Group -in 'all','clients'){
  Connect-Toolchain 'm32-native-build' 'm32-client-toolchain' "$src\packages\agent-claude-code\node_modules"
}
if($Group -in 'all','panels'){
  Connect-Toolchain 'm31-32d2140a' 'm31-toolchain' "$src\packages\feedback\node_modules"
  node scripts/m32-panels.mjs
  if($LASTEXITCODE){throw 'panel delta'}
}
$env:PATH="$root\.vendor-plugins-src\node_modules\.bin;$env:PATH"
foreach($name in $names){
  Push-Location "$src\packages\$name"
  try {
    $meta=Get-Content package.json -Raw |ConvertFrom-Json
    $raw=Get-Content plugin.yaml -Raw
    $id=[regex]::Match($raw,'(?m)^pluginId:\s*(\S+)').Groups[1].Value
    if(!$id){throw 'Missing plugin id'}
    $kind=if($name -in $clients){'client'}elseif($name -in $panels){'panel'}else{'declaration'}
    if($kind -eq 'declaration'){
      $file="$name-$($meta.version)-pdl.tgz"
      node --input-type=module -e "import {create} from 'tar';await create({file:process.argv[1],gzip:true,prefix:'package',portable:true,noMtime:true},['plugin.yaml','console/pdl.yaml','assets/icon.svg'])" "$staging\$file"
      if($LASTEXITCODE){throw 'declaration archive'}
    }else{
      npm.cmd run build
      if($LASTEXITCODE){throw "Build failed $name"}
      $packed=npm.cmd pack --ignore-scripts --json --pack-destination $staging | ConvertFrom-Json
      if($LASTEXITCODE){throw "Pack failed $name"}
      $file=$packed[0].filename
    }
    $digest=(Get-FileHash -LiteralPath "$staging\$file").Hash.ToLowerInvariant()
    $receipt=[ordered]@{id=$id;version=$meta.version;sha256=$digest;file=$file;source=$pin;bytes=(Get-Item "$staging\$file").Length;kind=$kind;declarationOnly=($kind -eq 'declaration')}
    if(Test-Path console/pdl.yaml){
      $path="packages/$name/console/pdl.yaml"
      $receipt.declaration=$path
      $receipt.sourceBlob=git --no-optional-locks -C $Origin rev-parse "$pin`:$path"
      $receipt.packagedBlob=git hash-object --no-filters console/pdl.yaml
      $receipt.pdlSha256=(Get-FileHash console/pdl.yaml).Hash.ToLowerInvariant()
    }
    if(Test-Path -LiteralPath "$dest\$file"){
      if((Get-FileHash "$dest\$file").Hash -ne $digest){throw "same version / changed archive: $name"}
    }else{Copy-Item -LiteralPath "$staging\$file" -Destination $dest}
    $label=$name
    if($Group -eq 'original'){
      $receipt.uploadOnly=$true
      $label+='-original'
    }
    $receipt|ConvertTo-Json|Set-Content -LiteralPath "$dest\$label.json" -Encoding utf8NoBOM
    Write-Output "$name $($meta.version) $digest"
  }finally{Pop-Location}
}
if($Group -eq 'all'){& $PSCommandPath -Group original -Origin $Origin}
$receipts=@(Get-ChildItem "$dest\*.json" -File|Sort-Object Name|ForEach-Object{Get-Content -LiteralPath $_.FullName -Raw | ConvertFrom-Json})
ConvertTo-Json -InputObject $receipts -Depth 7|Set-Content -Encoding utf8NoBOM "$root\reports\m32\packages.json"
