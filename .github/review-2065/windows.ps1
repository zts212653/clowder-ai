. (Join-Path $PSScriptRoot 'runtime.ps1')
. (Join-Path $PSScriptRoot 'legacy-warmup.ps1')
$phase = 'preflight'
try {
  Assert-Free
  $volumes = @(Get-Volume -DriveLetter C,D | Select-Object DriveLetter,FileSystem,UniqueId)
  Save-Receipt 'volumes' $volumes
  if ($root -notmatch '^D:\\' -or $volumes.Count -ne 2 -or @($volumes.UniqueId | Select-Object -Unique).Count -ne 2) { throw 'Distinct C and D volumes are required' }
  $sid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
  Save-Receipt 'scope' @{ fixtureAccount=$sid; source='official v0.14.1 Setup'; candidate=$env:CANDIDATE_HEAD; ordinaryABandAdminCUac=$false; sourceRoot=$croot; inputRoot=$root; productPortMode='ordinary DesktopDataRoot'; syntheticDataOnly=$true }
  Copy-Item -LiteralPath (Join-Path $PSScriptRoot 'fixture-picture.png') -Destination (Join-Path $workspace 'original-picture.png')
  [IO.File]::WriteAllText((Join-Path $workspace 'original-upload.txt'), ('Original old-package document ' + [Guid]::NewGuid().ToString('N')))
  @{ workspace=$workspace; writerVersion='0.14.1' } | ConvertTo-Json | Set-Content -LiteralPath (Join-Path $root 'scenario.json') -Encoding utf8

  $phase = 'extract-candidate'
  $setup = Expand-Candidate

  $phase = 'legacy-install'
  Invoke-Installer (Join-Path $root 'ClowderAI-Setup-0.14.1.exe') 'legacy'
  $exe = Join-Path $install 'desktop-dist\Clowder AI.exe'
  $oldVersion = (Get-Item -LiteralPath $exe).VersionInfo.ProductVersion
  if ($oldVersion -notin @('0.14.1','0.14.1.0')) { throw "Unexpected legacy ProductVersion: $oldVersion" }
  Save-Receipt 'legacy-exe-version' @{ version=$oldVersion; sha256=(Get-FileHash -LiteralPath $exe -Algorithm SHA256).Hash }
  foreach ($marker in @('desktop-data-root.json','desktop-instance.json','desktop-dist\desktop-instance.json')) {
    if (Test-Path -LiteralPath (Join-Path $install $marker)) { throw 'Legacy baseline unexpectedly has a root marker' }
  }
  $launch = @('--remote-debugging-port=35451','--remote-debugging-address=127.0.0.1')
  $phase = 'legacy-write'
  $null = Start-Owned $exe $launch 'legacy-app'
  try { Wait-Ready 'legacy' } catch {
    Save-Receipt 'legacy-first-launch-failure' @{ message=$_.Exception.Message; candidateReached=$false; rawDefaultColdStartPassed=$false }
    Quit-Owned 'legacy-before-warmup'
    $phase = 'legacy-evidence-warmup'
    Initialize-LegacyEvidence
    $phase = 'legacy-write-after-warmup'
    $null = Start-Owned $exe $launch 'legacy-prepared-app'
    Wait-Ready 'legacy-prepared'
  }
  Invoke-Browser 'seed' 'legacy'
  Record-Redis 'legacy-after-write' $business
  Quit-Owned 'legacy'
  $mapping = Join-Path $business 'project\.cat-cafe\workspace\linked-roots.json'
  if (-not (Test-Path -LiteralPath $mapping -PathType Leaf)) { throw 'Old package did not write the documented mapping' }
  $before = Get-DataManifest $business
  Save-Receipt 'source-before-copy' $before

  $phase = 'copy-quiescent-library'
  $external = Join-Path $root 'attached-profile'
  [IO.Directory]::CreateDirectory($external) | Out-Null
  $acl = [Security.AccessControl.DirectorySecurity]::new()
  $acl.SetOwner([Security.Principal.SecurityIdentifier]::new($sid))
  $acl.SetAccessRuleProtection($true,$false)
  foreach ($allowed in @($sid,'S-1-5-18','S-1-5-32-544')) {
    $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new([Security.Principal.SecurityIdentifier]::new($allowed),'FullControl','ContainerInherit,ObjectInherit','None','Allow'))
  }
  Set-Acl -LiteralPath $external -AclObject $acl
  $destination = Join-Path $external 'Clowder AI'
  & robocopy.exe $business $destination /E /XJ /R:0 /W:0 /NFL /NDL /NP "/LOG:$(Join-Path $evidence 'copy.log')"
  $copyExit = $LASTEXITCODE
  if ($copyExit -gt 7) { throw "Quiescent fixture copy failed: $copyExit" }
  $targetMapping = Join-Path $external '.cat-cafe\workspace\linked-roots.json'
  [IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($targetMapping)) | Out-Null
  Copy-Item -LiteralPath $mapping -Destination $targetMapping
  if ((Get-FileHash -LiteralPath $mapping).Hash -ne (Get-FileHash -LiteralPath $targetMapping).Hash) { throw 'Old mapping bytes changed' }
  $copied = Get-DataManifest $destination
  if (($before | ConvertTo-Json -Depth 4 -Compress) -cne ($copied | ConvertTo-Json -Depth 4 -Compress)) { throw 'Source persistence files and copy differ' }
  Save-Receipt 'copy-contract' @{ robocopyExit=$copyExit; source=$business; destination=$destination; omittedBundledJunctions=$true; mappingSource=$mapping; mappingDestination=$targetMapping; mappingSha256=(Get-FileHash -LiteralPath $mapping).Hash; persistentDataHashesEqual=$true; owner=(Get-Acl -LiteralPath $external).GetOwner([Security.Principal.SecurityIdentifier]).Value }

  $phase = 'candidate-setup-attach'
  Invoke-Installer $setup 'candidate' @("/DesktopDataRoot=$external")
  $version = (Get-Item -LiteralPath $exe).VersionInfo.ProductVersion
  if ($version -notin @('1.14.0','1.14.0.0')) { throw "Unexpected candidate ProductVersion: $version" }
  $marker = Join-Path $install 'desktop-data-root.json'
  $saved = Get-Content -LiteralPath $marker -Raw | ConvertFrom-Json
  if ($saved.dataRoot -ne $external -or $saved.ownerSid -ne $sid) { throw 'Setup saved another root or owner' }
  Save-Receipt 'candidate-exe-version' @{ version=$version; sha256=(Get-FileHash -LiteralPath $exe).Hash; marker=$saved }
  foreach ($label in @('attached-first','attached-cold')) {
    $phase = $label
    Assert-Free
    $null = Start-Owned $exe $launch ($label + '-app')
    Wait-Ready $label
    Invoke-Browser 'read' $label
    Record-Redis $label $destination
    if (-not (Test-Path -LiteralPath (Join-Path $external 'electron') -PathType Container)) { throw 'Electron did not select the external root' }
    Quit-Owned $label
  }
  $after = Get-DataManifest $business
  Save-Receipt 'source-after-attach' $after
  & $node (Join-Path $PSScriptRoot 'preservation.mjs') $business
  if ($LASTEXITCODE -ne 0) { throw 'External operation modified protected source bytes' }

  $phase = 'rollback-original-unmarked-root'
  Move-Item -LiteralPath $marker -Destination (Join-Path $root 'saved-external-marker.json')
  Assert-Free
  $null = Start-Owned $exe $launch 'rollback-app'
  Wait-Ready 'rollback'
  Invoke-Browser 'read' 'rollback'
  Record-Redis 'rollback' $business
  Quit-Owned 'rollback'
  Save-Receipt 'result' @{ status='execution-passed-visual-review-required'; oldPackageVersion=$oldVersion; candidateVersion=$version; originalResourcesColdRead=$true; originalMessageInViewport=$true; visualReview='Review each original stage screenshot and browser receipt before the final verdict'; protectedSourceBytesUnchangedDuringExternalUse=$true; setupDiagnosticAppendRecordedSeparately=$true; dataLocationRollback=$true; binaryDowngrade=$false; actualTrayClick=$false; ordinaryABandAdminCUac=$false; cOriginalRetained=$true; dCopyRetained=$true }
} catch {
  Save-Receipt 'failure' @{ phase=$phase; message=$_.Exception.Message; scriptStack=$_.ScriptStackTrace }
  throw
} finally { Cleanup-Owned }
