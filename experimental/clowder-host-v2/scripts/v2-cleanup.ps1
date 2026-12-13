[CmdletBinding()]
param(
  [Parameter(Mandatory)][string[]]$Instances,
  [Parameter(Mandatory)][ValidatePattern('^m3[23]/[a-zA-Z0-9_-]+$')][string]$Receipt
)
$ErrorActionPreference='Stop'
$root=(Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '..')).Path
if($root -ne $env:SPIKE_ROOT -or !(Test-Path -LiteralPath (Join-Path $root 'src/host/index.mjs'))){throw 'Source env.ps1 from this checkout before cleanup'}
Push-Location -LiteralPath $root
try {
  . ./env.ps1
  $temp=Join-Path $root '.tmp'
  if((Get-Item -LiteralPath $temp -Force).Attributes -band [IO.FileAttributes]::ReparsePoint){throw 'Unexpected temp path'}
  $out=Join-Path $root ('reports\'+$Receipt.Replace('/','\')+'.json')
  if (Test-Path -LiteralPath $out){throw 'Receipt already exists'}
  $files=@(
    'codex\native\.codex\auth.json',
    'codex\server\.codex\auth.json',
    'codex\server\.codex\config.toml',
    'agy\native\.gemini\jetski-standalone-oauth-token',
    'agy\native\.gemini\installation_id',
    'agy\native\.gemini\antigravity-cli\installation_id',
    'dsh\native\隔离环境\.dsh\.env',
    'kimi\native\.kimi-code\config.toml',
    'kimi\native\.kimi-code\credentials\kimi-code.json'
  )
  $handoffs=@('probe-owner.cookie','dev.json','tools.json','six.json','context.json','carrier-server.json','carrier-guest.json','carrier-alternate.json',
    'bridge-owner.json','bridge-agy.json','bridge-claude-code.json','bridge-codex.json','bridge-dsh.json','bridge-kimi.json','bridge-opencode.json')
  $rows=@()
  foreach ($instance in ($Instances|Sort-Object -Unique)) {
    if ($instance -cnotmatch '^m3[23]-[a-z0-9_-]+$'){throw 'Invalid instance'}
    $log=Join-Path $root "local-data\$instance\receipts.jsonl"
    $last=Get-Content -LiteralPath $log -Tail 1 -Encoding UTF8 | ConvertFrom-Json
    if ($last.kind -ne 'stopped') {throw "Shutdown receipt required before ephemeral cleanup for $instance"}
    $candidates=@($files|ForEach-Object {"profiles-$instance\$_"})+@($handoffs|ForEach-Object {"$instance-$_"})
    $found=@(foreach ($file in $candidates) {
      $path=Join-Path $temp $file
      if (!(Test-Path -LiteralPath $path -PathType Leaf)) {continue}
      $check=$temp
      foreach ($part in $file.Split('\')) {
        $check=Join-Path $check $part
        if ((Get-Item -LiteralPath $check -Force).Attributes -band [IO.FileAttributes]::ReparsePoint){throw 'Refusing linked profile'}
      }
      $actual=(Resolve-Path -LiteralPath $path).Path
      if($actual -cne $path -or !$actual.StartsWith($temp+'\',[StringComparison]::OrdinalIgnoreCase)){throw 'Unsafe temporary path'}
      $actual
    })
    foreach ($file in $found) { Remove-Item -LiteralPath $file -Force }
    if(@($found|Where-Object {Test-Path -LiteralPath $_}).Count){throw "Temporary credential still present for $instance"}
    $rows+=[ordered]@{instance=$instance;host=$last.pid;stoppedAt=$last.at;removed=$found.Count;remaining=0}
  }
  $result=[ordered]@{at=[DateTime]::UtcNow.ToString('o');scope='Only enumerated temporary credential, identity and handoff copies. Ledgers, sessions and original settings preserved.';instances=$rows}
  [IO.File]::WriteAllText($out,($result|ConvertTo-Json -Depth 5)+[char]10,[Text.UTF8Encoding]::new($false))
  Write-Output "Verified $($rows.Count) stopped instances. Cleared $(($rows.removed | Measure-Object -Sum).Sum) temporary files."
}finally{Pop-Location}
