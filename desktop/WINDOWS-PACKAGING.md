# Windows 正式打包指南

本文件是 Clowder AI Windows 正式打包的唯一官方指南。正式发布必须从干净的 Host 仓库根目录运行完整流水线；不要从输出目录、构建机残留文件或手工步骤拼装发布包。

## 1. 唯一正式发布入口与红线

### 唯一入口

```powershell
# 在干净的 Host 仓库根目录执行
pwsh -NoProfile -ExecutionPolicy Bypass -File .\desktop\scripts\build-desktop.ps1
```

完整流水线会依次构建 Web/API、冻结运行时依赖、校验并打包便携 Node.js/Redis、构建 Electron 壳、编译 Inno 安装包、生成便携 ZIP 和 `dist/build-manifest.json`。正式发布版本由 `CATCAFE_VERSION` 覆盖，否则取 `desktop/package.json` 的 `version`。

发布前确认工作区干净：

```powershell
git status --porcelain
```

输出必须为空。存在未提交改动时请提交或另建干净工作树，不要用 `-AllowDirtyInputs` 生成正式包。

### 正式包禁止项

以下做法会绕过构建护栏，禁止用于任何正式发布：

1. 手动运行 `next build`，或手工设置 `CAT_CAFE_DESKTOP_WEB_BUILD=1` 伪造桌面 Web 构建；正式构建由脚本自己设置并校验该标记。
2. 正式包使用 `-SkipWebBuild`、`-SkipBundleDeps`、`-SkipElectronBuild`、`-AllowDirtyInputs` 或 `-NoManifest`。这些开关只用于本地诊断，产物不可发布。
3. 手工覆盖 `bundled\redis`（尤其是复制旧的 Redis 5.x），或在 `dist` 等输出目录单独运行 `iscc`。正式构建必须由脚本校验中间件、生成暂存 `package.json` 并编译安装包。
4. 手工改写 `.build-commit`、`BUILD_ID`、Web 构建身份或其他版本 stamp。身份不匹配时唯一正确做法是重新构建。

## 2. 中间件锁定与离线构建机

### 锁定清单

[`runtime-middleware.json`](runtime-middleware.json) 是 Windows 打包中间件的唯一锁定清单，随 Git 版本控制：

- **Redis**：版本 `8.12.2`、`minMajor` 为 `7`，固定 release tag、固定归档名、固定 HTTPS 下载地址、归档字节数/SHA-256 和 `redis-server.exe` 的 SHA-256。构建脚本不会请求 GitHub 的 `releases/latest`。
- **Node.js**：`minMajor` 为 `24`。便携 Node.js 的主版本必须同时满足锁定下限和构建机 Node 主版本，避免 native 模块 ABI 不一致。
- **Electron**：以 `desktop/package-lock.json` 的锁定版本为准；安装后的 `desktop/node_modules/electron` 必须与 lock 一致。

构建 Step 3 的中间件门禁会：

- 即使 `bundled\redis\redis-server.exe` 已存在，也执行 `--version`、主版本和 SHA-256 校验；
- 发现旧版（例如 Redis 5.x）、错误版本或错误哈希时，从锁定归档替换并复验；
- 没有可用缓存且下载失败时 fail-closed，直接终止构建；
- 用与桌面端相同的重复 `--save` 参数启动临时 Redis，验证 `PING`/`PONG`、`CONFIG GET save`，并优雅关闭。

### 离线/受限网络构建机

通过 `-MiddlewareCacheDir` 或环境变量 `CLOWDER_MIDDLEWARE_CACHE` 提供本地缓存。缓存目录可以是内网文件服务器挂载点，但文档和构建产物中不要写入内网地址：

```powershell
$env:CLOWDER_MIDDLEWARE_CACHE = 'D:\clowder-middleware-cache'
pwsh -NoProfile -ExecutionPolicy Bypass -File .\desktop\scripts\build-desktop.ps1
# 或者
pwsh -NoProfile -ExecutionPolicy Bypass -File .\desktop\scripts\build-desktop.ps1 `
  -MiddlewareCacheDir 'D:\clowder-middleware-cache'
```

缓存中放置与锁定清单完全一致的归档，例如：

```text
D:\clowder-middleware-cache\Redis-8.12.2-Windows-x64-msys2.zip
```

也支持放在 `redis\` 子目录。脚本会先校验归档大小和 SHA-256，再解压并校验 `redis-server.exe`。**不要手工解压后覆盖 `bundled\redis`**；让门禁完成替换，才能保留可审计的哈希证据。

## 3. 产物核对

正式构建必须同时产出安装包、便携 ZIP 和 `dist/build-manifest.json`。下面的脚本在仓库根目录运行，并按实际安装目录设置第一行。

```powershell
$ErrorActionPreference = 'Stop'
$variant = 'public'
$installDir = Join-Path $env:ProgramFiles 'ClowderAI'

$m = Get-Content .\dist\build-manifest.json -Raw -Encoding UTF8 | ConvertFrom-Json
$lock = Get-Content .\desktop\runtime-middleware.json -Raw -Encoding UTF8 | ConvertFrom-Json
$manifestPath = Join-Path (Get-Location) 'dist\build-manifest.json'
$setupPath = Join-Path (Get-Location) $m.installer.path
$portablePath = Join-Path (Get-Location) $m.portableZip.path

if ($m.feedbackVariant -ne $variant -or $m.diagnosticOnly -or
    $m.sourceSha -ne (git rev-parse HEAD)) { throw 'Unexpected build identity' }
if ((Split-Path $setupPath -Leaf) -ne "ClowderAI-Setup-$($m.version).exe") { throw 'Installer name/version mismatch' }
if ((Split-Path $portablePath -Leaf) -ne "ClowderAI-$($m.version).zip") { throw 'Portable name/version mismatch' }
foreach ($file in @($m.installer, $m.portableZip)) {
    if (!$file -or (Get-FileHash -LiteralPath (Join-Path (Get-Location) $file.path) -Algorithm SHA256).Hash -ne $file.sha256) {
        throw 'Artifact hash mismatch'
    }
}

# 中间件溯源：版本、哈希、顶层便携 Redis 版本。
if ($m.middleware.redis.version -ne $lock.redis.version -or
    $m.middleware.redis.binarySha256 -ne $lock.redis.binarySha256) { throw 'Redis middleware mismatch' }
if ([int]($m.portableRedisVersion -split '\.')[0] -lt [int]$lock.redis.minMajor -or
    $m.portableRedisVersion -ne $lock.redis.version) { throw 'portableRedisVersion mismatch' }
if ($m.middleware.redis.binarySha256 -ne
    (Get-FileHash .\bundled\redis\redis-server.exe -Algorithm SHA256).Hash.ToLowerInvariant()) {
    throw 'Bundled Redis hash mismatch'
}
if ($m.middleware.node.sha256 -ne
    (Get-FileHash .\bundled\node\node.exe -Algorithm SHA256).Hash.ToLowerInvariant()) {
    throw 'Bundled Node hash mismatch'
}
$electronLock = (Get-Content .\desktop\package-lock.json -Raw | ConvertFrom-Json).packages.'node_modules/electron'.version
if ($m.middleware.electron.version -ne $electronLock) { throw 'Electron lock mismatch' }

# 安装后版本一致性：安装包名 / 注册表 / desktop-config.json / {app}\package.json。
$installedPackage = Get-Content (Join-Path $installDir 'package.json') -Raw -Encoding UTF8 | ConvertFrom-Json
$desktopConfig = Get-Content (Join-Path $installDir '.cat-cafe\desktop-config.json') -Raw -Encoding UTF8 | ConvertFrom-Json
$uninstall = @(
    Get-ChildItem 'HKLM:\Software\Microsoft\Windows\CurrentVersion\Uninstall',
                  'HKLM:\Software\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall' -ErrorAction SilentlyContinue
) | ForEach-Object { Get-ItemProperty $_.PSPath -ErrorAction SilentlyContinue } |
    Where-Object {
        $_.DisplayName -eq 'Clowder AI' -and $_.InstallLocation -and
        $_.InstallLocation.TrimEnd('\') -ieq $installDir.TrimEnd('\')
    } | Select-Object -First 1
if (!$uninstall) { throw 'Clowder AI uninstall entry not found' }
if ($installedPackage.version -ne $m.version -or $desktopConfig.version -ne $m.version -or
    $uninstall.DisplayVersion -ne $m.version) { throw 'Installed version provenance mismatch' }
if ($m.version -ne (Get-Content .\desktop\package.json -Raw | ConvertFrom-Json).version -and
    -not $env:CATCAFE_VERSION) { throw 'Release version source mismatch' }

node .\desktop\scripts\verify-bundled-feedback.mjs .\bundled\deploy\api $variant
if ($LASTEXITCODE) { throw 'Plugin mismatch' }
Write-Host "Release artifacts verified: $($m.version)"
```

预期恰好 8 个 Agent 和 7 个功能插件，反馈插件仅一个，无随包 RSI。安装器与便携 ZIP 共用校验后的 API 目录。

## 4. 排错速查

| 现象 | 唯一正确处理 |
| --- | --- |
| `Release packaging requires a clean checkout` | 提交或另建干净工作树后重跑完整流水线；不要加 `-AllowDirtyInputs` 出正式包。 |
| Redis 门禁拒绝旧版/哈希不符 | 把锁定归档放入缓存目录，或让构建机按锁定 URL 下载；不要手工复制旧 `redis-server.exe`。 |
| 离线构建找不到 Redis 归档 | 核对缓存文件名是否为 `Redis-8.12.2-Windows-x64-msys2.zip`，并确认归档大小/SHA-256 与 `runtime-middleware.json` 一致。 |
| 便携 Node.js 主版本不符 | 安装构建机要求的 Node 24，或让构建机按锁定主版本重新下载；不要混用旧 ABI。 |
| Web 构建身份不匹配 | 删除旧构建产物后重跑完整 `build-desktop.ps1`；不要改写 `.build-commit`、`BUILD_ID` 或构建 stamp。 |
| `dist/build-manifest.json` 缺失/为空 | 正式包禁止 `-NoManifest`；修复构建错误后完整重跑。 |
| 安装包/注册表/`desktop-config.json`/`{app}\package.json` 版本不一致 | 检查是否绕过了完整流水线或手工指定版本；用 `CATCAFE_VERSION` 或 `desktop/package.json` 单一来源重新构建。 |

覆盖安装时，旧 Clowder AI / Node / Redis 进程由 `PrepareToInstall` 自动处理：先用原始用户令牌发送优雅退出，再由提权安装程序清扫规范路径位于 `{app}\` 下的残留进程。`CloseApplications=no` 会关闭 Inno Restart Manager 的二次确认页；不要改为手工结束其他路径下的进程。
