# Windows 工位清理 Junction 安全解除与 Git 移除结果核验

> 关联：PR `#139` · `origin/main` SHA：`b1f0c04edf5aa2af42c3ab73e3369c87fc6392417` · 日期：2026-12-21

## 1. 最小复现

- **前置条件**：Windows 本机存在包含 NTFS Junction（如受 `.gitignore` 忽略的共享依赖目录，或只读悬空链接）的隔离 worktree。
- **触发步骤**：
  1. 通过工位清理或存储管理接口删除该 worktree。
  2. 或在 `git worktree remove` 过程中遇到目录残留、120s 超时或 HTTP 客户端断开。
- **实机现象**：清理失败或残留半删除目录（`partial_removed`），严重时误判移除成功并继续删除分支。

## 2. 已证实根因与未证实范围

- **已证实**：
  - 旧 `removeWorktree` 直接调用 `git worktree remove` 后即删分支，未先校验重解析点类型、钉住祖先目录防 TOCTOU 并按原句柄安全解除。
  - 未联合核验「Git 已除名 + 磁盘 `os.Lstat` 已消失」，导致目录残留时可能误判为成功并误删分支。
  - 清理上下文直接绑定 HTTP 请求且未接入关闭等待，断开或临界超时时状态不可控。
- **修复落点**：
  - [../../internal/server/worktree_junction_windows.go](../../internal/server/worktree_junction_windows.go) 与 [../../internal/server/worktree_junction_other.go](../../internal/server/worktree_junction_other.go)
  - [../../internal/server/worktree_remove.go](../../internal/server/worktree_remove.go) 与 [../../internal/server/worktrees.go](../../internal/server/worktrees.go)
  - [../../internal/server/storage.go](../../internal/server/storage.go)
  - [../../internal/storage/manager.go](../../internal/storage/manager.go)、[../../internal/storage/probe.go](../../internal/storage/probe.go)、[../../internal/storage/walk_windows.go](../../internal/storage/walk_windows.go)
- **未证实范围 / 刻意不做**：
  - 仅解除指向本地盘符且受 Git 忽略的 NTFS 目录 Junction（`IO_REPARSE_TAG_MOUNT_POINT`）。
  - 符号链接、卷挂载点、未知重解析标签及已跟踪/未忽略链接一律返回 `junction_blocked` 阻断；非 Windows 为 no-op。

## 3. 逃逸原因

- Linux CI 无法构造真实 NTFS Reparse Point、只读悬空 Junction 与句柄占用场景。
- 旧单测缺少「Git 已除名但磁盘目录残留」「超时临界完成」以及「外部目标目录哨兵防误删」契约验证。

## 4. 关联回归测试与门禁

- Junction 与移除核验 [../../internal/server/worktree_junction_windows_test.go](../../internal/server/worktree_junction_windows_test.go)：
  - `TestWorktreeJunctionRemoval`、`TestWorktreeJunctionBlocked`、`TestWorktreeJunctionTags`
  - `TestWorktreePartialRemoval`、`TestWorktreeRemovedAtDeadline`
- 存储与活动重检：
  - [../../internal/server/storage_test.go](../../internal/server/storage_test.go)：`TestStorageRechecksGitBeforeRemoval`、`TestStorageConflictCodes`
  - [../../internal/server/worktrees_pr_verify_test.go](../../internal/server/worktrees_pr_verify_test.go)：`TestWorktreePRProofAndRemoval`、`TestWorktreeMixedRemovalRechecksActivity`
  - [../../internal/storage/storage_test.go](../../internal/storage/storage_test.go)：`TestWorktreeLinksAndNonblockingClean`、`TestWorktreeDirtySnapshotAndDisconnect`
- 静态与真机门禁：
  - [../../internal/procutil/audit_fs_test.go](../../internal/procutil/audit_fs_test.go)：`TestWindowsCompatRemoveAllAudit`、`TestWindowsCompatRemoveAudit`、`TestWindowsCompatReadLinkAudit`
  - [../../internal/procutil/audit_test.go](../../internal/procutil/audit_test.go)：`TestWindowsCompatNoRawSyscallErrnoAudit`
  - 远程 Windows 真机：`make test-windows`

## 5. 关联 Issue / PR / SHA

- PR：`#139`（`https://github.com/meow-club/clowder-ai-air/pull/139`）
- `origin/main` 实入 Commit：`b1f0c04edf5aa2af42c3ab73e3369c87fc6392417`
- 日期：`2026-12-21`
