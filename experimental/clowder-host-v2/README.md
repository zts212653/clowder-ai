# Clowder Host V2 · M3.2 与 M3.3 孵化快照

**当前 M3.3 未通过验收（NO-GO）。** 本目录用于 [#2286](https://github.com/zts212653/clowder-ai/issues/2286) 的分阶段存档和架构审阅。M3.2 已通过阶段门禁，M3.3 仍有原文复述、三人讨论首次邀请和导出预览问题。暂不请求合入或切流。

本目录有独立的 npm 锁文件，不接入根工作区的安装、构建、打包或启动链。

- [M3.2 与 M3.3 实测及未通过项](docs/M33-STATUS.md)
- [M3.1 历史验收摘要](docs/M31-ACCEPTANCE-SUMMARY.md)
- [最小契约](CONTRACT.md)说明身份、命令、事件和插件边界。
- [验收方法](ACCEPTANCE.md)区分可直接复跑的检查和需要外部输入的实机试验。

## 从干净检出验证

需要 Node.js 24.16.0 或更高版本、npm 和 PowerShell 7。用项目内的临时目录隔离测试与缓存。以下命令在仓库根目录起步，不需要业务插件、客户端登录或 Redis。

```powershell
Set-Location experimental/clowder-host-v2
. ./env.ps1
npm ci --ignore-scripts --no-fund --no-audit
npm run guard
npm test
node scripts/m31-assets.mjs
node scripts/m31-metrics.mjs
npm run build
```

`npm test` 只执行 `test/*.test.mjs`。构建会复制当前 Node 可执行文件并从副本加载 `node:sqlite`，核对 SQLite 版本与 ABI。目标目录必须为空。无归档时三组插件检查按条件跳过。Windows 打包路径是本阶段验证过的路径。检查生成的本地文件受本目录的忽略规则保护。

## 可选的本机空实例

在上一步的 PowerShell 会话中选一对连续、空闲的非特权回环端口，输入前一个。应用与管理监听仅绑定回环地址。按 Ctrl+C 停止前台实例。请在单独的测试环境运行，勿接入日常数据。

```powershell
$env:SPIKE_WEB_PORT = Read-Host 'Web port'
$env:SPIKE_DATA = Join-Path $PWD 'local-data/preview'
node src/host/index.mjs
```

没有可用客户端时只能在本地记事。打开应用所用端口对应的回环地址，可检查项目、线程、切色、语言和修复入口。安装插件需自行准备受信任归档及独立校验信息。Worker 不能隔离恶意本机代码。

## 代码入口

| 目录 | 责任 |
| --- | --- |
| `src/kernel` | SQLite WAL 单写、授权与会话作用域、投影、分目标投递、协作任务、审批、历史与事件补发 |
| `src/host` 与 `src/client` | 浏览器、受权 CLI 和 MCP 的命令入口与本机管理 |
| `src/plugins` 与 `src/contract.d.ts` | 归档校验、运行时生命周期、最小兼容接口及桥接 |
| `src/web/pdl` | 复用渲染层、组件库、平台和 `sys:1`，保留随附许可 |
| `src/web` 其余部分 | V2 的投影绑定、聊天、待发编辑与引导、任务与审批、检索和受控面板 |

公开副本使用环境变量和相对路径。端口、客户端配置、外部源码、声明回执及浏览器均须由复验者按需提供。公开版不会从个人主目录自动复制登录材料，也不包含原始运行证据。
