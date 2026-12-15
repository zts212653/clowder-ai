# Windows 构建产物只读预演

`scripts/windows-release-artifact-plan.ps1` 检查显式列出的当前、回退和候选安装器。输入使用公开的 Windows 构建输出。每个独立构建根目录保留 `dist/build-manifest.json` 与清单记录的 `dist/ClowderAI-Setup-<version>.exe`。可用 `desktop/scripts/build-desktop.ps1` 生成这两个文件。

> 范围说明：该工具只面向已配置代码签名、仍需要 EXE 安装器的专项产物核对。当前企业受限终端 / 无商业签名环境的 Windows 主推路径是 `build-release.ps1 -SkipInstaller` 纯便携发布（便携 ZIP + `install-clowder.ps1`/`.bat` + `SHA256SUMS.txt`，`installer` 为 `null`），详见 [desktop/WINDOWS-PACKAGING.md](../../desktop/WINDOWS-PACKAGING.md)。

使用 PowerShell 7 运行。计划里的 `manifest` 可以是绝对路径，也可以相对于计划文件所在目录。为每一项填入预期的 40 位源提交和版本。

```json
{
  "schemaVersion": 1,
  "current": {
    "manifest": "current/dist/build-manifest.json",
    "revision": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    "version": "1.14.2"
  },
  "rollback": {
    "manifest": "rollback/dist/build-manifest.json",
    "revision": "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
    "version": "1.14.1"
  },
  "candidates": [
    {
      "manifest": "older/dist/build-manifest.json",
      "revision": "cccccccccccccccccccccccccccccccccccccccc",
      "version": "1.14.0"
    }
  ]
}
```

```powershell
pwsh -NoProfile -File ./scripts/windows-release-artifact-plan.ps1 -PlanPath ./plan.json
```

输出 JSON。每个通过验证的文件都有完整路径、版本、源提交、大小和实际匹配的 SHA-256。工具同时核对 API 和 Web 构建戳。两个受保护安装器均通过且与候选不同后，候选的 `decision` 为 `review`，供人工复核。缺少回退文件、仅有成功标记、版本或摘要不符时，候选为 `retain`。预演全程只读，公共 Windows 构建流程依旧使用原有空间策略。

任何贡献者都可在无需打包或访问部署实例的情况下运行合成样例。夹具在指定临时目录下生成三个标准布局，使用文本文件模拟安装器。预期完整证据得到 `review`，缺失或错配证据得到 `retain`，各次预演前后文件清单及摘要保持一致。

```powershell
pwsh -NoProfile -File ./scripts/windows-release-artifact-plan.test.ps1 -ScratchRoot $env:TEMP
```
