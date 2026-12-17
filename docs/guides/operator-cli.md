---
doc_kind: guide
created: 2026-11-12
updated: 2026-12-05
topics: [operator-cli, terminal, automation]
description: "从源码安装终端客户端，安全连接实例并发送和回看第一条消息。"
---

# 从终端给猫猫发消息

[English](operator-cli.en.md) · [项目说明](../../README.zh-CN.md)

终端客户端让你从命令行或脚本连接已有的猫咖实例，查看会话和成员，发送消息并读取消息历史。它和猫猫使用的 Agent CLI 是两种工具。

## 开始之前

- 一台已经运行的猫咖实例，并能在网页打开准备测试的会话。先在本机使用；远程连接见下文。
- Node.js 24 或更新版本，以及随 Node.js 安装的 npm。终端里运行 `node --version` 检查版本。
- **包含 `packages/operator-cli/package.json` 的源码目录，或由该目录打出的包。** 如果你的版本里没有这个目录，它就不包含本客户端；请先检查所用版本的说明。本指南不假定 npm 仓库已有官方发布。

本指南提供 macOS / Linux shell 和 Windows PowerShell 的连接写法；Windows 和 Linux 的完整安装及网页往返尚待对应环境验证。

## 1. 安装

如果你的实例来自源码，可以先在它的源码根目录检查是否有 `packages/operator-cli/package.json`。如果项目版本说明指出客户端已进入公开集成分支，也可以取得该分支的源码：

```sh
git clone --branch next https://github.com/zts212653/clowder-ai.git
cd clowder-ai
git rev-parse --short HEAD
```

`next` 是预览性质的集成分支，不等于稳定发行版。安装前先确认该目录确实存在，并查看版本说明，确认它适用于你运行的 Host；没有目录时等待包含它的版本。

在包含 `packages/operator-cli` 的源码根目录运行：

```sh
node --version
npm install --global ./packages/operator-cli
cat-cafe --help
```

也可以从这个目录打包，再从生成的 `.tgz` 安装：

```sh
npm pack ./packages/operator-cli
npm install --global ./cat-cafe-operator-cli-0.1.0.tgz
```

文件名随包版本变化，以 `npm pack` 实际输出为准。若你不想全局安装，也可以在源码根目录用 `node packages/operator-cli/bin/cat-cafe.mjs` 代替下面的 `cat-cafe`。

## 2. 连接本机实例并检查身份

在 macOS 或 Linux 的 shell 中，以下示例连接开源版默认的本机 API 端口。你的实例如果改过端口，请填写实际的 API 地址；网页端口不一定是 API 端口。地址只填写协议、主机和端口，不要附加 `/api` 或其他路径。

```sh
export CAT_CAFE_BASE_URL=http://127.0.0.1:3004
export CAT_CAFE_USER=default-user
cat-cafe whoami
```

Windows PowerShell 的环境变量写法：

```powershell
$env:CAT_CAFE_BASE_URL = 'http://127.0.0.1:3004'
$env:CAT_CAFE_USER = 'default-user'
cat-cafe whoami
```

`default-user` 是默认示例；如果实例使用其他用户 ID，改为该实例实际使用的 ID。发送前确认 `baseUrl` 和 `userId` 指向你想用的实例及用户。这里的 `identitySource: "header"` 和 `verified: false` 表示客户端只是声明了这个用户 ID，**不是服务端验证了身份**；只能在可信的本机或受保护环境中使用。`whoami` 回显相同 ID 也不证明你选对了用户。如果同时设置了 `CAT_CAFE_SESSION_COOKIE`，客户端会优先使用该会话，请特别核对返回的用户 ID。

## 3. 选择会话，发送并回看

测试消息会发到选定会话，可能唤醒其中的猫。先在网页打开一个适合测试且可以回看的会话，再选择该会话和成员。

```sh
cat-cafe threads list
cat-cafe cats list
cat-cafe messages send --thread THREAD_ID --text '来自终端的测试消息' --mention CAT_ID
cat-cafe messages list --thread THREAD_ID --limit 20
```

把 `THREAD_ID` 和 `CAT_ID` 换成上两条命令结果中的实际 ID。回到网页的同一个会话，确认刚才的消息；队列里的消息会显示为排队预览，投递后也会出现在消息历史中。

发送返回 `queued` 只表示 Host 接受了消息并将其排队，不代表猫已经开始或完成回复。`messages list` 读取的是已发布的消息历史，**尚未投递的排队消息可能暂时不在其中**。

## 连接和恢复

- **远程实例：** 优先使用受信任、经过保护的 HTTPS 连接。`CAT_CAFE_USER` 只是身份声明，HTTPS 本身不会把它变成认证凭据。若实例提供了有效会话，可通过安全的凭据管理方式设置 `CAT_CAFE_SESSION_COOKIE`；不要把真实 Cookie 写进命令示例、聊天、日志或脚本仓库。客户端不自动从浏览器提取 Cookie。会话有效时 `whoami` 显示 `identitySource: "session"`、`verified: true`；这只说明该会话被 Host 接受，不代表某个操作一定有权限。当前路由不支持 Bearer token。
- **会话 Cookie 的格式和连接：** `CAT_CAFE_SESSION_COOKIE` 需要完整的 Cookie 请求头值（`名称=值`，包含名称和等号），不只是值。客户端默认拒绝通过非本机的纯 HTTP 地址发送 Cookie，并以退出码 `2` 报错；请使用受保护的 HTTPS 连接。
- **登录网关返回 HTTP 302：** 客户端不会跟随登录跳转，此时会以退出码 `3` 报错。浏览器能登录不代表终端能通过网关；请向实例管理员确认受支持的终端连接方式。
- **没有 Node.js 或版本过旧：** 安装 Node.js 24 或更新版本，重新打开终端，再运行 `node --version`。
- **找不到 `cat-cafe`：** 确认安装成功并重新打开终端；检查 npm 的全局安装目录是否在 `PATH`。也可使用上面的源码直接运行方式。
- **会话或成员列表为空：** 先回网页创建会话并添加可用成员，再重新运行列表命令。
- **连接失败或 HTTP 401/403：** 先核对实例正在运行、API 地址和端口，再检查所选用户或会话是否适用于该实例；不要把 Cookie 发给他人排查。
- **HTTP 409 且错误码为 `ROUTING_CONFIRMATION_REQUIRED`：** 指定成员暂不可用，Host 在入队前要求确认实际接收者；当前 CLI 不能完成这项确认。回到网页的同一会话，核对拟接收者并在那里完成发送，不要自动改发给其他成员。
- **发送超时或连接中断：** 请求可能已经到达。先回同一网页会话检查排队预览和消息历史；`messages list` 为空不等于没有入队。若仍无法确认，先不要重发。当前客户端没有向发送命令传入幂等键的选项。

成功时客户端将 JSON 写到标准输出；错误写到标准错误。退出码为 `0`（成功）、`2`（用法或配置错误）、`3`（HTTP 或会话错误）、`4`（网络或响应错误）。请求 30 秒超时，不自动重试。
