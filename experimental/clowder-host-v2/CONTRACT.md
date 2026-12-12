# V2 最小契约

完整边界类型见 src/contract.d.ts。进程内由 src/host/index.mjs 装配 createKernel 和 createRuntime，双方不互相导入。Node 24 原生模块提供 SQLite、进程内事件和 HTTP。外部包在独立 Worker 运行，各自的 CLI 与 MCP 服务从子进程接入。

## 协作内核

createKernel 接收 dbPath、invoke、timeoutMs。团队、项目、线程、成员、载体和账号分别绑定。原生会话按主体、团队、项目、线程、成员、载体及账号核对。浏览器身份来自本机随机 Cookie，CLI 和 MCP 只在委托范围内执行。适用范围是本地隔离验证。

|方法|约束|
|---|---|
|createTeam / listTeams / snapshot|团队和线程按授权访问，浏览器不能注入或取得原生会话 ID。|
|send|用户输入、回合及目标队列一次提交。调度按成员占用判定，将每个目标的响应记录与队列消耗放入同一事务。首次投递时源消息可见。|
|invoke|调用内容及归属由内核构造。可增量回传文本，完成时原生会话、响应、作品和下一跳一并提交。接力使用前一位真实回复，保留原用户触发消息 ID。|
|stop / retry|停止撤销运行中的响应和后续内部唤醒，保留尚未投递的独立输入。单目标重试另建回合，保留失败记录，拒绝重复消费。|
|eventsSince / onEvent|只在 SQLite 提交后派发。GET /api/events 支持 Last-Event-ID，按事件 ID 严格递增补发本人变化。|
|close|停止运行中的调用。再次启动只拉取待投递记录，已交接但未完成的响应保留中断状态。|

## 兼容适配

归档需有与回执匹配的 plugin.yaml、package.json 和入口。支持 0.4.0-candidate.0、.2、.3 的 builtin 子集。支持 agent-adapter-v2 声明的动作、工具、技能、webhook 以及依赖就绪。每次激活重验包摘要与目录摘要。Worker 隔离失效和退出，已安装插件视为可信本地代码，未提供对恶意 Node 插件的操作系统级隔离。

兼容层向插件提供用户、线程、成员、原始消息、版本化存储及本轮调用上下文。CLI 由包声明的 helper 执行，ACP 为 stdio 初始化、新建或恢复、请求和释放。每轮技能按内容摘要复制到独立目录。本轮命名管道仅连接 Host 和 stdio 服务，独立工具的发现、技能读取与调用单独记录。回合结束释放桥接。

插件注册完成后，各客户端独立探测。GET /api/providers 返回 probing 与 available。仍在探测的成员标记为 probing=true、available=false，其他就绪成员可以直接回答。冷启动恢复的队列只等待本次目标的探测。安装和启用请求等本包探测完成再返回，已就绪成员的调用不等待这个管理请求。

## 浏览器

同源 GET /api/projection 读取带游标的投影。POST /api/commands 使用同一请求号去重。GET /api/events 支持断线补发和游标过期刷新。

Web 同源 GET /api/health、/api/providers、/api/panels、/api/teams、/api/teams/:id 和 /api/events。POST /api/teams 及 /api/teams/:id/send、stop、retry。作品和面板均在仅启用脚本的沙盒 iframe 中以独立 CSP 加载。面板消息核对来源、nonce、通道、路径和团队。HTML 下载由父页面创建文件，离线内容由测试另行核验。

## 安装管理

同一进程的第二个回环端口只接收本机管理密钥。GET /api/plugins 读取安装和注册状态。POST /api/plugins 的 install 操作要求 packages-local 下的包名和独立回执，enable、disable、rollback 按安装记录操作。停用时反序撤销依赖及注册，活跃调用持有版本。POST /api/shutdown 仅关闭该实例。Web 不取得管理密钥。
