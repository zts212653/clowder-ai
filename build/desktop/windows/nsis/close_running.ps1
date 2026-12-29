param(
    [string]$InstallDir = $env:CLOWDER_INSTDIR,
    [string]$DataDir = ''
)

$ErrorActionPreference = 'SilentlyContinue'
if ([string]::IsNullOrWhiteSpace($InstallDir)) { exit 0 }

$instFull = [IO.Path]::GetFullPath($InstallDir).TrimEnd('\')
$desktopTarget = [IO.Path]::Combine($instFull, 'clowder-desktop.exe')
$cliTarget = [IO.Path]::Combine($instFull, 'clowder.exe')

function Get-ScopedProcessIds([string]$exePath) {
    $ids = New-Object System.Collections.Generic.List[int]
    $name = [IO.Path]::GetFileNameWithoutExtension($exePath)
    foreach ($p in (Get-Process -Name $name -ErrorAction SilentlyContinue)) {
        try {
            if ($p.Path -and ([IO.Path]::GetFullPath($p.Path) -ieq $exePath)) {
                [void]$ids.Add([int]$p.Id)
            }
        } catch {}
    }
    return @($ids)
}

function Wait-ProcessExit([int[]]$pids, [int]$timeoutMs) {
    $sw = [Diagnostics.Stopwatch]::StartNew()
    while ($sw.ElapsedMilliseconds -lt $timeoutMs) {
        $alive = $false
        foreach ($procId in $pids) {
            if (Get-Process -Id $procId -ErrorAction SilentlyContinue) {
                $alive = $true
                break
            }
        }
        if (-not $alive) { return $true }
        Start-Sleep -Milliseconds 150
    }
    return $false
}

function Wait-FilesWritable([string[]]$paths, [int]$timeoutMs) {
    $sw = [Diagnostics.Stopwatch]::StartNew()
    while ($sw.ElapsedMilliseconds -lt $timeoutMs) {
        $allFree = $true
        foreach ($p in $paths) {
            if (-not (Test-Path -LiteralPath $p)) { continue }
            try {
                $fs = [IO.File]::Open($p, [IO.FileMode]::Open, [IO.FileAccess]::ReadWrite, [IO.FileShare]::None)
                $fs.Dispose()
            } catch {
                $allFree = $false
                break
            }
        }
        if ($allFree) { return }
        Start-Sleep -Milliseconds 100
    }
}

function Resolve-DataDir([string]$explicit) {
    if (-not [string]::IsNullOrWhiteSpace($explicit)) { return $explicit }
    if (-not [string]::IsNullOrWhiteSpace($env:CLOWDER_DATA_PATH)) {
        return [IO.Path]::GetDirectoryName([IO.Path]::GetFullPath($env:CLOWDER_DATA_PATH))
    }
    if (-not [string]::IsNullOrWhiteSpace($env:USERPROFILE)) {
        return [IO.Path]::Combine($env:USERPROFILE, '.clowder-l')
    }
    return ''
}

function Normalize-LoopbackUrl([string]$addr) {
    if ([string]::IsNullOrWhiteSpace($addr)) { return '' }
    $a = $addr.Trim().TrimEnd('/')
    if ($a.StartsWith(':')) { return "http://127.0.0.1$a" }
    if ($a.StartsWith('0.0.0.0:')) { return 'http://127.0.0.1:' + $a.Substring(8) }
    if ($a.StartsWith('[::]:')) { return 'http://127.0.0.1:' + $a.Substring(5) }
    if ($a.StartsWith('http://') -or $a.StartsWith('https://')) { return $a }
    return "http://$a"
}

function Invoke-LoopbackPost([string]$uri, [hashtable]$headers, [string]$jsonBody) {
    $req = [Net.HttpWebRequest]::Create($uri)
    $req.Method = 'POST'
    $req.Proxy = $null
    $req.Timeout = 2000
    $req.ReadWriteTimeout = 2000
    $req.KeepAlive = $false
    if ($headers) {
        foreach ($k in $headers.Keys) { $req.Headers[$k] = [string]$headers[$k] }
    }
    if ($jsonBody) {
        $bytes = [Text.Encoding]::UTF8.GetBytes($jsonBody)
        $req.ContentType = 'application/json'
        $req.ContentLength = $bytes.Length
        $stream = $req.GetRequestStream()
        try { $stream.Write($bytes, 0, $bytes.Length) } finally { $stream.Dispose() }
    } else {
        $req.ContentLength = 0
    }
    $resp = $req.GetResponse()
    try {} finally { $resp.Close() }
}

$resolvedDataDir = Resolve-DataDir $DataDir

# 1. Stop clowder-desktop.exe first so its backend watchdog does not respawn clowder.exe.
$desktopPids = Get-ScopedProcessIds $desktopTarget
if ($desktopPids.Count -gt 0) {
    if ($resolvedDataDir) {
        $desktopJson = [IO.Path]::Combine($resolvedDataDir, 'desktop.json')
        if (Test-Path -LiteralPath $desktopJson) {
            $markerPath = [IO.Path]::Combine($resolvedDataDir, 'keep-backend-on-quit.json')
            $wroteMarker = $false
            try {
                $st = Get-Content -LiteralPath $desktopJson -Raw -Encoding UTF8 | ConvertFrom-Json
                if ($st -and $st.pid -and ($desktopPids -contains [int]$st.pid) -and $st.controlPort -and $st.quitToken) {
                    $marker = '{"at":"' + (Get-Date).ToUniversalTime().ToString('o') + '"}'
                    [IO.File]::WriteAllText($markerPath, $marker, (New-Object System.Text.UTF8Encoding($false)))
                    $wroteMarker = $true
                    Invoke-LoopbackPost "http://127.0.0.1:$($st.controlPort)/system/quit" @{ 'X-Clowder-Desktop-Token' = [string]$st.quitToken } ''
                    [void](Wait-ProcessExit @([int]$st.pid) 4000)
                }
            } catch {
            } finally {
                if ($wroteMarker -and (Test-Path -LiteralPath $markerPath)) {
                    Remove-Item -LiteralPath $markerPath -Force -ErrorAction SilentlyContinue
                }
            }
        }
    }
    $desktopPids = Get-ScopedProcessIds $desktopTarget
    if ($desktopPids.Count -gt 0) {
        foreach ($procId in $desktopPids) {
            Stop-Process -Id $procId -Force -ErrorAction SilentlyContinue
        }
        [void](Wait-ProcessExit $desktopPids 4000)
    }
}

# 2. Stop clowder.exe in the same install directory (graceful local shutdown first).
$cliPids = Get-ScopedProcessIds $cliTarget
if ($cliPids.Count -gt 0) {
    if ($resolvedDataDir) {
        $serverJson = [IO.Path]::Combine($resolvedDataDir, 'server.json')
        if (Test-Path -LiteralPath $serverJson) {
            try {
                $sv = Get-Content -LiteralPath $serverJson -Raw -Encoding UTF8 | ConvertFrom-Json
                if ($sv -and $sv.pid -and ($cliPids -contains [int]$sv.pid) -and $sv.addr) {
                    $base = Normalize-LoopbackUrl ([string]$sv.addr)
                    if ($base) {
                        Invoke-LoopbackPost "$base/api/v1/local/shutdown" $null '{"reason":"installer upgrade"}'
                        [void](Wait-ProcessExit @([int]$sv.pid) 5000)
                    }
                }
            } catch {}
        }
    }
    $cliPids = Get-ScopedProcessIds $cliTarget
    if ($cliPids.Count -gt 0) {
        foreach ($procId in $cliPids) {
            Stop-Process -Id $procId -Force -ErrorAction SilentlyContinue
        }
        [void](Wait-ProcessExit $cliPids 4000)
    }
}

Wait-FilesWritable @($desktopTarget, $cliTarget) 2000
