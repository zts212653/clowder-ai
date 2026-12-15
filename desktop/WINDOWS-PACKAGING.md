# Windows 正式打包指南

本文件说明 Clowder AI Windows 安装包的标准构建、仅 EXE 构建、离线备料和隔离构建入口。`build-desktop.ps1` 同时支持 Windows PowerShell 5.1（`powershell.exe`）和 PowerShell 7+（`pwsh`）；正式出包推荐直接用 5.1 验证过的路径。

## 1. 标准构建

在仓库根目录运行：

```powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\desktop\scripts\build-desktop.ps1
```

也可以使用包装器，或切换到 PowerShell 7：

```powershell
.\desktop\build-windows.cmd
pwsh -NoProfile -ExecutionPolicy Bypass -File .\desktop\scripts\build-desktop.ps1
```

完整流水线会依次构建 Web/API、冻结运行时依赖、校验并打包便携 Node.js/Redis、构建 Electron 壳、编译 Inno 安装包、生成便携 ZIP 和 `dist/build-manifest.json`。正式发布版本仍由 `CATCAFE_VERSION` 覆盖，否则取 `desktop/package.json` 的 `version`。

正式包仍要求干净的受版本控制输入。`-AllowDirtyInputs` 只用于本地诊断，生成的包不可发布；`-SkipWebBuild`、`-SkipBundleDeps`、`-SkipElectronBuild`、`-NoManifest` 也仅用于诊断，不得用于正式发布。这些既有门禁没有放宽。

只打安装版 EXE、不生成便携 ZIP：

```powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\desktop\scripts\build-desktop.ps1 -SkipPortableZip
```

此时 `dist/build-manifest.json` 中 `portableZip` 必须为 `null`，`installer` 仍必须是带大小与 SHA-256 的完整记录。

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
  -OfflineCacheDir <offline-cache> -PreflightOnly

powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\desktop\scripts\build-desktop.ps1 `
  -OfflineCacheDir <offline-cache>
```

也可以用 `$env:CLOWDER_OFFLINE_CACHE`。旧的 `-MiddlewareCacheDir` / `$env:CLOWDER_MIDDLEWARE_CACHE` 继续有效，并且可以作为平铺离线目录使用；同时存在时，显式 `-MiddlewareCacheDir` 优先决定 Redis 归档位置，其余资产仍从 `-OfflineCacheDir` 提供。

`-PreflightOnly` 不会启动编译，逐项输出 PASS/FAIL，并以 0/1 退出码结束。检查项为：Node.js >= 24、锁定 pnpm 与离线归档、Inno Setup 与 `ChineseSimplified.isl`、`tar.exe`、Redis/Electron/winCodeSign/Node.js 离线资产及哈希、工作缓存目录写入自测、剩余磁盘空间（至少 5 GB）。缺项会一次列全。

构建脚本会自动处理以下事项，无需手工准备缓存目录：

- 当前 `pnpm --version` 与根 `packageManager` 不一致时，把离线 `pnpm-<version>.tgz` 解到 `<offline-cache>\_tools\pnpm-<version>`（不可写时退回 `%LOCALAPPDATA%\clowder-build-tools`），只前置当前进程的 `PATH`；不调用 `corepack`，不写全局安装，不改机器/用户环境变量。
- 校验 Electron 归档并计算 `@electron/get` 缓存键，播种到 `<offline-cache>\_work\electron-cache\<key>\electron-v<version>-win32-x64.zip`，设置进程级 `electron_config_cache`。
- 未显式设置 `ELECTRON_BUILDER_CACHE` 时使用 `<offline-cache>\_work\electron-builder`；默认缓存不可写且没有离线目录时退回普通可写目录。经过校验的 `winCodeSign-2.6.0\` 会直接复制复用，不再运行 `7za` 解压。若当前缓存位置上的 `rcedit-x64.exe` 实测无法提交 EXE 资源修改（例如受限 ACL），且没有显式设置 `ELECTRON_BUILDER_CACHE`，构建会退回 `%LOCALAPPDATA%\clowder-build-tools\electron-builder` 并从离线目录复制同一套已校验工具。
- Node.js 24+ 且调用方没有显式 CA 参数时，将 `--use-system-ca` 追加到子进程 `NODE_OPTIONS`，不关闭 TLS 校验。已设置的 `NODE_EXTRA_CA_CERTS` 或 `--use-system-ca` / `--use-bundled-ca` / `--use-openssl-ca` 会被保留。

Redis 门禁仍然是强制的：归档大小/SHA-256 必须匹配锁定清单，解压后的 `redis-server.exe` 还会再次校验并以临时实例做 `PING`/`CONFIG GET save` 冒烟。

## 3. 隔离构建入口

如果原工作区不干净、外层目录不是 Git 仓库，或担心同步进程在构建期间切分支/推进，用 `desktop/scripts/build-release.ps1`：

```powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\desktop\scripts\build-release.ps1 `
  -Ref HEAD `
  -OfflineCacheDir <offline-cache> `
  -FeedbackVariant intern `
  -SkipPortableZip `
  -OutDir <release-out>
```

执行流程：

1. 从 `-HostRepoDir`（默认是脚本所在目录）通过 `git rev-parse --show-toplevel` 找真实 Host 仓库根；`-Ref` 默认 `HEAD`，立即解析并冻结为 40 位 commit SHA。
2. 在仓库外的临时目录创建**无分支的 detached worktree**，不读取原目录脏文件，也不受原工作区分支切换影响。原工作区不会被切换、清理或重置。
3. 可选 `-CherryPick <sha1,sha2>` 把本地适配提交叠到该临时 worktree（原提交 SHA 写入摘要）；这些提交只存在于临时 worktree 中，没有 upstream，不会自动推送，构建结束随 worktree 清理。
4. 在临时 worktree 根目录用 `powershell.exe` 调用 `build-desktop.ps1`，不暴露诊断绕过开关。构建前后都校验临时 worktree 的 `HEAD` 未漂移，并确认受版本控制的文件（包括 `packages/web/tsconfig.json`）构建后仍无改动。完整日志保存到 `<OutDir>\logs\build.log` 或 `preflight.log`。
5. 核对 `build-manifest.json` 的 `sourceSha`、`feedbackVariant`、`diagnosticOnly=false`、`installer` 文件大小/SHA-256；`-SkipPortableZip` 时要求 `portableZip == null`，否则核对 ZIP。再运行 `verify-bundled-feedback.mjs`。
6. 把安装包（及可选 ZIP）、`build-manifest.json`、`release-summary.json` 原子归档到 `-OutDir`，再次核对归档哈希，然后安全移除临时 worktree。

`release-summary.json` 的顶层字段 `upstreamBase` 和 `cherryPickedCommits` 记录冻结的基线与实际叠入的本地适配提交 SHA；`finalSourceSha` 是临时 worktree 构建时的 HEAD（如有 cherry-pick，会是叠入后的新提交 SHA），应与 `build-manifest.json` 的 `sourceSha` 一致。摘要不记录本机绝对路径。

其他开关：`-PreflightOnly` 在临时 worktree 中只运行体检并生成 `preflight-summary.json`；`-KeepWorktree` 保留临时 worktree 供排查（路径打印到控制台，常规构建不会保留）。`-OutDir` 必须在 Host 仓库之外，省略时默认写到仓库目录旁的 `clowder-release-out`。不提供、也不会自动执行 `git push`。

## 4. 产物核对

正式构建的产物是安装包、`dist/build-manifest.json`，以及（未传 `-SkipPortableZip` 时）便携 ZIP。下面的片段可在仓库根目录核对（安装已发生时，再按原指南核对注册表和安装后配置）：

```powershell
$ErrorActionPreference = 'Stop'
$m = Get-Content .\dist\build-manifest.json -Raw -Encoding UTF8 | ConvertFrom-Json
if ($m.feedbackVariant -notin @('public', 'intern') -or $m.diagnosticOnly) { throw 'Unexpected build identity' }
if ($m.sourceSha -ne (git rev-parse HEAD).Trim()) { throw 'Source SHA mismatch' }
if (-not $m.installer) { throw 'Installer record is missing' }
$records = @($m.installer)
if ($m.portableZip) { $records += $m.portableZip }
foreach ($record in $records) {
  $path = Join-Path (Get-Location) $record.path
  if ((Get-FileHash -LiteralPath $path -Algorithm SHA256).Hash.ToLowerInvariant() -ne $record.sha256) {
    throw "Artifact hash mismatch: $($record.path)"
  }
  if ((Get-Item -LiteralPath $path).Length -ne $record.sizeBytes) { throw "Artifact size mismatch: $($record.path)" }
}
if ((Split-Path $m.installer.path -Leaf) -ne "ClowderAI-Setup-$($m.version).exe") { throw 'Installer name/version mismatch' }
if ($m.portableZip -and (Split-Path $m.portableZip.path -Leaf) -ne "ClowderAI-$($m.version).zip") { throw 'Portable name/version mismatch' }

node .\desktop\scripts\verify-bundled-feedback.mjs .\bundled\deploy\api $m.feedbackVariant
if ($LASTEXITCODE -ne 0) { throw 'Bundled feedback mismatch' }
Write-Host "Release artifacts verified: $($m.version)"
```

预期恰好 8 个 Agent 和 7 个功能插件，反馈插件仅一个，无随包 RSI；安装包与便携 ZIP 共用校验后的 API 目录。`-SkipPortableZip` 构建没有 ZIP 记录，不应为了通过核对而填写或伪造 ZIP。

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
| 便携 ZIP 被跳过时核对失败 | 这是 `-SkipPortableZip` 的预期结果：`portableZip` 必须为 `null`，只需核对安装包和反馈部署。 |

覆盖安装时，旧 Clowder AI / Node / Redis 进程由 `PrepareToInstall` 自动处理：先用原始用户令牌发送优雅退出，再由提权安装程序清扫规范路径位于 `{app}\` 下的残留进程。`CloseApplications=no` 会关闭 Inno Restart Manager 的二次确认页；不要改为手工结束其他路径下的进程。
