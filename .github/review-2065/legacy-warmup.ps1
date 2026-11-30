function Stop-FixtureProcess($Process) {
  if ($Process.HasExited) { return }
  $live = Get-CimInstance Win32_Process -Filter "ProcessId=$($Process.Id)"
  if (-not $live -or -not $live.ExecutablePath.StartsWith($install + '\', [StringComparison]::OrdinalIgnoreCase)) { throw 'Warm-up process no longer belongs to this installation' }
  $Process.Kill($true)
  if (-not $Process.WaitForExit(20000)) { throw 'Warm-up process did not exit' }
}

function Initialize-LegacyEvidence {
  # The unchanged released desktop stops its own API at 120s while indexing
  # a fresh profile on this runner. Prepare that same old profile with the
  # installed old API, then require a normal old desktop launch and real send.
  # No database rows, source code or desktop timeout are patched.
  Assert-Free
  $project = Join-Path $business 'project'
  $oldNode = Join-Path $install 'node\node.exe'
  $oldRedis = Join-Path $install '.cat-cafe\redis\windows\redis-server.exe'
  $redisDirectory = Join-Path $business 'data\redis'
  $redisProcess = Start-Owned $oldRedis @('--port','6399','--dir',$redisDirectory,'--save','60 1','--appendonly','yes','--maxclients','512') 'legacy-warmup-redis' @{} ([IO.Path]::GetDirectoryName($oldRedis))
  $apiProcess = $null
  try {
    $apiEnvironment = @{
      API_SERVER_PORT='3004'; FRONTEND_PORT='3003'; NEXT_PUBLIC_API_URL='http://localhost:3004'
      REDIS_URL='redis://localhost:6399'; CAT_CAFE_RUNTIME_ROOT=$install; CAT_CAFE_WORKSPACE_ROOT=$project
      NODE_PATH=(Join-Path $install 'packages\api\node_modules')
      EVIDENCE_DB=(Join-Path $business 'evidence.sqlite')
      TRANSCRIPT_DATA_DIR=(Join-Path $business 'data\transcripts')
      LOG_DIR=(Join-Path $business 'data\logs\api'); UPLOAD_DIR=(Join-Path $business 'uploads')
      CONNECTOR_MEDIA_DIR=(Join-Path $business 'data\connector-media')
      TTS_CACHE_DIR=(Join-Path $business 'data\tts-cache')
      AUDIT_LOG_DIR=(Join-Path $business 'data\audit-logs')
      CLI_RAW_ARCHIVE_DIR=(Join-Path $business 'data\cli-raw-archive')
      PROMPT_DEBUG='1'
    }
    $entry = Join-Path $install 'packages\api\dist\index.desktop.js'
    $apiProcess = Start-Owned $oldNode @($entry) 'legacy-warmup-api' $apiEnvironment $project
    Save-Receipt 'legacy-warmup-scope' @{ coldReleasedDesktopReady=$false; standaloneOldApi=$true; purpose='Prepare existing-profile indexes using unchanged released API'; maxSeconds=600; normalOldDesktopAndActualMessageStillRequired=$true; databaseInjection=$false; desktopDeadlinePatched=$false }
    Wait-Ready 'legacy-warmup' 600
    Stop-FixtureProcess $apiProcess
    Record-Redis 'legacy-warmup' $business
  } finally {
    if ($apiProcess) { Stop-FixtureProcess $apiProcess }
    Stop-FixtureProcess $redisProcess
  }
  Assert-Free
}
