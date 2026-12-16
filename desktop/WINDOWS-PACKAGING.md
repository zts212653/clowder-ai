# Windows 正式打包指南

本文件说明 Clowder AI Windows 的主推便携发布、双产出构建、仅 EXE 构建、离线备料、隔离构建入口、产物核对和便携版安装升级。`build-desktop.ps1` 同时支持 Windows PowerShell 5.1（`powershell.exe`）和 PowerShell 7+（`pwsh`）；正式出包推荐直接用 5.1 验证过的路径。

## 1. 构建入口与产物

### 1.1 主推：纯便携发布（免商业签名、免管理员，企业受限终端首选）

**当前主推路径**是无商业代码签名、无管理员权限环境下的纯便携发布。在仓库根目录运行：

```powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\desktop\scripts\build-release.ps1 `
  -Ref HEAD `
  -OfflineCacheDir <offline-cache> `
  -FeedbackVariant intern `
  -SkipInstaller `
  -OutDir <release-out>
```

`-SkipInstaller` 让隔离构建只产出便携分发体系：

- `ClowderAI-<version>.zip`：完整的便携运行载荷（含 `scripts\install-clowder.ps1` 与 `scripts\install-clowder.bat`）；
- `install-clowder.ps1`、`install-clowder.bat`：放在 ZIP 旁的安装入口，直接安装到用户目录；
- `SHA256SUMS.txt`：覆盖便携 ZIP、`install-clowder.ps1`、`install-clowder.bat`、`build-manifest.json`（有 EXE 时也包含 EXE）的标准 `<sha256>  <filename>` 清单；
- `build-manifest.json`、`release-summary.json`：构建身份与产物记录，`installer` 为 `null`、`portableZip` 非空。

纯便携路径不需要本机安装 Inno Setup / `ISCC.exe` / `ChineseSimplified.isl`：`-SkipInstaller` 下体检会把该项标为 skipped，Step 6 跳过仅供 Inno 使用的 `bundled/archives/*.tar.gz` 打包，但 `.build-commit` 一致性校验和 `deploy-api` 必含文件检查仍然强制执行。安装器使用 Windows 自带的 `tar.exe` 或 Expand-Archive 解压，不产生 `%TEMP%\is-*.tmp` 自解压 EXE，也不需要管理员权限。安装与升级细则见第 4.2 节。

### 1.2 默认双产出（安装 EXE + 便携 ZIP）

已配置代码签名、需要 Inno 安装向导和系统“应用和功能”卸载入口时，使用默认双产出（不加任何跳过开关）：

```powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\desktop\scripts\build-release.ps1 `
  -Ref HEAD `
  -OfflineCacheDir <offline-cache> `
  -OutDir <release-out>
```

也可以在仓库根目录直接运行完整流水线（适合本地构建；正式发布推荐上面的隔离构建入口）：

```powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\desktop\scripts\build-desktop.ps1
.\desktop\build-windows.cmd
```

完整流水线会依次构建 Web/API、冻结运行时依赖、校验并打包便携 Node.js/Redis、构建 Electron 壳、编译 Inno 安装包、生成便携 ZIP 和 `dist/build-manifest.json`，并在发布输出目录生成 `install-clowder.ps1`、`install-clowder.bat` 与 `SHA256SUMS.txt`。正式发布版本仍由 `CATCAFE_VERSION` 覆盖，否则取 `desktop/package.json` 的 `version`。

正式包仍要求干净的受版本控制输入。`-AllowDirtyInputs` 只用于本地诊断，生成的包不可发布；`-SkipWebBuild`、`-SkipBundleDeps`、`-SkipElectronBuild`、`-NoManifest` 也仅用于诊断，不得用于正式发布。这些既有门禁没有放宽。

### 1.3 仅 EXE（已配置代码签名环境）

只打安装版 EXE、不生成便携 ZIP，仅适用于已配置代码签名、明确不需要便携分发的主机：

```powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\desktop\scripts\build-release.ps1 `
  -Ref HEAD -OfflineCacheDir <offline-cache> -SkipPortableZip -OutDir <release-out>
```

或直接运行：

```powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\desktop\scripts\build-desktop.ps1 -SkipPortableZip
```

此时 `dist/build-manifest.json` 中 `portableZip` 必须为 `null`，`installer` 仍必须是带大小与 SHA-256 的完整记录。`-SkipInstaller` 与 `-SkipPortableZip` **不能同时传入**；`build-release.ps1` 会在创建临时 worktree 和输出目录之前 fail-closed。企业受限、无商业签名环境不应使用仅 EXE 路径。

`-FeedbackVariant public|intern`、`-MiddlewareCacheDir` 等既有参数保持兼容。正式构建不要手工运行 `next build`、覆盖 `bundled\redis` 或改写构建 stamp。

## 2. 离线缓存与备料

### 2.1 联网机器备料

在联网的 Windows 机器、仓库根目录运行：

```powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\desktop\scripts\prepare-offline-cache.ps1 -OutDir <offline-cache>
```

可选的 `-ZipPath <single-zip>` 会把整个平铺目录打成一个压缩包；`-CacheDir <dir>` 可指定额外复用的本地缓存。脚本也会自动复用 `OutDir`、`CLOWDER_OFFLINE_CACHE`、`CLOWDER_MIDDLEWARE_CACHE`、`electron_config_cache` 和本机标准 Electron/electron-builder 缓存中哈希匹配的资产。省略 `-OutDir` 时默认写到仓库目录旁的 `clowder-offline-cache`。

最终目录只需要包含以下平铺内容：

```text
<offline-cache>\
  Redis-8.12.2-Windows-x64-msys2.zip
  electron-v35.7.5-win32-x64.zip
  node-v24.21.0-win-x64.zip
  winCodeSign-2.6.0\
    rcedit-x64.exe
    windows-10\x64\signtool.exe
    .clowder-prewarm.json
  pnpm-9.15.4.tgz
  checksums.json
```

Redis 归档大小/SHA-256 与 Node.js 运行时归档版本/大小/SHA-256（`node-v24.21.0-win-x64.zip`）来自 `desktop/runtime-middleware.json`；`build-desktop.ps1` 在提供 `-OfflineCacheDir` 时优先校验并解压离线 Node 归档，不再强制访问 `nodejs.org`（归档缺失/哈希不符会明确提示重跑 `prepare-offline-cache.ps1`；未提供离线目录时仍兼容在线下载并按同一锁校验）。Electron 版本来自 `desktop/package.json`，其 SHA-256 与备料脚本下载的官方 `SHASUMS256.txt` 核对；pnpm 版本来自根 `package.json` 的 `packageManager`，归档由 registry 完整性校验并按包内版本复核；`winCodeSign-2.6.0\` 由官方 `.7z` 的 SHA-512 锁提取并写入 `.clowder-prewarm.json`。也支持只放 `winCodeSign-2.6.0.7z`，由构建脚本再提取。

### 2.2 离线机器体检与构建

```powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\desktop\scripts\build-desktop.ps1 `
  -OfflineCacheDir <offline-cache> -PreflightOnly -SkipInstaller

powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\desktop\scripts\build-desktop.ps1 `
  -OfflineCacheDir <offline-cache> -SkipInstaller
```

也可以用 `$env:CLOWDER_OFFLINE_CACHE`。旧的 `-MiddlewareCacheDir` / `$env:CLOWDER_MIDDLEWARE_CACHE` 继续有效，并且可以作为平铺离线目录使用；同时存在时，显式 `-MiddlewareCacheDir` 优先决定 Redis 归档位置，其余资产仍从 `-OfflineCacheDir` 提供。

`-PreflightOnly` 不会启动编译，逐项输出 PASS/FAIL，并以 0/1 退出码结束。检查项为：Node.js >= 24、锁定 pnpm 与离线归档、Inno Setup 与 `ChineseSimplified.isl`、`tar.exe`、Redis/Electron/winCodeSign/Node.js 离线资产及哈希、工作缓存目录写入自测、剩余磁盘空间（至少 5 GB）。缺项会一次列全。

**Inno Setup 体检按开关区分**：未传 `-SkipInstaller`（默认双产出或仅 EXE）时，`ISCC.exe` 与 `ChineseSimplified.isl` 仍必须存在，校验强度不变；传 `-SkipInstaller`（或 `build-release.ps1 -SkipInstaller`，包括 `-PreflightOnly`）时，该项报告 PASS/skipped，不再要求本机安装 Inno Setup。`-SkipInstaller` 的正式构建同时跳过 `bundled/archives/*.tar.gz` 打包；`-SkipPortableZip` 仍要求 Inno。离线体检不会因纯便携路径而放宽 Node、pnpm、Redis、Electron、winCodeSign 和磁盘空间门禁。

构建脚本会自动处理以下事项，无需手工准备缓存目录：

- 当前 `pnpm --version` 与根 `packageManager` 不一致时，把离线 `pnpm-<version>.tgz` 解到 `<offline-cache>\_tools\pnpm-<version>`（不可写时退回 `%LOCALAPPDATA%\clowder-build-tools`），只前置当前进程的 `PATH`；不调用 `corepack`，不写全局安装，不改机器/用户环境变量。
- 校验 Electron 归档并计算 `@electron/get` 缓存键，播种到 `<offline-cache>\_work\electron-cache\<key>\electron-v<version>-win32-x64.zip`，设置进程级 `electron_config_cache`。
- 未显式设置 `ELECTRON_BUILDER_CACHE` 时使用 `<offline-cache>\_work\electron-builder`；默认缓存不可写且没有离线目录时退回普通可写目录。经过校验的 `winCodeSign-2.6.0\` 会直接复制复用，不再运行 `7za` 解压。若当前缓存位置上的 `rcedit-x64.exe` 实测无法提交 EXE 资源修改（例如受限 ACL），且没有显式设置 `ELECTRON_BUILDER_CACHE`，构建会退回 `%LOCALAPPDATA%\clowder-build-tools\electron-builder` 并从离线目录复制同一套已校验工具。
- Node.js 24+ 且调用方没有显式 CA 参数时，将 `--use-system-ca` 追加到子进程 `NODE_OPTIONS`，不关闭 TLS 校验。已设置的 `NODE_EXTRA_CA_CERTS` 或 `--use-system-ca` / `--use-bundled-ca` / `--use-openssl-ca` 会被保留。

Redis 门禁仍然是强制的：归档大小/SHA-256 必须匹配锁定清单，解压后的 `redis-server.exe` 还会再次校验并以临时实例做 `PING`/`CONFIG GET save` 冒烟。

## 3. 隔离构建入口

如果原工作区不干净、外层目录不是 Git 仓库，或担心同步进程在构建期间切分支/推进，用 `desktop/scripts/build-release.ps1`。**正式发布的首选是纯便携路径**（企业受限终端 / 无商业签名 / 免管理员）：

```powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\desktop\scripts\build-release.ps1 `
  -Ref HEAD `
  -OfflineCacheDir <offline-cache> `
  -FeedbackVariant intern `
  -SkipInstaller `
  -OutDir <release-out>
```

默认不加跳过开关时是安装 EXE + 便携 ZIP 的双产出；仅 EXE 的旧路径仍保留给已配置代码签名的环境（把 `-SkipInstaller` 换成 `-SkipPortableZip`）。`-SkipInstaller -SkipPortableZip` 同时传入会立即 fail-closed，不创建 worktree 或输出目录。

执行流程：

1. 从 `-HostRepoDir`（默认是脚本所在目录）通过 `git rev-parse --show-toplevel` 找真实 Host 仓库根；`-Ref` 默认 `HEAD`，立即解析并冻结为 40 位 commit SHA。
2. 在仓库外的临时目录创建**无分支的 detached worktree**，不读取原目录脏文件，也不受原工作区分支切换影响。原工作区不会被切换、清理或重置。
3. 可选 `-CherryPick <sha1,sha2>` 把本地适配提交叠到该临时 worktree（原提交 SHA 写入摘要）；这些提交只存在于临时 worktree 中，没有 upstream，不会自动推送，构建结束随 worktree 清理。
4. 在临时 worktree 根目录用 `powershell.exe` 调用 `build-desktop.ps1`，不暴露诊断绕过开关。仅当 `-SkipInstaller` 为 true 时转发 `-SkipInstaller`（向后兼容既有 fake/旧入口：未传时不追加该参数）；`-SkipPortableZip` 仍按原样转发。`-PreflightOnly` 同样透传这两个开关。构建前后都校验临时 worktree 的 `HEAD` 未漂移，并确认受版本控制的文件（包括 `packages/web/tsconfig.json`）构建后仍无改动。完整日志保存到 `<OutDir>\logs\build.log` 或 `preflight.log`。
5. 核对 `build-manifest.json` 的 `sourceSha`、`feedbackVariant`、`diagnosticOnly=false`、文件大小/SHA-256，规则如下：
   - 传 `-SkipInstaller`：`installer == null` 且 `portableZip != null`；
   - 未传 `-SkipInstaller`：`installer != null`（必须存在并校验大小/SHA-256）；
   - 传 `-SkipPortableZip`：`portableZip == null`；否则 `portableZip != null` 并校验大小/SHA-256。
   随后运行 `verify-bundled-feedback.mjs`。
6. 把便携 ZIP、安装 EXE（若有）、`install-clowder.ps1`、`install-clowder.bat`（便携 ZIP 存在且 worktree 中存在时归档；纯便携构建要求两者齐全）、`build-manifest.json` 移入 `-OutDir` 并逐文件复核哈希。所有正式构建都会在 `$OutDir` 生成 UTF-8 无 BOM、LF、标准 `<sha256>  <filename>` 的 `SHA256SUMS.txt`，覆盖便携 ZIP、安装 EXE（若有）、两个安装器脚本和 `build-manifest.json`；写入后重新读取清单并逐文件复核哈希与条目集合。最后写入 `release-summary.json`，然后安全移除临时 worktree。

`release-summary.json` 的顶层字段 `upstreamBase`、`cherryPickedCommits`、`skipInstaller` 记录冻结基线、实际叠入的本地适配提交和构建模式；`finalSourceSha` 是临时 worktree 构建时的 HEAD（如有 cherry-pick，会是叠入后的新提交 SHA），应与 `build-manifest.json` 的 `sourceSha` 一致。`artifacts.installer` 在 `-SkipInstaller` 时为 `null`；`artifacts.portableInstaller`、`artifacts.portableLauncher` 分别记录两个安装器脚本（不存在时为 `null`）；`checksumManifest` 记录 `SHA256SUMS.txt` 的 SHA-256 与条目数。摘要不记录本机绝对路径。

其他开关：`-PreflightOnly` 在临时 worktree 中只运行体检并生成 `preflight-summary.json`；`-KeepWorktree` 保留临时 worktree 供排查（路径打印到控制台，常规构建不会保留）。`-OutDir` 必须在 Host 仓库之外，省略时默认写到仓库目录旁的 `clowder-release-out`。不提供、也不会自动执行 `git push`。

## 4. 产物核对

正式构建的产物是 `build-release.ps1 -OutDir` 中的 `build-manifest.json`、`release-summary.json`、`SHA256SUMS.txt`、便携 ZIP（或 EXE），以及便携构建随附的 `install-clowder.ps1` / `install-clowder.bat`。纯便携构建的 `installer` 为 `null`、`portableZip` 非空；双产出构建两者都有；仅 EXE 构建 `portableZip` 为 `null`。下面的片段在 `build-release.ps1` 的 `-OutDir` 中运行（`CLOWDER_REPO_ROOT` 指向仓库根；在仓库根运行时可不设），同时支持 `installer == null` 的纯便携构建：

```powershell
$ErrorActionPreference = 'Stop'
$ReleaseDir = (Get-Location).Path   # build-release.ps1 -OutDir
$RepoRoot = if ($env:CLOWDER_REPO_ROOT) { $env:CLOWDER_REPO_ROOT } elseif (Test-Path .\desktop\scripts\verify-bundled-feedback.mjs) { (Get-Location).Path } else { throw '请把 CLOWDER_REPO_ROOT 设置为仓库根目录' }
$m = Get-Content (Join-Path $ReleaseDir 'build-manifest.json') -Raw -Encoding UTF8 | ConvertFrom-Json
if ($m.feedbackVariant -notin @('public', 'intern') -or $m.diagnosticOnly) { throw 'Unexpected build identity' }
$summaryPath = Join-Path $ReleaseDir 'release-summary.json'
if (Test-Path -LiteralPath $summaryPath -PathType Leaf) {
  $s = Get-Content -LiteralPath $summaryPath -Raw -Encoding UTF8 | ConvertFrom-Json
  if ($s.finalSourceSha -ne $m.sourceSha) { throw 'Manifest/release-summary source SHA mismatch' }
  if ([bool]$s.skipInstaller -ne (-not [bool]$m.installer)) { throw 'release-summary skipInstaller mismatch' }
} elseif ($m.sourceSha -ne (git -C $RepoRoot rev-parse HEAD).Trim()) {
  throw 'Source SHA mismatch'
}

$isPortable = ($null -ne $m.portableZip)
if (-not $m.installer -and -not $isPortable) { throw 'Release has neither installer nor portable ZIP' }
$records = @()
$requiredEntries = @('build-manifest.json')
if ($m.installer) {
  $installerName = Split-Path $m.installer.path -Leaf
  if ($installerName -ne "ClowderAI-Setup-$($m.version).exe") { throw 'Installer name/version mismatch' }
  $records += $m.installer
  $requiredEntries += $installerName
} else {
  Write-Host 'Pure portable build: installer is null (expected)'
}
if ($isPortable) {
  $portableName = Split-Path $m.portableZip.path -Leaf
  if ($portableName -ne "ClowderAI-$($m.version).zip") { throw 'Portable name/version mismatch' }
  $records += $m.portableZip
  $requiredEntries += $portableName
  foreach ($name in @('install-clowder.ps1', 'install-clowder.bat')) {
    if (-not (Test-Path -LiteralPath (Join-Path $ReleaseDir $name) -PathType Leaf)) { throw "Portable installer file is missing: $name" }
    $requiredEntries += $name
  }
} else {
  Write-Host 'EXE-only build: portableZip is null (expected)'
}

foreach ($record in $records) {
  $path = Join-Path $ReleaseDir (Split-Path $record.path -Leaf)
  if (-not (Test-Path -LiteralPath $path -PathType Leaf)) { throw "Artifact is missing: $($record.path)" }
  if ((Get-FileHash -LiteralPath $path -Algorithm SHA256).Hash.ToLowerInvariant() -ne $record.sha256) {
    throw "Artifact hash mismatch: $($record.path)"
  }
  if ((Get-Item -LiteralPath $path).Length -ne $record.sizeBytes) { throw "Artifact size mismatch: $($record.path)" }
}

$sumsPath = Join-Path $ReleaseDir 'SHA256SUMS.txt'
if (-not (Test-Path -LiteralPath $sumsPath -PathType Leaf)) { throw 'SHA256SUMS.txt is missing' }
$sumsBytes = [IO.File]::ReadAllBytes($sumsPath)
if ($sumsBytes.Length -ge 3 -and $sumsBytes[0] -eq 0xEF -and $sumsBytes[1] -eq 0xBB -and $sumsBytes[2] -eq 0xBF) {
  throw 'SHA256SUMS.txt must be UTF-8 without BOM'
}
$sums = @{}
foreach ($line in @([IO.File]::ReadAllLines($sumsPath, [Text.Encoding]::UTF8) | Where-Object { $_ -ne '' })) {
  if ($line -notmatch '^([0-9a-f]{64})  ([^\\/:]+)$') { throw "Non-standard SHA256SUMS.txt line: $line" }
  $fileName = $Matches[2]
  if ($sums.ContainsKey($fileName)) { throw "Duplicate SHA256SUMS.txt entry: $fileName" }
  $sums[$fileName] = $Matches[1]
  $filePath = Join-Path $ReleaseDir $fileName
  if (-not (Test-Path -LiteralPath $filePath -PathType Leaf)) { throw "SHA256SUMS.txt entry is missing: $fileName" }
  if ((Get-FileHash -LiteralPath $filePath -Algorithm SHA256).Hash.ToLowerInvariant() -ne $Matches[1]) {
    throw "SHA256SUMS.txt hash mismatch: $fileName"
  }
}
$expectedEntries = @($requiredEntries | Sort-Object -Unique)
$actualEntries = @($sums.Keys | Sort-Object -Unique)
if (Compare-Object $expectedEntries $actualEntries) {
  throw "SHA256SUMS.txt entry set mismatch: expected [$($expectedEntries -join ', ')], got [$($actualEntries -join ', ')]"
}

node (Join-Path $RepoRoot 'desktop\scripts\verify-bundled-feedback.mjs') (Join-Path $RepoRoot 'bundled\deploy\api') $m.feedbackVariant
if ($LASTEXITCODE -ne 0) { throw 'Bundled feedback mismatch' }
Write-Host "Release artifacts verified: $($m.version) (installer=$([bool]$m.installer), portableZip=$isPortable)"
```

预期恰好 8 个 Agent 和 7 个功能插件，反馈插件仅一个，无随包 RSI；安装包与便携 ZIP 共用校验后的 API 目录。纯便携构建的 `installer` 为 `null` 是合法的，不应为了通过核对而伪造 EXE；`-SkipPortableZip` 构建没有 ZIP 记录，不应伪造 ZIP；两者也不能同时跳过。`release-summary.json` 中的 `artifacts.portableInstaller` / `artifacts.portableLauncher` 应与同目录归档脚本的 SHA-256 一致。

## 4.1 可选的默认团队策略（部署侧）

默认团队（首启向导的前 3 只猫）可以读取一份**可选、只读、数据驱动**的策略，用来声明优先载体与模型优先级。公开仓不内置该策略；文件不存在、为空或 JSON 不合法时完全不启用，保持现有公开默认行为（多 harness 场景下的模板偏好与轮换均不变）。策略不是企业内部代号的白名单，所有模型名都来自运行时探测到的该载体可用模型列表。

文件位置约定（按优先级）：

1. 环境变量 `CLOWDER_TEAM_DEFAULTS_POLICY`：直接放 JSON 字符串（适合隔离构建或不便落文件的部署）。
2. 环境变量 `CLOWDER_TEAM_DEFAULTS_POLICY_FILE`：显式指定 JSON 文件路径。
3. 未设置环境变量时的可选只读文件：`<runtime-root>/bundled/team-defaults-policy.json`，其次 `<runtime-root>/packages/api/bundled/team-defaults-policy.json`（Windows 安装/便携布局中 runtime root 是安装根目录或 `CAT_CAFE_RUNTIME_ROOT`）。开发/内网部署可把本地文件放在仓库根的 `bundled/team-defaults-policy.json`；`build-desktop.ps1` 会在存在时把它复制进冻结的 API 包，`build-release.ps1` 的隔离构建也会把它带入临时 worktree，便于安装包和便携 ZIP 一起携带。

   **官方放置方式（按推荐顺序）**：
   - **推荐：未跟踪（untracked）放置**——`bundled/` 被 `.gitignore` 忽略，把策略 JSON 放在原仓库根即可；不要 `git add -f`，不要推公开仓。`build-release.ps1` 会把它复制进临时 worktree（策略内容作为构建输入随包携带，原工作区与公开历史都不含私有策略）。
   - **兼容：已跟踪（tracked）提交在 `intern-build` 分支**——构建封装器检测到冻结 ref 里已有该文件时直接使用已提交字节，不再用原工作区文件覆盖；若 `build-desktop.ps1` 对其做了规范化，仅允许 `bundled/team-defaults-policy.json` 单文件的 policy-only 漂移并记录日志，其它任意 tracked 改动仍 fail-closed。仍不建议把内网策略提交到公开分支。

   显式设置环境变量后不会回退读取另一个来源；显式来源缺失或非法时策略不启用。

策略 JSON 示例（全部使用中性合成名称）：

```json
{
  "preferredClient": "codeagent",
  "uniqueModels": true,
  "modelTiers": [
    { "endsWith": "CodeAgent" },
    { "startsWith": "Alpha-", "notEndsWith": "CodeAgent" },
    { "startsWith": "Beta-" }
  ],
  "fallbackExcludeContains": ["Legacy"]
}
```

规则：

- `preferredClient` 按 `clientId`（以及运行时公开身份字段）大小写不敏感匹配；命中且运行时探测可用时，首启默认 3 只猫全部优先使用该载体。若未指定或该载体不可用，但当前只有 1 个可用的 Agent harness 插件，也优先全部使用该唯一可用载体；其余情况回退既有模板偏好/轮换逻辑。
- `modelTiers` 按声明顺序匹配，所有字符串自动忽略首尾空白且大小写不敏感；支持 `startsWith`、`endsWith`、`contains` 及对应的 `notStartsWith`、`notEndsWith`、`notContains`，也可用 `preferContains`（字符串或字符串数组）指定同级优先项。同级命中多个时先看显式 `preferContains`，再取更长（更完整）的标识，仍相同则取运行时列表中的先后顺序。
- 依次为第 1、2、3 只猫分配：层级游标随猫递增，前一只命中某一级后下一只从下一级开始（该级有多个变体也不会饿死后续级别）；已分配的模型不重复使用。游标越过最后一级后，若仍有猫未分配，再回扫全部级别取未用命中；只有全部级别都无可用命中时才取剩余列表中第一个不包含 `fallbackExcludeContains` 任一词的模型，若仍没有则取第一个未用模型。运行时列表不足 3 个模型时缺省位置留空并沿用现有客户端默认，不报错。
- `uniqueModels` 默认 `true`；只有显式写 `false` 才允许不同猫复用同一模型。
- 策略只影响首启默认团队，不修改已有成员，也不修改已有用户的模型/载体选择。公共构建未放置该文件时行为与之前一致。

对应的中性策略文件示例（仅用于说明格式，不随公开仓发布）：

```json
{
  "preferredClient": "codeagent",
  "uniqueModels": true,
  "modelTiers": [
    { "endsWith": "CodeAgent" },
    { "startsWith": "Alpha-V4-Flash", "notEndsWith": "CodeAgent", "preferContains": "CloudB" },
    { "startsWith": "Beta-", "notContains": "Legacy" }
  ],
  "fallbackExcludeContains": ["Legacy"]
}
```

## 4.2 便携版安装与升级说明

纯便携发布（`build-release.ps1 -SkipInstaller`）的输出目录中同时包含以下文件，**必须把 ZIP、两个安装器脚本和校验清单保持在同一目录**：

```text
<release-out>\
  ClowderAI-<version>.zip
  install-clowder.ps1
  install-clowder.bat
  SHA256SUMS.txt
  build-manifest.json
  release-summary.json
```

### 安装（免管理员，无 `%TEMP%\is-*.tmp`）

1. 双击 `install-clowder.bat`；或在 PowerShell 中运行：

   ```powershell
   powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\install-clowder.ps1
   ```

2. 默认安装到 `%LOCALAPPDATA%\ClowderAI`（用户级、免管理员；用短路径减少 MAX_PATH 风险）。用户数据仍存放在 `%LOCALAPPDATA%\Clowder AI`，**与安装根完全解耦**：升级、换槽、`-Mode inplace` 和失败回滚都不会触碰用户数据。
3. 安装器默认 fail-closed：
   - ZIP 省略时按 `脚本目录 → 当前目录 → Downloads → Desktop` 查找 `ClowderAI-*.zip`；同目录存在 `SHA256SUMS.txt` 或 `build-manifest.json` 时优先选择清单记录的 ZIP 文件名。`-ZipPath`/`-ChecksumPath` 可显式指定。
   - 校验文件默认在 ZIP 同目录优先查找 `SHA256SUMS.txt`、`build-manifest.json`，其次在脚本所在目录查找。支持标准 `SHA256SUMS.txt`（`<64位hex>  <filename>`）与 `build-manifest.json`（`portableZip.sha256` + 文件名核对）。**找不到校验文件或哈希/文件名不符立即拒绝安装，目标目录零写入**；只有显式传 `-SkipChecksum` 才允许本地诊断跳过。
   - 解压前用 `ZipFile.OpenRead` 预检全部条目，拒绝绝对路径、含 `:` 的路径、`..` 路径穿越以及符号链接/重解析点条目；解压后强制校验核心载荷：`desktop-dist\Clowder AI.exe`、`desktop-dist\resources\app.asar`、`node\node.exe`、`.cat-cafe\redis\windows\redis-server.exe`、`packages\api\dist\index.desktop.js`、`packages\web`、`package.json`。
   - 优先用 `C:\Windows\System32\tar.exe` 流式解压到 `<Destination>\.install-<guid>\app`，仅当 `tar.exe` 不可用时回退 `Expand-Archive`（并提前校验 260 字符路径上限）。解压前读取 `HKLM:\SYSTEM\CurrentControlSet\Control\FileSystem\LongPathsEnabled`：未开启且 `($target.Length + 1 + $maxZipEntryLength) -ge 248` 时直接阻断，并提示改用更短路径（例如 `install-clowder.ps1 -Destination C:\ClowderAI`）。测试可用 `-LongPathsEnabledOverride 0|1` 注入该检查结果。
4. 静默停止旧版：安装前除 `current-installation.json` 记录的目录、既有桌面 `Clowder AI.lnk` 指向的安装根和目标目录本身外，默认还会发现正在运行的 `Clowder AI.exe` 所属安装根、`HKLM/HKCU` 卸载注册表中 `DisplayName` 匹配 `Clowder AI` 的 `InstallLocation`，以及命令行明确命中旧 Clowder 目录 `packages\api` / `packages\web` / `desktop-dist` 的 `node.exe` 残留。每个旧安装根复用其自带的 `scripts\stop-installed-desktop.ps1 -AppDir <oldRoot> -WaitSeconds 8`（旧目录缺少脚本时使用本次解压出的新脚本），先请求优雅退出，再进行有界的归属进程强停；仅停归属该安装目录的进程，绝不误杀无关用户的普通 `node`/`redis-server`。
   - 如果注册表显示仍存在与当前便携 `$Destination` 不同的旧 Inno 安装目录，控制台会提示并写入回执 `legacyInstallationsDetected` / `legacyInstallationNotice`：已停止旧版进程并更新桌面快捷方式，建议后续在系统设置中卸载旧版以免开始菜单出现重复入口。
   - **测试/隔离红线**：`-SkipSystemDiscovery` 关闭全系统扫描；此外显式传入 `-ShortcutDir`、`-StartMenuDir` 或 `-UserProfileRoot` 任一隔离参数时，安装器会自动只检查 `$Destination`、`current-installation.json` 与显式快捷方式目录，不扫描注册表、运行进程或命令行。自动化测试必须使用临时 `$Destination`/`$ShortcutDir`/`$StartMenuDir`/`$UserProfileRoot`，绝不触碰真实桌面、开始菜单、用户目录或真实 `%LOCALAPPDATA%\Clowder AI`。
5. 安装后初始化与 Inno `[Run]` 齐平：目标就位后，若 `packages\api\node_modules` 存在且 `scripts\node_modules` 不存在，则创建免管理员 NTFS 目录联接 `scripts\node_modules → packages\api\node_modules`；随后依次运行存在的 `scripts\post-install-offline.ps1 -AppDir <target>`（透传 `-UserProfileRoot`）、未传 `-SkipHooks` 时的 `-AgentHooksOnly` 阶段，以及 `scripts\generate-desktop-config.ps1 -AppDir <target> -InstallType 'portable'`。`post-install-offline.ps1` 只会把 `~/.claude/skills`、`~/.codex/skills`、`~/.gemini/skills`、`~/.kimi/skills` 中**由 Clowder 创建、目标以 `cat-cafe-skills` 结尾的 Junction/Symlink** 重绑到当前槽；用户自建的真实目录或指向其他目标的其他工具链接原封不动。
6. 未传 `-NoShortcut` 时创建/更新桌面 `Clowder AI.lnk` 与开始菜单 `Clowder AI\Clowder AI.lnk`：目标直接指向 `<target>\desktop-dist\Clowder AI.exe`，WorkingDirectory 为 `<target>`，图标为 `<target>\desktop\assets\icon.ico`。未传 `-NoLaunch` 时以干净环境启动（剥离 `ELECTRON_RUN_AS_NODE`、`CLAUDECODE`、`CODEX_THREAD_ID`、`CODEX_SESSION_ID`）。

### 版本槽与升级

- 默认 `-Mode slot` 安装到 `<Destination>\v<version>`。同版本、同 `archiveSha256` 且核心可执行载荷完整的现有槽会幂等复用，回执 `reused: true`，不改写槽内 `installation.json`；同版本号但 `archiveSha256` 不同（同版本新构建）自动落到 `<Destination>\v<version>-<archiveSha256前8位>`，互不覆盖；只有同哈希但槽不完整/无回执时才替换该槽。
- `-Mode inplace` 安装到 `<Destination>\current`：新树先解压到 `<Destination>\.install-<guid>\app`，旧 `current` 移到 `.prev-<guid>`，新树就位并完成初始化后再清理旧目录；切换或初始化失败会自动把旧 `current` 移回，失败的新树保留在 `.install-<guid>\failed-app` 供排查，并保留 `stagingPath` 回执。
- `<target>\installation.json` 记录 `schemaVersion: 1`、`version`、`zipName`、`archiveSha256`、`sourceSha`、`executableSha256`、`mode`、`installedAt`；`<Destination>\current-installation.json` 原子更新并额外记录 `directory`，下次升级据此找到旧槽。
- 升级步骤：把新发布目录中的 ZIP、`install-clowder.ps1`、`install-clowder.bat`、`SHA256SUMS.txt` 放在一起，双击 `install-clowder.bat`。安装器会停旧槽进程、安装到新槽（或 `current`）、更新快捷方式和 `current-installation.json`；旧版本槽及其文件保留，可按需手工回退。用户数据始终保留在 `%LOCALAPPDATA%\Clowder AI`。
- 便携安装默认禁用自动拉取公网 GitHub Releases 的 `Setup.exe`：`desktop-config.json` 的 `installType === 'portable'`（或 `CAT_CAFE_DISABLE_PUBLIC_AUTO_UPDATE=1`）时，`UpdateManager.startSchedule()` 跳过启动后和每日自动检查并写一条 dbg 日志；手动“检查更新”菜单/设置 API 保留。
- 成功/失败都会向 stdout 输出标准 JSON；传 `-ResultPath` 时写入 UTF-8 无 BOM JSON。失败时保留 `.install-<guid>` 暂存目录，成功时才清理；回执包含 `success`、`status`、`reused`、`directory`、`archiveSha256`、`legacyInstallationsDetected` 等字段。

常用隔离/诊断参数：`-NoLaunch`（不自动启动）、`-NoShortcut`（不创建快捷方式）、`-SkipHooks`（不运行 Agent Hooks 阶段）、`-SkipChecksum`（仅本地诊断）、`-SkipSystemDiscovery`（仅本地隔离）、`-ShortcutDir`/`-StartMenuDir`/`-UserProfileRoot`（测试隔离）。`install-clowder.bat` 适配带空格、中文或括号的目录；PowerShell 被 AllSigned/ConstrainedLanguage GPO 拦截时会打印手工解压 ZIP 到 `C:\ClowderAI` 并运行目录内 `start.bat` 的兜底说明。

## 5. 排错速查

| 现象 | 处理 |
| --- | --- |
| `Release packaging requires a clean checkout` | 提交后重跑，或使用第 3 节的隔离构建入口；不要为正式包加 `-AllowDirtyInputs`。 |
| `pnpm <x> does not match locked pnpm` | 确认 `-OfflineCacheDir` 中有 `pnpm-<packageManager 版本>.tgz`，或先运行备料脚本。不会改写全局 pnpm。 |
| 全局 pnpm 是可用的但不读取 overrides | 直接使用离线缓存；脚本会检测版本不一致并只在构建进程内切换到锁定版本。 |
| Electron/Redis 哈希或大小不符 | 重新运行 `prepare-offline-cache.ps1`，不要手工改 `checksums.json` 或 `runtime-middleware.json` 绕过。 |
| `winCodeSign` 目录或 marker 校验失败 | 删除该缓存目录后重跑备料脚本；不要把受控目录里来源不明的目录手工复制进来。 |
| `-PreflightOnly` 有 FAIL | 按每个 FAIL 行修复后重跑；所有检查会一次列出，不需要逐项试跑完整构建。 |
| Web 构建身份不匹配或源文件在构建中变化 | 用干净提交重跑；`packages/web/tsconfig.json` 已包含 staging 类型目录，不需要也不应该为构建手工改它。 |
| `dist/build-manifest.json` 缺失/为空 | 正式包禁止 `-NoManifest`；修复错误后完整重跑。 |
| `-SkipInstaller` 和 `-SkipPortableZip` 同时传入 | 这是 fail-closed 的非法组合；当前主推用 `-SkipInstaller`（纯便携），仅签名环境才用 `-SkipPortableZip`（仅 EXE）。 |
| 纯便携构建在体检时报 Inno Setup/`ChineseSimplified.isl` FAIL | 确认调用的是 `build-release.ps1 -SkipInstaller` 或 `build-desktop.ps1 -SkipInstaller`（包括 `-PreflightOnly`）；未传 `-SkipInstaller` 的默认双产出/仅 EXE 仍强校验 Inno。 |
| 便携构建核对失败或 `portableZip`/`installer` 被跳过 | 纯便携要求 `installer == null` 且 `portableZip != null`；`-SkipPortableZip` 要求 `portableZip == null`；不能两者都跳过。旧只有 `dist` 的直接构建不等于 `build-release` 的完整发布输出，正式发布请走隔离构建并核对 `SHA256SUMS.txt`。 |
| 安装时报 `SHA-256 checksum mismatch` 或找不到校验文件 | 这是默认 fail-closed 行为：把 `SHA256SUMS.txt`（或 `build-manifest.json`）与 ZIP 放在同一目录，或显式传 `-ChecksumPath`；只有本地诊断才可显式 `-SkipChecksum`，不要用它发布。 |
| 安装时报 `Long path preflight failed` | 机器未启用 `LongPathsEnabled` 且投影路径接近 MAX_PATH；改用更短的 `-Destination C:\ClowderAI`（或确认已开启系统长路径）。`-LongPathsEnabledOverride`/`-ForceLongPathsDisabled` 是测试注入，不要用于正式安装。 |
| 升级时旧进程仍在或解锁失败 | 默认会停 `current-installation.json`、旧桌面快捷方式、运行中的 `Clowder AI.exe`、卸载注册表 `InstallLocation` 及命令行命中旧目录的残留 `node.exe`；确认未传 `-SkipSystemDiscovery` 或仅用于测试的隔离参数。旧 Inno 目录仍在时按控制台/回执提醒在“应用和功能”中卸载旧版，避免开始菜单重复入口。 |
| 便携版不再自动弹更新，或手动检查仍可用 | 这是预期：`installType === 'portable'` 或 `CAT_CAFE_DISABLE_PUBLIC_AUTO_UPDATE=1` 时只跳过自动公网检查；通过菜单/设置手动检查更新仍保留。 |
| 双击 `.bat` 时提示 PowerShell 被策略拦截 | 按屏幕上的中文兜底提示，右键解压同目录 `ClowderAI-*.zip` 到 `D:\ClowderAI`（或 `C:\ClowderAI`），再双击目录内 `start.bat`。也可联系管理员放行已签名脚本策略。 |

Inno 覆盖安装时，旧 Clowder AI / Node / Redis 进程仍由 `PrepareToInstall` 自动处理：先用原始用户令牌发送优雅退出，再由提权安装程序清扫规范路径位于 `{app}\` 下的残留进程。`CloseApplications=no` 会关闭 Inno Restart Manager 的二次确认页；不要改为手工结束其他路径下的进程。便携安装不使用 Inno，由 `install-clowder.ps1` 的 `stop-installed-desktop.ps1` 链路按旧安装根有界停服（见第 4.2 节）。
