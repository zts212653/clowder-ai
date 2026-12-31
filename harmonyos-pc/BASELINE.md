# R2 · 配对工作台 0.0.5 线协议

面向断网的临时样例项目。两个按钮依次触发受限 Codex 的固定动作，随后可查看源码与报告。禁止输出配对内容或密钥，禁止自动读取用户资料、确认系统权限、降级 HTTP、关闭证书校验、发送其他命令或传入任意路径。

## 安全入口
* 服务固定 https://127.0.0.1:31443，只绑定 IPv4 回环。由现有离线工作台驱动作为子进程启动。每次启动新建临时私有 CA 及带 IP SAN 的服务端证书、独立一次性票据，仅通过受信任的本地文件 `pc-pair.json` 转交应用。客户端只从本应用 filesDir 的调试投递文件（通过专用模拟器 HDC 投递），或用户主动经系统选择器选取的单个文件读取。≤8192 字节，UTF-8。禁止自动发送、自动选择、自动连接，明确点击后才发请求。界面注明仅可使用本人离线启动器刚生成的文件，无凭据和配对数据展示、日志与落地缓存。不允许随包默认票据、固定密钥或内置演示数据。
* 配对 JSON 示例字段 `{"v":1,"ca":"单份 CA PEM","pin":"标准 Base64 的 32 字节服务端证书公钥 SPKI SHA-256（含末尾 =，不含前缀）","ticket":"32 字节随机数的无填充 base64url，43 字符"}`。无可配置地址。NetworkKit http 每个请求显式 caData、certificatePinning、禁重定向与代理、禁缓存、有时限、限定响应体，服务 TLS 1.2+。只接收 HTTP 200 application/json，错误严禁回退。所有接口均只用 `Authorization: Bearer <值>`，无 cookie、query、可执行内容或自定义请求体。POST 可带空 body、空串或 {}。服务拒绝来自浏览器的跨源请求。
* POST /pair 用 ticket（10 分钟，限一次），返回 `{"v":1,"session":"与 ticket 格式相同的新会话令牌"}`。后续均用 session（最长 30 分钟），放内存。重复使用、无效或撤销后返回 401。POST /revoke 主动解除返回 `{"v":1,"revoked":true}`，服务端废止会话。若离线不可撤销应明确提示。连接问题可手动原会话重试，失败时隐藏数据并停用操作，任何变更服务不能透出数据或自动发起动作。重启生成新文件。未设后台自动批准。
* GET /desk 返回最新视图。POST /write 仅当 phase=ready，POST /read 仅当 phase=written，效果为服务端立即将 phase 置为 writing 或 reading，把一个固定动作通过匿名管道交给父进程，立即返回工作中视图。失序或重复为 409，客户端只刷新。没有其他端点。GET 和两次 POST 的 200 响应都为下面完整的视图对象，HTTP 请求不含业务参数。
* 视图 `{"v":1,"project":"项目显示名称","topic":"话题显示名称","phase":"ready","messages":[{"role":"user","text":"..."}],"source":"","proof":""}`。phase 为 ready / writing / written / reading / done / error。messages 为 0..8 项，role 为 user 或 agent，每项 text 最长 4096 字节。project 和 topic 各最多 256 字节。source 对应 visitors.py，至多 16384 字节。proof 对应 proof.txt，至多 256 字节。整个响应 ≤ 64 KiB。当前为空时展示空态，进入 error 终态不自动重试命令。界面清楚区分模拟模型、真实工具、证书验证和未验证状态，支持手动刷新。仅在工作中适度自动刷新，离开后取消。避免假进度和假数据。

## Linux 进程间接口
* 独立纯 Go 标准库二进制 `pcpair <dir>`，dir 是 Python 父进程新建的 0700 空目录，开始收到 ready 后才生成 pc-pair.json（0600 独占，不改已有文件）。不使用 stdout 或命令行传机密。stdout 只输出 LF 结束的单行动作 `write` 或 `read`，其余诊断仅短无敏感 stderr。stdin 只收来自父进程的一行一份 UTF-8 视图（与 /desk 同构），依次 ready → written → done，允许异常时 error。父进程等待 stdout 动作后才写下一份视图，超时或子进程异常即停。stdin EOF 及终止时清理和退出。测试 Linux 唯一专用用户，离线。Windows 只做离线测试替身，不开启已有服务。
* Python 父进程打包后置于 0.0.4 的 linux/ 目录，与旧 verify_workbench.py 等共存且原文件保持不变，预期二进制在 linux/bin/pcpair。使用 R1 的受限 app 与离线模型。受信任边界是新建临时环境与新网关。Python 驱动仍使用 Linux 内部回环隔离服务。未在同用户恶意进程下保护既有 HTTP，也未实现真实账号、真机授权、任意提示词、完整工作台或正式分发。
