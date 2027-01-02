# HarmonyOS PC 多话题工作台实验

面向社区接力的 2in1 实验，基于 0.0.8。ArkUI 窗口负责配对、话题与成员切换，Go 网关只监听回环地址，断网 Linux ARM64 实验机上的 Python 驱动负责启动 CLI。此目录独立于手机端与桌面版，不接入主程序的构建、数据库或发布流程。

## 接手顺序

1. **先验原生窗口。** 此前 0.0.7 完成过 2in1 模拟器联调。0.0.8 已通过构建和页面回调测试，仍需在 API 24 模拟器上安装并检查配对、输入法、快捷键、分栏与隐藏后恢复。用下方三步核对双话题，撤销后检查旧会话返回 401。
2. **再验同机通信。** 先在真机确认能否按平台支持的方式启动本地 Linux 环境、实现仅回环的双向通信和一次性配对文件交接。当前实验依赖专用调试映射，尚未验证在鸿蒙 PC 上直接运行这些 CLI。
3. **逐个验证成员。** 16 个成员中，跨版本累计 8 个真实 CLI 已完成模拟模型文本往返，7 个只通过握手，CodeArts 保留目录信任拒绝。详见[版本与实测范围](VERIFICATION.md)。不要自动信任目录或把日常凭据放入实验机。真实模型、订阅、工具权限均需另行设计和验证。

本实验只交接成员模式。窗口和网关仍识别 v1 固定任务协议，未附旧版固定任务服务、第三方 CLI、系统镜像、调试包、签名或账户。合入生产路径前需另行讨论架构及持久化边界。

## 从源码构建

以下命令以本目录为起点，输出放到独立临时目录，避免在源码树生成配对文件或记录。

- 只体验网页时用 Node.js 24 执行 `node tour/build.mjs <输出文件.html>`，在本机浏览器打开输出文件即可。网页复用了客户端的协议和会话逻辑，CLI、模型、配对和重启都在内存中模拟，刷新会清空记录。
- 原生端使用 Windows、PowerShell 7 和 DevEco Studio API 24，按[窗口说明](client/README.md)运行 `client/Build-PC.ps1`，用其打印的工程目录执行 `Test-Hap.ps1` 与 `tests/window.mjs`。
- 网关使用 Go 1.27 的标准库，构建机准备好工具链后执行以下 Bash 命令。把生成的 linux 目录通过受控方式送入专用实验机并保留文件权限。摘要用于检查混装，分发来源需独立核对。

```bash
set -eu
umask 077
work="$(mktemp -d)"
dest="$work/linux"
mkdir -p "$dest/bin" "$dest/demo"
(cd gateway && GOWORK=off CGO_ENABLED=0 GOOS=linux GOARCH=arm64 go build -mod=readonly -buildvcs=false -trimpath -ldflags '-s -w' -o "$dest/bin/pcpair" .)
(cd "$dest/bin" && sha256sum pcpair > pcpair.sha256)
cp driver/{run_members,extra_models,run_paired,start_linux_lab,verify_codex_flow}.py "$dest/"
cp protocols/member_acp.py native/member_native.py "$dest/"
cp demo/offline_models.py demo/offline-models.example.json "$dest/demo/"
printf 'Output %s\n' "$dest"
```

## 独立测试

使用 Python 3.11 或更新版本、Go 1.27、Node.js 24。测试只用合成数据。运行前将临时目录指向有写权限的隔离空间。网页端到端测试另需 Playwright 和 Edge。

```sh
(cd gateway && go test -count=1 ./... && go vet ./...)
(cd driver && python3 -B -m unittest discover -q)
(cd protocols && python3 -B -m unittest discover -s tests -q)
(cd native && python3 -B -m unittest discover -s tests -q)
(cd demo && python3 -B -m unittest discover -q)
node --test client/tests/client.test.mjs
```

## 可以试的三个动作

1. 选中已安装的 Pi，发送 `猫咖QA-1234`。在成功回复里应看到 9 个字符、13 个 UTF-8 字节和 `2031f11ae46a`。使用的是本机模拟模型，回执用于核对文字传输。
2. 点「新建话题」，继续选 Pi，发送 `猫咖QA-1235`。新话题的首条回执应只有本轮摘要 `fc6390013d6f`。若是给其他成员继续发消息，各自的草稿和模型背景也会分开。
3. 如果选择了保存模式，解除配对，停止驱动。用同一专用目录重启驱动，并用新文件重新配对。工作台会显示恢复条数。切到话题 1，给 Pi 再发一条新消息，回执的上一条摘要应为 `2031f11ae46a`。

Ctrl+N 新建话题，Ctrl+1 至 Ctrl+6 切换，Ctrl+Enter 发送。只切换或输入草稿不会派发操作。默认每个 CLI 每轮使用全新进程，续聊最多附带同一话题同一成员的三轮成功问答。每份记录共用 12 次检测或发送的上限，最多 6 个话题，输入 1024、回复 2048 个 UTF-8 字节。失败与已恢复记录也计入上限。**请勿输入凭据、个人资料或真实项目内容。**

## 准备实验环境

- 在专用的 HarmonyOS API 24、2in1 模拟器按设备要求签名并安装自行构建的 HAP。应用 ID 为 `dev.localworkbench.pairlab`，版本号 8，唯一申请的权限为联网。先结束旧版实验。遵循系统的正常安装与签名流程。
- 使用独立 Linux ARM64，普通用户，Python 3.11 或更高，只启用回环接口 lo，不挂载个人目录、真实项目或已有配置。提前准备想测试的 CLI 和必要依赖。可执行文件须位于系统可信位置或 `linux/member-bin/`。Codex 还需要系统沙箱支持。保持工具审批与目录信任要求。接口检查无法隔离同一用户的恶意进程。
- 需要将窗口的 `127.0.0.1:31443` 安全连接到实验机同一回环端口。测试用了专用调试映射和虚拟串口，配对文件单独投递。不要将端口公开，也不要映射其他端口、复用日常工作台或把凭据放进共享目录。

## 选择启动方式

先在 Linux 实验机上进入刚才生成的 linux 目录的上一级，启动模拟服务。这里的八个成员为 Codex、Claude Code、OpenCode、Pi、Qwen Code、Gemini CLI、Kimi Code 与 DeepSeek。各 CLI 须分别安装，未安装项显示「未找到」。

```sh
cd linux
test ! -e offline-models.json && cp -n demo/offline-models.example.json offline-models.json
python3 -I -B demo/offline_models.py
```

出现 `OFFLINE_MODELS_READY` 后，在另一终端进入 `linux/`，选择下面一种模式。

### 临时多话题

```sh
python3 -I -B run_members.py --topics --offline-models
```

驱动停止后不保留历史。省略 `--offline-models` 时不会读模拟配置，可单独检测程序。未开启话题选项时沿用 v2 单话题。

### 保存并恢复

首次运行先创建独立空目录。下列命令在当前专用 Linux 测试目录中建立私有目录，切勿指向日常用户主目录。

```sh
mkdir -m 700 "$PWD/pc-history"
HOME="$PWD/pc-history" python3 -I -B run_members.py --save-topics --offline-models
```

再次运行只需在同一目录执行第二行，并使用全新配对文件。已处理的成员仍须可找到。换一份空白目录可以开始全新的一组话题。

**消息以明文保存在 Linux 的 `pc-history/.clowder-pc-topics-v3/messages.json` 中。** 目录权限为 0700，文件为 0600。解除配对后记录仍在。不会保存未发草稿、未完成操作、CLI 会话或配对凭据。文件损坏、权限不符或存在另一写入进程会停止启动。保留原目录排查，可另用空白目录复验。存档不提供加密或恶意篡改防护。

## 配对与停止

驱动输出 `PAIR_PATH` 和一次性配对文件路径。只向本人刚启动的窗口交接这份文件，选择文件后点「验证并连接」。模拟器也可以私下投递到应用的 `filesDir/pc-pair.json`，再点「读取模拟器文件」。票据 10 分钟内只用一次，会话最长 30 分钟。连接失败后重试只查询状态，避免重复发送。不要分享配对文件、放宽证书校验或把业务数据写入测试。

先在窗口解除配对，然后分别在驱动、模型终端按 Ctrl+C，最后移除本次调试映射。已经派发的工作可能仍在运行。若窗口已关闭且丢失会话，停止旧驱动，重新启动并配对。

## 进一步核对

[验证记录](VERIFICATION.md) · [窗口与快捷键](client/README.md) · [模拟服务](demo/README.md) · [调度与存档](driver/README.md) · [网关](gateway/README.md) · [ACP 与 Wire](protocols/README.md) · [其他协议](native/README.md) · [接口](FLEET.md)

命令行进程在本次实验中运行于独立虚拟机。真实鸿蒙 PC 本机拉起、融合开发引擎通信、真实登录、实际模型响应、日常项目工具权限和完整桌面端调度仍需分别验证。


## 网页交互示例

下图是浏览器演示。原生窗口的截图待模拟器联调后补充。

![多话题离线网页演示](tour/preview.png)
