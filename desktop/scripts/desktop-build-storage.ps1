function Assert-DesktopBuildStorage {
    param(
        [Parameter(Mandatory)][string[]]$BuildPaths,
        [long]$BuildMinimumBytes = 12GB,
        [long]$SystemMinimumBytes = 2GB
    )
    $requirements = @{}
    foreach ($path in $BuildPaths) {
        $volume = [IO.Path]::GetPathRoot([IO.Path]::GetFullPath($path))
        $requirements[$volume] = $BuildMinimumBytes
    }
    $systemVolume = [IO.Path]::GetPathRoot($env:SystemRoot)
    $requirements[$systemVolume] = [Math]::Max([long]$requirements[$systemVolume], $SystemMinimumBytes)
    $readback = foreach ($volume in ($requirements.Keys | Sort-Object)) {
        $free = [IO.DriveInfo]::new($volume).AvailableFreeSpace
        [ordered]@{ volume = $volume; freeBytes = $free; minimumBytes = $requirements[$volume]; ok = $free -ge $requirements[$volume] }
    }
    $blocked = @($readback | Where-Object { -not $_.ok })
    if ($blocked.Count) {
        $detail = $blocked | ConvertTo-Json -Compress
        Write-Warning "Windows desktop build stopped for low disk space: $detail"
        throw "Insufficient free space for the Windows desktop build."
    }
    return @($readback)
}
