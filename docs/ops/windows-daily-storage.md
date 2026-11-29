# Windows 日用构建与存储治理

Windows 桌面构建开始前检查程序工位、临时目录和 Electron 缓存所在卷。默认每个构建卷至少有 12 GiB 可用空间，Windows 系统卷至少有 2 GiB。同一卷满足较高阈值。构建日志记录卷和字节数，容量不足时在安装依赖或编译前退出。把临时目录和两个 Electron 缓存变量设在任务的专用工位，再重新检查。

## 安装验稳后保留当前包和上一可用回退包

1. 日用安装验收落盘后，通过发布回执和实装双构建戳核对就绪、安装退出码及受保护文件。支持标准切换与验收回执、旧 `coordinator-*` 组合回执，以及日用 `e-*` 回执。
   - 日用组合沿用原文件。候选包和构建戳来自 `candidate-receipt.json` 与同目录或由候选回执明确指向的构建清单。外置清单须位于同一 `BuildRoot`，且 revision 与 API/Web 构建身份一致。回退摘要兼容 `sha` 与 `sha256`。先用 `e-before-upgrade.json` 和 `e-graceful-exit.json` 核对上一版、退出进程和端口释放，再用 `e-install-identity.json` 和 `e-live-readiness.json` 核对包摘要、双戳、四个保护件和就绪。
   - 下一代沿用同一组回执和字段。每一跳都要有对应版本的成功安装证据，当前包与唯一回退包均复算 SHA-256。只完成编译的候选没有回收资格。
2. 先运行 `scripts/windows-daily-retention.ps1`，传入日用 `-BuildRoot`、`-InstallRoot`、40 位 `-CurrentRevision` 和新 `-ReceiptPath`。默认输出 JSONL 预演。读取 `retained`、`historyBoundary` 和逐版本结果。缺失或无法验证的早期回执会截断追溯。
3. 协调端先查回放、测试、正式证据、待切换和历史保留引用。需保留的确切版本用 `-KeepRevision`。复核确认后，给同一脚本传 `-Apply -RetireRevision <精确 SHA 列表> -SourceRef <确认依据>` 和新的回执路径。选在无安装器、构建或大复制的窗口执行。

脚本处理已验批目录的标准 Setup 与 `electron-builder-cache`。多重硬链接、重解析点和正在引用的文件阻断回收。共享 Electron ZIP、独审载荷、tmp、用户资料、工作树和回执保持原位。历史 Setup 摘要沿用构建及切换回执。计划、已消失、实际移除、阻断和异常留下的部分进度写入 JSONL。前后可用字节是卷读数，可同时受别的工作影响。

维护窗口从启动 `-Apply` 到回执结束。执行会重新读取进程快照，并在处理每项文件时检查已记录的进程引用及文件独占可读性。预演只描述采样时状态。执行期间需暂停新的安装、构建和迁移，窗口由操作人协调。
