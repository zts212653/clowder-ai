param(
  [Parameter(Mandatory)] [string]$AppDir,
  [string]$InstanceRoot,
  [switch]$InspectOnly,
  [ValidateRange(0,15)] [int]$WaitSeconds = 15
)
$ErrorActionPreference = 'Stop'
if (-not (Test-Path -LiteralPath $AppDir)) { exit 0 }
. (Join-Path $PSScriptRoot 'resolve-install-path.ps1')
$installRoot = (Resolve-InstallPath $AppDir).TrimEnd('\')
$installPrefix = $installRoot + '\'
function Get-OwnedInstallProcesses {
  @(Get-Process -ErrorAction SilentlyContinue | Where-Object {
    $processPath = $_.Path
    if ($processPath) {
      $processPath = Resolve-InstallPath $processPath
      $processPath.StartsWith($installPrefix, [System.StringComparison]::OrdinalIgnoreCase)
    }
  })
}
if ($InspectOnly) {
  @(Get-OwnedInstallProcesses | ForEach-Object { $_.Id }) | ConvertTo-Json -Compress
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
# An isolated upgrade without a persistent marker cannot use the default lock.
if ((Test-Path -LiteralPath $exe) -and ((Test-Path -LiteralPath $supported) -or (Test-ArchivedLifecycle)) -and (-not $InstanceRoot -or (Test-Path -LiteralPath $marker))) {
  Start-Process -FilePath $exe -ArgumentList '--quit-owned-installation' -WindowStyle Hidden
}
$deadline = (Get-Date).AddSeconds($WaitSeconds)
while ((Get-Date) -lt $deadline) {
  if (@(Get-OwnedInstallProcesses).Count -eq 0) { exit 0 }
  Start-Sleep -Milliseconds 250
}
# Bounded cleanup is restricted to executables within this exact installation.
Get-OwnedInstallProcesses | Stop-Process -Force -ErrorAction SilentlyContinue
if (@(Get-OwnedInstallProcesses).Count -ne 0) { exit 1 }
