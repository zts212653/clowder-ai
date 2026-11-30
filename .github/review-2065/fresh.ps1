. (Join-Path $PSScriptRoot 'runtime.ps1')
. (Join-Path $PSScriptRoot 'windows-capability.ps1')
$phase = 'fresh-preflight'
try {
  Assert-Free
  Record-WindowsInteractionCapability
  if ($root -notmatch '^D:\\') { throw 'Fresh install target must be on D' }
  $sid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
  $install = Join-Path $root 'program'
  $profileData = Join-Path $install ('user-state\' + $sid)
  $business = Join-Path $profileData 'Clowder AI'
  Save-Receipt 'scope' @{ journey='fresh'; candidate=$env:CANDIDATE_HEAD; target=$install; actualWindowsSid=$sid; ordinaryABandAdminCUac=$false; dataRootOverride=$false; warmup=$false; syntheticDataOnly=$true }
  [IO.File]::WriteAllBytes((Join-Path $workspace 'original-picture.png'),[Convert]::FromBase64String('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl6z9sAAAAASUVORK5CYII='))
  [IO.File]::WriteAllText((Join-Path $workspace 'original-upload.txt'), ('Fresh package document ' + [Guid]::NewGuid().ToString('N')))
  @{ workspace=$workspace; writerVersion='1.14.0' } | ConvertTo-Json | Set-Content -LiteralPath (Join-Path $root 'scenario.json') -Encoding utf8
  $setup = Expand-Candidate
  $phase = 'fresh-setup'
  Invoke-Installer $setup 'fresh'
  $marker = Get-Content -LiteralPath (Join-Path $install 'desktop-data-root.json') -Raw | ConvertFrom-Json
  if ($marker.mode -ne 'install') { throw 'Default Setup did not select install storage mode' }
  $exe = Join-Path $install 'desktop-dist\Clowder AI.exe'
  $version = (Get-Item -LiteralPath $exe).VersionInfo.ProductVersion
  if ($version -notin @('1.14.0','1.14.0.0')) { throw 'Wrong fresh ProductVersion' }
  Save-Receipt 'executable-version' @{ version=$version; sha256=(Get-FileHash -LiteralPath $exe).Hash; marker=$marker }
  $launch = @('--remote-debugging-port=35451','--remote-debugging-address=127.0.0.1')
  foreach ($label in @('fresh-write','fresh-cold')) {
    $phase = $label
    Assert-Free
    $null = Start-Owned $exe $launch ($label + '-app')
    Wait-Ready $label
    if ($label -eq 'fresh-write') { Invoke-Browser 'seed' $label } else { Invoke-Browser 'read' $label }
    Record-Redis $label $business
    if (-not (Test-Path -LiteralPath (Join-Path $profileData 'electron') -PathType Container)) { throw 'Electron did not use install account root' }
    if (Test-Path -LiteralPath (Join-Path $profileRoot 'AppData\Local\Clowder AI')) { throw 'Default application business data fell back to C' }
    Quit-Owned $label
  }
  Save-Receipt 'observed-profile-files' @(Get-ChildItem -LiteralPath $profileData -File -Recurse -Force | Select-Object FullName,Length)
  Save-Receipt 'result' @{ status='passed'; journey='fresh'; directExe=$true; actualAccountProfile=$profileData; persistentRedis=$true; originalMessageAndResourcesColdRead=$true; actualShortcutsClicked=$false; ordinaryABandAdminCUac=$false; defaultColdStartWithoutWarmup=$true }
} catch {
  Save-Receipt 'failure' @{ phase=$phase; message=$_.Exception.Message; scriptStack=$_.ScriptStackTrace }
  throw
} finally { Cleanup-Owned }
