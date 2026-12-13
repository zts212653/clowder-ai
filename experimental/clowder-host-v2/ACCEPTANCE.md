# 如何复核孵化快照

## M3.2 与 M3.3

参见[当前结果及阻断项](docs/M33-STATUS.md)。默认单测无须启动服务。无外部插件归档时，`test/plugin-m32-contracts.test.mjs` 中的三组包级检查会跳过。可用受信任的六端包及四份声明对应的归档和摘要回执在 `packages-local/m32` 中补测。这些测试使用合成标准输入输出，不计入真实模型验收。

可用下列命令在本目录生成可复验的公开构建。请为每次复核选择未使用的目标和标签。

```powershell
. ./env.ps1
node scripts/build.mjs dist/review
node scripts/v2-freeze.mjs freeze dist/review m33/review
node scripts/v2-freeze.mjs verify dist/review m33/review after-build
```

需要实机测试时，先按[本目录说明](README.md)指定回环端口，使用新的实例名和独立数据根。可用 `./scripts/v2.ps1 start -Flavor none -Bundle dist/review` 启动无客户端诊断，用 `./scripts/v2.ps1 status` 核对进程，用 `./scripts/v2.ps1 stop` 停机。

- 插件构建使用 `scripts/m32-pack.ps1 -Origin <插件仓路径>` 从指定仓库的固定提交只读导出，构建后按需运行 `node scripts/m32-catalog.mjs`。不同归档及其校验回执不可混用。
- 六端本机验证需要另行准备隔离的 `.tmp/native-input` 目录，按 `scripts/m32-launch.mjs` 所列格式放置专用测试配置。以环境变量指定 `SPIKE_CODEX_EXE`、`SPIKE_CLAUDE_EXE`、`SPIKE_AGY_EXE`、`SPIKE_KIMI_EXE`、`SPIKE_OPENCODE_EXE` 和 `SPIKE_DSH_REPO`。请勿指向个人配置目录。
- 按获准路由设置 `SPIKE_DSH_KEY_NAME`、`SPIKE_ACP_HOST` 和 `SPIKE_OPENCODE_MODEL`。OpenCode 需单独提供授权的进程环境配置。不要将本地配置、密钥或回执写进代码。真实调用可能产生费用。
- `scripts/v2-check.ps1` 运行指定场景，`scripts/v2-regress.ps1` 运行前期回归。均需显式提供全新运行名、构建、冻结清单及证据目录。`scripts/m33-verify.mjs` 校验证据完整性。历史收口脚本还需要独立裁决、原始台账和指定基准提交，缺少这些输入时不能生成通过结论。

## M3.1 回归


## 不接入模型的检查

从[本目录说明](README.md)开始。单测覆盖账本、会话作用域、插件、Web 绑定和导入方向。负例在副本里破坏可调用行为，检查预期断言能否检出。不要用缺接口、空结果或异常退出代替权限与故障证据。

| 用例 | 观察点 |
| --- | --- |
| F01 | 探测超时有诊断，慢客户端不会拖住就绪客户端 |
| F02 | 部分送达后只重试失败目标 |
| F03 | 部分回答后取消或超时，不接受迟到唤醒 |
| F04 | 两身份访问同一真实资源，显式授权生效，撤权后拒绝 |
| F05 | 升级期间版本固定、崩溃隔离、按依赖反序释放 |
| F06 | 同版换内容、错包或错用回执均被拒绝 |

`scripts/m31-assets.mjs` 固定公开 PDL 文件树的摘要，清单只在本地生成。`scripts/m31-metrics.mjs` 默认按当前物理行计量，未提供对照时不会声称完成旧 API 复制审计。可指定本仓同路径的基准 `SPIKE_COMPARE_REF`、只读参考仓 `SPIKE_REFERENCE_REPO` 及逗号分隔的 `SPIKE_REFERENCE_REFS` 复核来源。相似段候选需逐项人工审阅。

## 需要独立输入的实机检查

下列脚本会启动进程或访问指定的测试实例。仅在隔离环境、授权范围与依赖齐备时执行。不得共用数据根或端口。每次从新的测试目录开始，单次重启恢复沿用该次数据根。

1. 在本目录加载 `env.ps1`，显式设置 `SPIKE_WEB_PORT`。`test/m31-a.mjs` 验证同号请求、第二写者锁、角色权限、断线与重启恢复。
2. 指定 `SPIKE_CHROME` 为可用的 Chromium 系浏览器程序。`test/m31-b.mjs` 验证离线首屏、无插件诊断、主题损坏回落、草稿和键盘焦点。
3. 先在干净的已提交目录构建空目标并生成本次的冻结清单，然后再挂载面板。例子中的标签只用于新一次复核。

```powershell
$label = 'seal-01'
$env:SPIKE_BUNDLE = "dist-m31/$label"
node scripts/build.mjs $env:SPIKE_BUNDLE
node scripts/m31-freeze.mjs freeze $label $env:SPIKE_BUNDLE pre-mount
if ($LASTEXITCODE) { throw 'Freeze failed' }
Set-Content -LiteralPath reports/m31/current.txt -Value $label -Encoding utf8NoBOM
```

4. `SPIKE_PLUGINS_REPO` 指向具备脚本所钉提交的插件 Git 仓。`scripts/m31-pack.ps1` 从只读归档构建 PaaS 与 Feedback 独立预发布包，保留原声明。`test/m31-mount.mjs` 和 `test/m31-c.mjs` 还需要第三件受信任包及 `packages-local/agent-codex.json` 回执来跑错配负例。核对挂载前后冻结摘要、授权与撤销、真实下载和断网重开。`scripts/m31.ps1` 可用 `-NoPlugins` 启动已冻结的无插件实例，以同一实例名和端口加 `-Stop` 停机。
5. `test/m31-native.mjs` 的 CLI 与 ACP 分支需要外部客户端包、对应回执、用户自行准备的隔离登录状态及明确授权，可能消耗模型额度。历史 M1/M2 工具还需要独立插件导出与工具链。`scripts/start.ps1` 要求隔离客户端配置已就绪、显式指定 ACP 模型和 `SPIKE_ACP_HOST`，使用插件工具链中的 `smol-toml`。这些脚本不属于默认单测。
6. `scripts/m31-evidence.mjs` 是历史证据完整性校验器。它要求完整的原验收档案与对应源码，可通过 `SPIKE_EVIDENCE` 和 `SPIKE_AUDIT_ROOT` 指定。缺少输入应停止，不能生成替代裁决。

本目录只随附脱敏摘要。历史 M3.1 的独立裁决、当前副本的本地复测和后续平台验收分别记录。
