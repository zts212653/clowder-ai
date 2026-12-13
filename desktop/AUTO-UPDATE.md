# Windows 客户端自动更新

## 首次接入

先用包含本次 Desktop、API 和 Web 改动的安装包升级一次桌面壳。旧壳没有私有 IPC、快轨启动器和重启快照，单独装插件无法补齐。正式使用前，在一台隔离的 Windows 安装版上完成一次快轨成功、一次回滚和一次全量安装。便携版和开发版不授予这两种安装能力。

1. 在插件仓根目录执行下列命令。安装依赖后，包内测试会验证声明和入口。
2. 在客户端的插件管理页选择「离线安装」，选取生成的 `.tgz`，核对摘要、名称「客户端更新」和版本，确认安装并启用。使用本地归档或已审核的目录制品，不用开发目录。此版本按本地归档交付，未预装或发布到官方目录。
3. 保存配置后用托盘「检查更新」做首次检查。系统全局自动检查默认在启动时及每 24 小时运行一次。插件 `autoCheck=false` 关闭插件的自动检查，手动入口仍可用。全局关闭时也不会定时检查。未安装或未启用提供方时，保留原有桌面更新路径与 PDL default。

```powershell
corepack pnpm@9.15.4 --filter @clowder-ai/client-updater build
corepack pnpm@9.15.4 --filter @clowder-ai/client-updater test
Push-Location packages/client-updater
npm pack
Get-FileHash .\clowder-ai-client-updater-0.1.0-alpha.1.tgz -Algorithm SHA256
Pop-Location
```

检查中或没有更新时不弹窗。默认 `autoDownload=true`，底部显示「正在更新 v1.15.1 · 48%」。关闭自动下载时先显示「立即下载」。校验完成后点一次「立即重启更新」。自动检查遇到不可达的源时保持静默。手动检查失败会提示检查配置或重试。安装失败时可重试或打开下载目录查看日志。重启会中断正在运行的服务，建议先保存未落盘的外部编辑。

## 选择更新源

| 配置项 | 公开 GitHub | 内网静态源 |
| --- | --- | --- |
| `source` | `github-releases`（默认） | `generic-manifest` |
| 仓库 | `owner=zts212653`、`repo=clowder-ai`、`githubBase=https://api.github.com` | 填写 `manifestUrl=https://updates.example.com/windows/update-manifest.json` |
| 凭据 | 可选 `githubToken`，只用于 GitHub API 列表 | 可选密钥项 `headers`，填写 JSON 对象，如 `{"Authorization":"Bearer <token>"}` |
| `channel` | 默认 `stable`，可选 `beta` | 同左 |
| `allowInsecureOrigin` | 留空 | HTTPS 留空。仅受控测试可显式填写单个 HTTP 回环或 RFC 1918 地址与端口 |

切内网只需在插件设置中改 `source` 和 `manifestUrl`，按需配置密钥，保存后手动检查。不要把密钥写入 URL、清单、发布脚本或版本说明。内网清单使用不含查询串、片段和账号的绝对 URL，文件与清单同源，凭据通过 HTTPS 发送给该源。明文局域网地址拒绝凭据。回环测试可使用临时假凭据。为避免跨源泄露，不能借重定向把自定义请求头发给其他服务器。切源、停用或替换插件会使之前的更新授权失效。

GitHub 适配器读取 `GET /repos/{owner}/{repo}/releases?per_page=10`，按语义版本选择含清单的最高适用标签，跳过草稿。稳定通道拒绝预发行标记和预发行版本，测试通道也可接收稳定版。清单和文件使用同一 Release 的公开下载链接。自建兼容服务的 API 基址可含 `/api/v3`，文件路径仍须符合 `/{owner}/{repo}/releases/download/v{version}/{assetName}`。GitHub 令牌不会转发给文件服务器，需鉴权下载时使用同源静态清单方案。

## 生成发布文件

以下版本号只是配对示例。假定已装壳为 `1.15.0`，待发布的完整安装包与运行时均为 `1.15.1`。在 Host 仓干净的发布提交上，先按既有 Windows 流程设置发布版本并构建。必须确认实际 EXE 版本与 `--version` 一致。只有 API、Web、MCP 和它们的运行依赖能走快轨。Electron、Node、Redis、安装脚本、壳内资源或不兼容的配置和存储迁移有变化时，只发布全量轨。确认快轨所做的持久化变更仍可由旧版读取。

```powershell
.\desktop\scripts\build-desktop.ps1 -SkipPortableZip
if ($LASTEXITCODE) { throw "Windows build failed" }
$version = '1.15.1'
$shellVersion = '1.15.0'
$out = "dist/client-update-$version"
$base = "https://github.com/zts212653/clowder-ai/releases/download/v$version/"
node desktop/scripts/create-client-update.mjs `
  --version $version --channel stable --platform win32 --arch x64 `
  --runtime-dir bundled/deploy --min-shell $shellVersion --max-shell $shellVersion `
  --installer "dist/ClowderAI-Setup-$version.exe" --copy-installer `
  --base-url $base --out-dir $out --release-notes "客户端运行时更新"
if ($LASTEXITCODE) { throw "Release preparation failed" }
Get-ChildItem -LiteralPath $out -File | Get-FileHash -Algorithm SHA256
```

- 仅发全量时去掉整行 `--runtime-dir`、`--min-shell` 和 `--max-shell`。每次使用新的输出目录，已有文件不会被覆盖。发布目录应位于输入运行时之外。
- `bundled/deploy` 使用既有 Windows 冻结产物。脚本核对 `frozen-install.json` 与四个 `.runtime-lock.json` 的锁摘要、API/Web 的同一提交标记和桌面入口。只打包 `api`、`web`、`mcp-server` 和 `dependencies`，映射为 `packages/{api,web,mcp-server}` 和 `node_modules`。不打入冻结工作区路径、用户目录、安装壳及配置。准备时需要额外的临时复制空间。
- 也接受已物化的安装布局，包含上述三个 `packages` 子目录及其实际运行依赖。不要使用源码树或带链接的开发依赖。该布局由发布人负责确认构建来源和依赖闭包。
- 清单最多 512 KiB，时间使用 ISO 8601。可用 `--release-notes-file` 读取 UTF-8 说明。指定壳版本范围时两端都包含，优先锁定经过验证的版本。版本必须高于当前运行时。稳定版不能带预发行后缀。

## 发布与镜像

GitHub 使用 `v1.15.1` 这类标签。以下命令只用于有发布权限的发布人，先创建草稿并核验附件，确认签名、版本、摘要及下载地址后再发布。测试版要同时使用 `--channel beta` 和 GitHub 预发布标记。

```powershell
$files = (Get-ChildItem -LiteralPath $out -File).FullName
gh release create "v$version" @files --repo zts212653/clowder-ai --draft --title "v$version" --generate-notes
```

内网镜像使用同一生成命令，把 `$base` 改为版本化文件目录，如 `https://updates.example.com/windows/1.15.1/`，并改用另一空输出目录。先上传文件并核对可下载性，再原子替换固定地址 `/windows/update-manifest.json`，避免客户端过早读取清单。清单禁用长缓存。保留上一版供回退。SHA-256 用于校验收到的文件，来源信任依靠受控 HTTPS、发布权限和已确认的源配置。

### 双轨清单

以下只展示结构。真实文件大小和 64 位十六进制摘要由脚本从最终文件生成。平台键为 `平台-架构`，如 `win32-x64`。每个目标平台必须保留有效完整安装包，Windows 安装版缺少同源全量修复包时不会启用快轨。

```json
{
  "version": "1.15.1",
  "publishedAt": "2026-12-14T08:00:00Z",
  "releaseNotes": "客户端运行时更新",
  "channel": "stable",
  "fastRuntime": {
    "win32-x64": {
      "minShellVersion": "1.15.0",
      "maxShellVersion": "1.15.0",
      "url": "https://updates.example.com/windows/1.15.1/runtime.tar.gz",
      "sha256": "<由脚本计算>",
      "size": 123456,
      "assetName": "runtime.tar.gz",
      "entry": "packages/api/dist/index.js"
    }
  },
  "fullInstaller": {
    "win32-x64": {
      "url": "https://updates.example.com/windows/1.15.1/ClowderAI-Setup-1.15.1.exe",
      "sha256": "<由脚本计算>",
      "size": 234567,
      "assetName": "ClowderAI-Setup-1.15.1.exe"
    }
  }
}
```

## 执行边界与恢复

- 插件在功能资源里声明 `host-capability: client-updates`，只通过 `clientUpdates.check` 提议更新和 `clientUpdates.present` 生成短文案。API 用私有父子进程 IPC 识别唯一启用的归档提供方，绑定实例、摘要、激活信号、版本修订和所有者配置。浏览器和插件都不能提供本地安装路径或命令。
- Desktop 的 `clientInfo` 报告当前壳版本、活动运行时、平台、安装类型、可用能力和隔离版本。`downloadAndStage` 独立读取授权清单，核对版本、平台、资产、来源、SHA-256 和字节数，支持 ETag 断点续传。缺少可用快轨、壳不兼容、版本已隔离或快轨准备失败时，只能选用同一清单独立绑定的全量目标。
- `applyAndRestart` 在停服前再次验真、保存快照和待确认结果。确认服务停止后再校验文件。快轨只替换活动指针并重启桌面，全量走已验真的 Inno 安装器 `/SILENT`。安装成功后 Inno 以原用户身份启动客户端。校验失败不会启动被改写的程序。
- 用户数据目录下的 `runtime-slots/active-runtime.json` 记录当前槽、前一槽、版本、`pendingTrial`、摘要、`failedVersions` 和回滚原因。首次 A 指向只读原安装，第一次更新解压到 `slot-b`，之后交替使用 `slot-a` 和 `slot-b`。后台工作线程拒绝路径越界、链接、重复条目和超限归档。试运行在 30 秒内同时确认首屏以及本次 API 实例的 `/health`，否则回滚并重启。试运行进程中断时下次启动回退。更换壳版本后使用新安装基线。
- `restart-resume.json` 位于同一用户数据目录，启动成功后一次性领取并删除，超过 15 分钟丢弃。恢复会话、视图、阅读锚点、工作台标签、文字和引用草稿。显式打开的其他会话与已有草稿优先。快照最多 256 KiB，文字最多 2 万字符，工作台最多 20 个标签。队列仅保留数量作提示，实际状态由已有服务同步，不重复发送请求。未上传文件和运行中的进程不随快照迁移。
- `getLastUpgradeResult` 消费 `updates/upgrade-result.json`。问题排查可用「打开文件夹」检查 `updates/upgrade.log` 和全量安装的 `install.log`。不要手改槽指针或直接执行下载目录中的文件。坏版本改发更高版本，或通过已校验的全量轨修复。

## 离线回归

在两个仓安装各自锁定的依赖，构建 Host API、Web 和插件，执行下面的命令。最后一项只监听测试自有的回环随机端口，传入上面打出的归档绝对路径。测试通过真实本地归档准入、生命周期、插件 Worker、私有 IPC、HTTP 下载、解压和试运行探针，替代 Electron 窗口、系统安装进程与生产服务负载。

```powershell
pnpm check:host-kernel-guards
pnpm check:no-plugin-id-in-host
node --test "desktop/*update*.test.js" desktop/create-client-update.test.mjs desktop/restart-resume.test.js desktop/runtime-slots.test.js desktop/runtime-trial.test.js
node desktop/scripts/test-client-update.mjs $pluginArchive
```

实机验收时记录从点击到会话恢复的耗时，确认 API、Web、MCP 均从活动槽加载，坏 B 回到 A 后能继续使用。离线的小型夹具耗时不能推算生产安装包的升级时长。
