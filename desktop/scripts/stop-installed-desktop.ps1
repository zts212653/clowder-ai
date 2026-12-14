param(
  [Parameter(Mandatory)] [string]$AppDir,
  [string]$InstanceRoot,
  [switch]$InspectOnly,
  [switch]$SkipGraceful,
  [ValidateRange(0,15)] [int]$WaitSeconds = 8
)
$ErrorActionPreference = 'Stop'
if (-not (Test-Path -LiteralPath $AppDir)) { exit 0 }
. (Join-Path $PSScriptRoot 'resolve-install-path.ps1')
$installRoot = (Resolve-InstallPath $AppDir).TrimEnd('\')
if (-not $installRoot -or $installRoot -match '^[A-Za-z]:$') { exit 1 }
$installPrefix = $installRoot + '\'
$script:resolvedPathCache = @{}
function Resolve-CachedInstallPath([string]$path) {
  if ($script:resolvedPathCache.ContainsKey($path)) { return $script:resolvedPathCache[$path] }
  try {
    $resolved = (Resolve-InstallPath $path).TrimEnd('\')
  } catch {
    $resolved = $null
  }
  $script:resolvedPathCache[$path] = $resolved
  return $resolved
}
function Get-OwnedInstallProcesses {
  $owned = @()
  foreach ($process in @(Get-Process -ErrorAction SilentlyContinue)) {
    $processName = $null
    try { $processName = $process.ProcessName } catch { continue }
    # The uninstaller itself lives under {app}. It must never stop itself, or
    # the uninstall appears to hang and then force-kills its own progress host.
    if ($processName -match '^unins\d+$' -or $processName -eq '_unins') { continue }
    # Only the payload executables can own this installation. Filtering before
    # the Win32 path lookup keeps the no-process uninstall path in the sub-second
    # range instead of resolving hundreds of unrelated process paths.
    if ($processName -notin @('Clowder AI', 'Clowder AI Helper', 'node', 'redis-server', 'electron')) { continue }
    $processPath = $null
    try { $processPath = $process.Path } catch { continue }
    if (-not $processPath) { continue }
    $resolved = Resolve-CachedInstallPath $processPath
    if ($resolved -and $resolved.StartsWith($installPrefix, [System.StringComparison]::OrdinalIgnoreCase)) {
      $owned += $process
    }
  }
  return $owned
}
if ($InspectOnly) {
  $ids = @(Get-OwnedInstallProcesses | ForEach-Object { $_.Id })
  if ($ids.Count -eq 0) { '[]' }
  elseif ($ids.Count -eq 1) { ConvertTo-Json -InputObject $ids[0] -Compress }
  else { ConvertTo-Json -InputObject $ids -Compress }
  exit 0
}
$owned = @(Get-OwnedInstallProcesses)
# No process belongs to this installation: never cold-start the app just to ask
# it to quit. This is the normal uninstall path and must stay instant.
if ($owned.Count -eq 0) {
  Write-Output 'STOP|stage|no-owned-processes|elapsedMs=0'
  exit 0
}
function Test-ArchivedLifecycle {
  $archive = Join-Path $installRoot 'desktop-dist\resources\app.asar'
  if (-not (Test-Path -LiteralPath $archive -PathType Leaf)) { return $false }
  $reader = $null
  $stream = $null
  try {
    # Read only the bounded Chromium Pickle directory, never execute archive code.
    $stream = [IO.File]::OpenRead($archive)
    $reader = [IO.BinaryReader]::new($stream)
    $size = $reader.ReadBytes(8)
    if ($size.Length -ne 8 -or [BitConverter]::ToUInt32($size,0) -ne 4) { return $false }
    $length = [BitConverter]::ToUInt32($size,4)
    if ($length -lt 8 -or $length -gt 2097152 -or $length -gt $stream.Length - 8) { return $false }
    $buffer = $reader.ReadBytes([int]$length)
    if ($buffer.Length -ne $length) { return $false }
    $payload = [BitConverter]::ToUInt32($buffer,0)
    $textLength = [BitConverter]::ToUInt32($buffer,4)
    if ($payload -lt 4 -or $payload -gt $length - 4 -or $textLength -gt $payload - 4) { return $false }
    $header = [Text.UTF8Encoding]::new($false,$true).GetString($buffer,8,[int]$textLength) | ConvertFrom-Json
    $entry = $header.files.'installation-lifecycle.js'
    if (-not $entry -or $entry.unpacked -or $entry.PSObject.Properties.Name -contains 'link') { return $false }
    if (($entry.size -isnot [int] -and $entry.size -isnot [long]) -or $entry.size -le 0) { return $false }
    $offset = [long]0
    if ([string]$entry.offset -notmatch '^\d+$' -or -not [long]::TryParse([string]$entry.offset,[ref]$offset)) { return $false }
    return ($offset -le $stream.Length - 8 - $length -and $entry.size -le $stream.Length - 8 - $length - $offset)
  } catch { return $false }
  finally {
    if ($reader) { $reader.Dispose() } elseif ($stream) { $stream.Dispose() }
  }
}
$exe = Join-Path $installRoot 'desktop-dist\Clowder AI.exe'
$marker = Join-Path $installRoot 'desktop-instance.json'
if (-not (Test-Path -LiteralPath $marker)) { $marker = Join-Path $installRoot 'desktop-dist\desktop-instance.json' }
$supported = Join-Path $installRoot 'desktop-dist\resources\app\installation-lifecycle.js'
if (-not (Test-Path -LiteralPath $supported)) {
  $supported = Join-Path $installRoot 'desktop-dist\resources\app.asar.unpacked\installation-lifecycle.js'
}
if ($SkipGraceful) {
  Write-Output ('STOP|stage|skip-graceful|owned={0}' -f $owned.Count)
} else {
  # An isolated upgrade without a persistent marker cannot use the default lock.
  $canRequestGraceful = (Test-Path -LiteralPath $exe) -and
    ((Test-Path -LiteralPath $supported) -or (Test-ArchivedLifecycle)) -and
    (-not $InstanceRoot -or (Test-Path -LiteralPath $marker))
  if ($canRequestGraceful) {
    Write-Output ('STOP|stage|requesting-graceful-quit|owned={0}' -f $owned.Count)
    Start-Process -FilePath $exe -ArgumentList '--quit-owned-installation' -WindowStyle Hidden
  } else {
    Write-Output ('STOP|stage|graceful-quit-unavailable|owned={0}' -f $owned.Count)
  }
  $deadline = (Get-Date).AddSeconds($WaitSeconds)
  while ((Get-Date) -lt $deadline) {
    if (@(Get-OwnedInstallProcesses).Count -eq 0) {
      Start-Sleep -Milliseconds 250
      exit 0
    }
    Start-Sleep -Milliseconds 200
  }
}
# Bounded cleanup is restricted to executables within this exact installation.
$remaining = @(Get-OwnedInstallProcesses)
if ($remaining.Count -gt 0) {
  Write-Output ('STOP|stage|force-stop|remaining={0}' -f $remaining.Count)
  $remaining | Stop-Process -Force -ErrorAction SilentlyContinue
  $forceDeadline = (Get-Date).AddSeconds(2)
  while ((Get-Date) -lt $forceDeadline) {
    if (@(Get-OwnedInstallProcesses).Count -eq 0) {
      Start-Sleep -Milliseconds 250
      exit 0
    }
    Start-Sleep -Milliseconds 100
  }
}
if (@(Get-OwnedInstallProcesses).Count -ne 0) { exit 1 }
Start-Sleep -Milliseconds 250
exit 0
