---
title: Workspace local-owner access
created: 2026-12-06
doc_kind: note
tips_exempt: "Workspace access is enforced automatically; this note documents upgrade impact rather than a new opt-in capability."
---

# Workspace local-owner access

Workspace requires the local owner to connect directly on the computer running Clowder AI. This covers the file tree, Workspace file and original-image previews, search, editing, Git operations, and project-directory browsing when creating a conversation. Existing callback navigation and sandboxed preview capabilities keep their own credentials.

After upgrading, users accessing Hub from a phone, another computer, Tailscale, a reverse proxy, or container forwarding will not be able to use these Workspace features remotely. Use Workspace on the computer running Clowder AI. Chat remains available.

Remote devices require pairing to use Workspace. Pairing is not scheduled as part of this contribution; the public maintainers decide whether and how to support that access path.

The desktop gateway preserves whether the request came from this computer or another device, for both HTTP and WebSocket forwarding. The development launcher also accepts `CAT_CAFE_WEB_BIND_HOST=127.0.0.1` to limit Hub to this computer; the existing default remains `0.0.0.0`. Only those two values are accepted. This listen setting does not grant Workspace access to remote devices.

## 中文

工作区要求在运行 Clowder AI 的电脑上，以本机主人身份直接连接使用。这涵盖文件树、工作区文件与原图预览、搜索、编辑、Git 操作，以及新建对话时的项目目录浏览。猫的回调导航与沙盒预览保留各自的凭据。

通过手机、其他电脑、Tailscale、反向代理或容器转发访问 Hub 的用户，升级后将无法使用这些工作区功能。请在运行 Clowder AI 的电脑上使用工作区。聊天功能仍可照常使用。

远程设备需要配对才能使用工作区；本次贡献没有配对功能的排期。公开维护团队自行决定是否支持、如何提供这条路径。

桌面网关会在 HTTP 和 WebSocket 转发时保留请求来自本机还是其他设备的区别。开发启动器支持 `CAT_CAFE_WEB_BIND_HOST=127.0.0.1`，可将 Hub 限制在本机；现有默认值仍为 `0.0.0.0`，只接受这两个值。监听地址设置不会给远程设备授予工作区访问权限。
