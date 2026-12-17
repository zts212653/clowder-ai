---
name: legacy-data-migration
description: >-
  旧版数据迁移：只读盘点、确认映射并受控导入。
  Use when: 迁回旧数据。Not for: 新建/手改旧库。Output: 报告。
---

# 旧版数据迁移助手

Host 已注入本 skill 全文、`sourceId`、旧源摘要与 API base；无需本地找 skill。

## 旧目录地图与只读铁律

旧 root：`data/redis`（消息等；AOF `appendonly.aof`/`appendonlydir/`）、`project/`（`cat-template.json`、`.cat-cafe/cat-catalog.json` 角色/模型、`memories*.json`、`phrases*.json`）、`uploads/`（附件）；不读 `data/plugins`/`plugin-host`/锁/旧日志。

**只读铁律**：绝不写/改名/删除旧源任何文件；绝不用旧目录启动/重启 Redis。仅 Host 只读镜像 reader（临时副本 + shadow Redis）与受控 importer 可写入新 slot。

## 盘点

同源调用（base 见 Host 注入）；owner 会话鉴权（已带；终端补 `X-Cat-Cafe-User: <ownerUserId>`）。

- `GET /api/legacy-migration/sources` → `{activeEpoch, detected, sources[]}`（含 id/epoch/dismissed/roleCount 等）。
- `POST /api/legacy-migration/scan` body `{"sourceId":"<sourceId>"}` → `{sources:[{id,epoch,roles,threads,diagnostics,excluded}], availableModels}`。

scan 只读（临时 shadow Redis）。`roles` 含 `legacyModel/modelAvailable/recommendedModel`；`threads` 含消息；`diagnostics.skippedRecords` 列损坏记录。

## 模型映射

旧模型下线/不可用（`modelAvailable:false`）：列出 `legacyModel → recommendedModel` 请用户确认后再导入，不静默替换或丢角色；保留 `systemPrompt`/`skills`。`modelMapping` 填确认的目标模型。

## 导入：`POST /api/legacy-migration/import-bundle`

body 为裸 bundle（`{"bundle":{...},"async":true}` → 202 `{jobId}`；查 `GET /api/legacy-migration/jobs/:jobId`）：

```json
{"sourceId":"src-1","copyAttachments":true,"roles":[{"legacyId":"c1","name":"旧猫","legacyModel":"claude-2.1","modelMapping":"claude-4","systemPrompt":"原文","skills":["tdd"]}],"threads":[{"legacyId":"t-1","messages":[{"from":{"kind":"user"},"content":"hi"},{"from":{"kind":"agent","catId":"c1"},"content":"ok"}]}]}
```

消息可带 `attachments:[{"path":"uploads/a.png"}]`（相对旧源 root，越界 400）。

响应：`imported`（各实体计数+total）、`skipped`、`duplicates`、`skippedItems`（`[{entityKind,legacyId,reason}]`）、`report`。按 `sourceId+legacyId` 记账，重跑幂等：已导入项计 `duplicates`，不重复建角色/会话；损坏记录进 `skippedItems` 并继续。

## 推荐流程

1. 盘点（`sources`→`scan`），汇报旧角色、离线模型及替换建议、旧会话、损坏记录。
2. 请用户确认模型映射与会话范围；可先试迁 1 条会话，确认后批量导入。
3. 汇报 `imported/skipped/duplicates/skippedItems`（含损坏原因）。
4. `POST /api/legacy-migration/start-session` 无需调用（Host 已注入 skill 与 `sourceId`）；`POST /api/legacy-migration/dismiss` 仅当用户要求忽略时调用。
