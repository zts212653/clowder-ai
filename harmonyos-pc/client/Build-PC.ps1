#Requires -Version 7.0
# Build only the unsigned 2in1 application. All module inputs are local.
[CmdletBinding()]
param(
    [string]$OutputRoot = $env:CLOWDER_SCRATCH_DIR,
    [string]$Studio = "$env:ProgramFiles\Huawei\DevEco Studio"
)
$ErrorActionPreference = 'Stop'
if (!$OutputRoot) { throw 'Supply -OutputRoot for the isolated build or set CLOWDER_SCRATCH_DIR.' }
$base = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($OutputRoot)
$folder = 'pair-' + [guid]::NewGuid().ToString('N').Substring(0, 8)
$project = Join-Path $base $folder
$node = "$Studio/tools/node/node.exe"
$hvigor = "$Studio/tools/hvigor/hvigor/bin/hvigor.js"
foreach ($file in $node,$hvigor,"$Studio/jbr/bin/java.exe","$Studio/sdk/default/sdk-pkg.json") {
    if (!(Test-Path -LiteralPath $file -PathType Leaf)) { throw "缺少 DevEco 组件 $([IO.Path]::GetFileName($file))" }
}
$meta = Get-Content -LiteralPath "$Studio/sdk/default/sdk-pkg.json" -Raw | ConvertFrom-Json
if ($meta.data.apiVersion -ne '24') { throw 'Requires HarmonyOS 6.1.1 SDK (API 24).' }
New-Item -ItemType Directory -Path "$project/entry","$project/temp" | Out-Null
foreach ($part in 'AppScope','build-profile.json5','hvigor','hvigorfile.ts','oh-package.json5',
                  'entry/build-profile.json5','entry/hvigorfile.ts','entry/oh-package.json5','entry/src') {
    Copy-Item -LiteralPath "$PSScriptRoot/$part" -Destination "$project/$part" -Recurse
}
# Use the bundled modules directly. The wrapper can bootstrap pnpm even in
# a project with zero dependencies when started with a clean user home.
$build = [System.Diagnostics.ProcessStartInfo]::new()
$build.WorkingDirectory = $project
$build.FileName = $node
$build.UseShellExecute = $false
$build.CreateNoWindow = $true
$build.Environment['JAVA_HOME'] = "$Studio/jbr"
$build.Environment['NODE_HOME'] = "$Studio/tools/node"
$build.Environment['NODE_PATH'] = "$project/temp/tools"
$build.Environment['DEVECO_SDK_HOME'] = "$Studio/sdk"
$build.Environment['HVIGOR_USER_HOME'] = "$project/.toolcache"
$build.Environment['TEMP'] = "$project/temp"
$build.Environment['TMP'] = "$project/temp"
$build.Environment['npm_config_offline'] = 'true'
$build.Environment['PATH'] = "$Studio/tools/node;$Studio/jbr/bin;$Studio/tools/ohpm/bin;$env:PATH"
foreach ($arg in $hvigor,'assembleHap','--mode','module','-p','module=entry@default','-p','product=default',
                 '-p','buildMode=debug','--no-daemon') {
    $build.ArgumentList.Add($arg)
}
Write-Output "Project $folder"
$links = @()
New-Item -ItemType Directory -Path "$project/temp/tools/@ohos" | Out-Null
try {
    foreach ($tool in 'hvigor','hvigor-ohos-plugin') {
        $links += New-Item -ItemType Junction -Path "$project/temp/tools/@ohos/$tool" -Target "$Studio/tools/hvigor/$tool"
    }
    $process = [System.Diagnostics.Process]::Start($build)
    $process.WaitForExit()
    if ($process.ExitCode -ne 0) { throw "Hvigor failed ($($process.ExitCode))" }
} finally {
    if ($process) { $process.Dispose() }
    foreach ($link in $links) { $link.Delete() }  # Remove just the junctions made here.
}
$hap = Get-Item -LiteralPath "$project/entry/build/default/outputs/default/entry-default-unsigned.hap"
Write-Output "Unsigned HAP $([IO.Path]::GetRelativePath($base, $hap.FullName))"
Write-Output "SizeBytes $($hap.Length)"
Write-Output "SHA256 $((Get-FileHash -LiteralPath $hap.FullName -Algorithm SHA256).Hash)"
