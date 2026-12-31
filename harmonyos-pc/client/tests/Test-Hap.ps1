#Requires -Version 7.0
# 在内存里读取本次构建的未签名包。无需解压、安装、设备或网络。
[CmdletBinding()]
param([Parameter(Mandatory)][string]$Project)
$ErrorActionPreference = 'Stop'
$directory = (Resolve-Path -LiteralPath $Project).ProviderPath
$package = Join-Path $directory 'entry/build/default/outputs/default/entry-default-unsigned.hap'
$archive = [IO.Compression.ZipFile]::OpenRead($package)
try {
    $names = @($archive.Entries | ForEach-Object { $_.FullName })
    foreach ($required in 'module.json','ets/modules.abc','resources/base/profile/main_pages.json','pack.info') {
        if (@($names | Where-Object { $_ -ceq $required }).Count -ne 1) { throw "缺少必需文件或文件重复 $required" }
    }
    foreach ($item in $archive.Entries) {
        if ($item.FullName -match '(?i)(^|/)(pc-pair\.json|tests/|\.env|META-INF/)|\.(cer|pem|p12|pfx|key|html?|js|log)$') {
            throw '包中发现意外的凭据、网页、测试或签名文件'
        }
        $reader = [IO.StreamReader]::new($item.Open())
        try { $data = $reader.ReadToEnd() } finally { $reader.Dispose() }
        if ($data -match '(?i)([A-Z]:[\\/]+Users[\\/]|/Users/|/home/|clowder\.db\.scratch|\.clowder-l|-----BEGIN (?:[A-Z ]*PRIVATE KEY|CERTIFICATE)-----[\s0-9A-Za-z+/=]{60,}-----END|:3030\b)') {
            throw '包中发现用户路径、证书、密钥或无关端口'
        }
        if ($item.FullName -ceq 'module.json') { $profile = $data | ConvertFrom-Json }
        if ($item.FullName -ceq 'resources/base/profile/main_pages.json') { $pages = $data | ConvertFrom-Json }
    }
    $app = $profile.app
    $module = $profile.module
    if ($app.bundleName -cne 'dev.localworkbench.pairlab' -or $app.versionCode -ne 8 -or
        $app.versionName -cne '0.0.8' -or !$app.debug -or $app.targetAPIVersion -ne 60101024 -or
        $app.minAPIVersion -ne $app.targetAPIVersion) { throw '应用标识、调试模式或 API 版本不符' }
    if ($module.name -cne 'entry' -or $module.mainElement -cne 'EntryAbility' -or
        $module.abilities.Count -ne 1 -or $module.abilities[0].name -cne 'EntryAbility' -or
        $module.deviceTypes.Count -ne 1 -or $module.deviceTypes[0] -cne '2in1' -or
        $module.requestPermissions.Count -ne 1 -or $module.requestPermissions[0].name -cne 'ohos.permission.INTERNET' -or
        $pages.src.Count -ne 1 -or $pages.src[0] -cne 'pages/Index') { throw '设备类型、权限或原生入口不符' }
    Write-Output "HAP 检查通过，已核对版本、入口、权限和 $($names.Count) 个包内文件。"
} finally {
    $archive.Dispose()
}
