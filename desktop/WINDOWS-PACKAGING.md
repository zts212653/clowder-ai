# Windows 一键打包

在干净的 Host 仓库根目录运行。每次构建同时生成安装 EXE、便携 ZIP 和一份清单。两种变体使用相同文件名，切换前请将上一版的三个文件一起留存到独立目录。切勿在需要保留旧安装包的输出目录中单独运行 ISCC，即使使用 `/O-`，同名文件也可能被删除。

## 准备构建机

- Windows x64，Git、PowerShell 7、系统 `tar.exe`、Node.js 24 与 npm、仓库指定的 pnpm 9.15.4。使用 Windows PowerShell 5.1 时可将下面的 `pwsh` 换成 `powershell.exe`。
- 安装 Inno Setup（已用 7 编译），确认语言目录包含 `ChineseSimplified.isl`。需要本机编译原生依赖时，请预先准备 Python 和 Visual Studio C++ 构建工具。
- 首次构建要能通过受信任的网络或缓存取得锁定的依赖、Electron、Windows 构建工具、便携 Node.js 与 Redis。脚本通过 `pnpm install --frozen-lockfile` 和桌面目录下的 `npm ci` 安装依赖，检查便携 Node.js 与构建机的主版本一致。
- Host 已跟踪插件归档。直接构建此版本无需先全量构建插件仓库。保持发布输入干净，切换变体请完整重建，不带 `-SkipWebBuild` 或 `-SkipBundleDeps`。复用产物时脚本也会校验变体和源码版本。

## 选择一个命令

公开版默认只带 `official.feedback`。

```powershell
pwsh -NoProfile -ExecutionPolicy Bypass -File .\desktop\scripts\build-desktop.ps1 -FeedbackVariant public
```

内网版以 `official.feedback-intern` 替换公开版反馈，提供 CodeHub 建议单入口。

```powershell
pwsh -NoProfile -ExecutionPolicy Bypass -File .\desktop\scripts\build-desktop.ps1 -FeedbackVariant intern
```

不传参数时使用 `public`。打包脚本把所选值传给子进程的 `CLOWDER_FEEDBACK_VARIANT`，完成 Web/API 构建与冻结导出后恢复原值。只构建 Web/API 时，在同一 PowerShell 会话中先设置 `$env:CLOWDER_FEEDBACK_VARIANT='intern'` 或 `'public'` 再运行原构建命令。

## 核对产物

版本号来自 `desktop/package.json` 或构建时的 `CATCAFE_VERSION`。核对 `dist/ClowderAI-Setup-<版本>.exe`、`dist/ClowderAI-<版本>.zip` 和 `dist/build-manifest.json`。按实际目标设置第一行。

```powershell
$variant = 'intern'
$m = Get-Content .\dist\build-manifest.json -Raw -Encoding UTF8 | ConvertFrom-Json
if ($m.feedbackVariant -ne $variant -or $m.diagnosticOnly -or $m.sourceSha -ne (git rev-parse HEAD)) { throw 'Unexpected build' }
foreach ($file in @($m.installer, $m.portableZip)) {
    if (!$file -or (Get-FileHash -LiteralPath $file.path -Algorithm SHA256).Hash -ne $file.sha256) { throw 'Artifact mismatch' }
}
node .\desktop\scripts\verify-bundled-feedback.mjs .\bundled\deploy\api $variant
if ($LASTEXITCODE) { throw 'Plugin mismatch' }
```

预期恰好 8 个 Agent 和 7 个功能插件，反馈插件仅一个，无随包 RSI。安装器的 `deploy-api.tar.gz` 和便携 ZIP 共用校验后的 API 目录。解压后也可将校验命令的目录换成对应的 `packages\api`。已有用户单独安装的插件不计入随包数量。

## 安装目录

| 场景 | 预期行为 |
| --- | --- |
| 新装且 D 盘是可访问的本地固定磁盘 | 默认 `D:\ClowderAI`，可在向导修改 |
| 新装且 D 盘不存在、不可访问或是移动盘、网络盘、光驱 | 回退到 `{autopf}\ClowderAI`，通常为系统盘的 Program Files 目录 |
| 已安装且原目录存在 | `UsePreviousAppDir=yes` 沿用原目录，跳过选择页，准备页显示保留的路径 |

便携包解压到新目录后运行 `start.bat`，不经过安装向导。
