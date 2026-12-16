---
feature_ids: []
topics: [plugins, acp, installation, recovery]
doc_kind: guide
created: 2026-11-02
tips_exempt: 修复既有插件安装准入，不新增用户入口；使用与重试步骤在本指南维护。
---

# 安装与恢复发行版预置的 ACP 插件

本分支的 CodeAgent 由内置 Agent 插件 `official.agent-codeagent` 提供。先在运行 Host 的电脑上安装原生客户端并完成配置，然后在成员的工具选择中使用 serve（`plugin:official.agent-codeagent/codeagent`）或 CLI（`plugin:official.agent-codeagent/codeagent-cli`）。两种模式共用同一份随包归档，无需另行下载插件。

若工具列表缺少 CodeAgent，请核对当前提交、`packages/api/src/domains/plugin/bundled-agent-archive-inputs.json` 和构建出的 `packages/api/dist/domains/plugin/bundled-packages/index.json`。两份清单中的插件 ID 和归档摘要应一致。旧版固定 ACP 插件的成员需重新选择新版工具，已有角色和历史不会自动迁移。

以下步骤仅适用于以 ACP 声明连接的固定客户端插件。

## 固定 ACP 客户端的安装与配置

1. 在运行 Host 的电脑上安装、配置原生客户端。以 RelayAgent 为例，入口为 `python -m relay_acp`，以插件声明为准。
2. 打开设置中的插件入口。发行版已预置时，从内置目录选择安装；另行获得合法 `.tgz` 时，可从本地压缩包上传安装。相同包应获得相同 ACP 能力，来源仍按各自的摘要和身份规则校验。
3. 安装成功后启用插件。在成员配置的使用工具中选择该插件提供的客户端，再设置角色身份。一个客户端可以服务多个独立角色，不要按角色名字复制多个客户端。
4. 默认命令能在 Host 的 PATH 找到且已配置时，通常无需修改连接。特殊路径或参数在插件已有配置字段中保存；该配置属于 Host 机器，远程浏览器电脑的路径不能代替它。

固定客户端的 `connection` 是 JSON 字符串。若当前界面提供普通字符串字段，可填写如下值；名字、客户端 ID、transport 和任意环境变量不是可覆盖项：

```json
{
  "command": "python",
  "startupArgs": ["-m", "relay_acp"]
}
```

RelayAgent 选择正确的 Python 环境，例如 command 为该环境的 python.exe，startupArgs 为 `["-m", "relay_acp"]`。不要把账号、密钥和认证文件复制到插件归档或命令参数。

保存连接后，后续使用和重启沿用已保存的配置。变更连接不改变工具 ID。

## ACP 执行确认

在「成员 → 对应成员 → 高级接入 → ACP 执行确认」选择：

- **自动（默认）**：沿用现有自动响应行为；只选择客户端确实提供的 allow 选项。未设置成员字段时也使用此行为，无需环境变量。
- **询问用户**：客户端发出 `session/request_permission` 时，在正在执行的会话中显示原有确认卡片；所属用户选择允许、拒绝或取消后，结果回到原 ACP 请求。取消、过期、调用结束、失效卡片不会转成允许；确认服务不可用时如实报错。客户端没有发出权限请求时，不额外审批每次工具调用。

此设置属于 Host 成员，保存一次长期生效；原生 ACP、固定客户端插件、客户端目录共用同一路径。它不能改变客户端自身的 sandbox/bypass、登录、原生拒绝或 AGY 路径限制。

兼容已有连接：显式 `permissionPolicy: "deny"` / `"auto_allow"` 继续保留原语义；不再仅因是固定插件而给未设置策略的连接注入 deny。若企业旧包明确声明 deny 且用户需要允许操作，owner 仍需在原 connection JSON 中明确保存 `"permissionPolicy": "auto_allow"`；只切换 Host 确认模式不能绕过 deny。插件声明/默认配置不能自行授予 auto_allow，已保存的选择不会被升级覆盖。选择「询问用户」会在这个既有允许范围内再要求人确认。

CodeAgent 原生 bypass 参数是另一个独立设置，本修复不自动开启。配置和权限更改仍经现有 owner/本机管理接口；没有新增远程管理权限或审计例外。

## 失败和重试

- `bundled archive ... builtin runtime`：旧 Host 可能仍把所有内置归档当作 builtin runtime。使用包含本修复的 Host 后，在原入口重试；不需要给声明包补假的 runtime 或清空 inventory。
- 临时下载/读取失败：恢复来源后重试同一个受校验的版本。包字节仍需通过注册表、摘要和解包校验。
- 摘要不匹配、坏归档或隔离提示：先核对发行源和原始归档。这类安全拒绝不能通过普通重试自动解除；不要关闭校验或给同一已发布版本换摘要。
- 配置或原生程序不可用：在原插件配置入口修正路径、参数、环境安装和登录，再启用/重试。不要通过卸载或删除历史来修复启动问题。

安装/更新失败会在 API 日志记录 `Plugin package operation failed`，字段包括 reqId、operation、已知来源/插件标识和公开 code。通过相同 reqId 关联 API 的 incoming request / request completed 日志，再对照客户端收到的状态码和错误；本修复未向 HTTP 响应新增 reqId 字段或响应头。失败诊断不包含归档内容、连接值、认证头、用户路径或原始错误 cause。

Windows 引导目录及审计继续使用当前 Host 部署策略。本修复不修改 .env、intranet-host.json、系统盘或祖先 ACL，也不能修复客户端自身的 EPERM、登录或模型接口错误。

## 发行集成验收

集成者保留原生插件版本和归档，吸收 Host 通用修复，核对实际安装包中的 bundled 索引和归档摘要；不要用同版本重新打包来替换已发布字节。

使用实际归档验证内置 catalog 安装、启用、失败重试和更新；升级已有环境时核对同一实例、连接配置、角色引用和历史。安装源码的协议 fixture 验证不能代替企业 CodeAgent/RelayAgent 的真实模型、MCP、角色协作和重启续接验收。

方案与边界见[Issue #178 实施方案](../plans/2026-11-02-issue178-bundled-acp-admission.md)及[评审修订契约](../plans/2026-11-02-pr1776-review-revision.md)。
