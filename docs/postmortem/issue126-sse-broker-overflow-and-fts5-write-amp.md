# SSE Broker 满队静默丢完成事件与 FTS5 流式写放大

> 关联：Issue `#126` · Stage 1 后端止血 SHA：`3645c8a8311f96c5ea24bb5f08c0e679d43f4d2a` · 日期：2026-12-21

## 1. 最小复现

- **前置条件**：多 Agent 并发长流式输出，叠加慢消费 SSE 客户端。
- **触发步骤与实机现象**：
  1. SSE 订阅队列被打满后，`message_done` 等完成事件被静默丢弃，前端卡在「干活中」或丢失尾字。
  2. 流式进度约每秒刷盘时，触发 `messages_fts_au` 反复删除并重建整条消息的全部 trigram，造成持续 SQLite 写放大。

## 2. 已证实根因与未证实范围

- **已证实**：
  - [../../internal/engine/broker.go](../../internal/engine/broker.go)：旧订阅缓冲仅 64 帧，满队直接走 `default` 静默丢帧，缺少 `lagged` 排空与 `resync` 通知。
  - [../../internal/server/sse_fs_http.go](../../internal/server/sse_fs_http.go)：逐事件 `Flush()` 放大传输开销；实测在后端合并正文 delta 或改写 `streamRev` 会在跨快照重叠时引发正文重复（`AB` → `AAB`），故仅在传输层短窗口合并 Flush，满队排空并入队单条 `resync`，由前端 [../../web/src/lib/api/sse.ts](../../web/src/lib/api/sse.ts)、[../../web/src/components/mobile/useMobileTopicSession.ts](../../web/src/components/mobile/useMobileTopicSession.ts)、[../../web/src/components/mobile/useMobileHostSync.ts](../../web/src/components/mobile/useMobileHostSync.ts) 拉齐 REST 快照。
  - [../../internal/store/search.go](../../internal/store/search.go)：旧 `messages_fts_au` 未过滤 `status != 'streaming'`；仅用 `IF NOT EXISTS` 无法升级存量库，仅监听 `content` 列会漏掉只改 `status` 的中断恢复，改为事务内重建 `ai`/`ad`/`au` 三触发器并清理旧库残留 `streaming` 索引项。
  - 同期修复 [../../internal/engine/peer.go](../../internal/engine/peer.go) 与 [../../internal/engine/stream_state.go](../../internal/engine/stream_state.go) 两处流式 `O(N²)` 字符串/rune 拷贝。
- **未证实范围 / 刻意不做**：
  - 本次 Stage 1 后端提交不含无 GPU 共享 CI 上的桌面 WebView2 绝对 FPS 断言。
  - 流式半截正文刻意待完结、失败或中断后才进入全文索引。

## 3. 逃逸原因

- 单 Agent 短消息场景无背压，无法打满 64 帧订阅缓冲。
- 既有搜索测试只校验消息最终可搜，未断言流式期间 `messages_fts` 写入数为 0，也未覆盖存量旧库触发器升级路径。

## 4. 关联回归测试与门禁

- Broker 与 SSE：
  - [../../internal/engine/broker_test.go](../../internal/engine/broker_test.go)：`TestBrokerLaggedOverflowEmitsResyncAndRecovers`、`TestBrokerGlobalOverflowEmitsGlobalScopeResync`、`TestBrokerConcurrentPublishAndSubscribeRaceFree`
  - [../../internal/server/sse_perf_test.go](../../internal/server/sse_perf_test.go)：`TestSSEFirstTokenAndNonDeltaFlushImmediately`、`TestSSEConcurrentStreamingCoalescesFlushesPreservingIndependentDeltas`、`TestSSEBrokerOverflowEmitsResyncEvent`
- FTS5 与流式缓冲：
  - [../../internal/store/fts_contract_test.go](../../internal/store/fts_contract_test.go)：`TestFTSStreamingProgressZeroIndexWrites`、`TestFTSLegacyDBMigrationCleansStreamingAndRebuildsTriggers`、`TestFTSFullLifecycleConsistency`
  - [../../internal/engine/stream_state_test.go](../../internal/engine/stream_state_test.go)：`TestTailRunesBoundaries`、`TestStreamBufferThinkingBuilderMultiSegmentConsistency`
- 前端同步与门禁：
  - [../../web/tests/sseDedup.test.ts](../../web/tests/sseDedup.test.ts)、[../../web/tests/topicStream.test.ts](../../web/tests/topicStream.test.ts)
  - [../../AGENTS.md](../../AGENTS.md)、[../../scripts/health/check.mjs](../../scripts/health/check.mjs)、[../../web/tests/perfGuard.test.ts](../../web/tests/perfGuard.test.ts)、[../../web/tests/staticStatus.test.ts](../../web/tests/staticStatus.test.ts)、[../../web/tests/frontendPerfRegressions.test.ts](../../web/tests/frontendPerfRegressions.test.ts)

## 5. 关联 Issue / PR / SHA

- Issue：`#126`（`https://github.com/meow-club/clowder-ai-air/issues/126`）
- Stage 1 后端止血：`3645c8a8311f96c5ea24bb5f08c0e679d43f4d2a`（2026-12-21）
- 关联后续阶段：Stage 2 `dfe10ef9` · Stage 3 `1ca18aeb`
