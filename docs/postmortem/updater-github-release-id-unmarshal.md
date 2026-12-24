# 公开自动更新解析 GitHub Release 数字 ID 失败逃逸（v2.0.42–v2.0.47）

> 关联：Commit `79870ff7` · `origin/main` SHA：`79870ff7f715270615d359110f40b1fec084b964` · 日期：2026-12-21

## 1. 最小复现

- **前置条件**：运行 `v2.0.42` 至 `v2.0.47` 任意版本的桌面端或 CLI，未启用插件自定义更新源，走默认公开 GitHub Releases 更新主链路。
- **触发步骤**：执行 `clowder update --check`、桌面端点击「检查更新」或调用 `POST /api/v1/update/check`。
- **实机现象**：请求 `api.github.com/repos/meow-club/clowder-ai-air/releases/latest` 后立即报错退出：`json: cannot unmarshal number into Go struct field Release.id of type string`，导致 `v2.0.42`–`v2.0.47` 无法通过应用内更新自救升级到 `v2.0.48`。

## 2. 已证实根因与未证实范围

- **已证实**：
  - [../../internal/updater/release.go](../../internal/updater/release.go) 中的 `Release` 与 `Asset` 结构体同时承担「直接反序列化 GitHub Releases REST API 原始 JSON」和「内存传递/插件自定义更新源通用模型」两项职责。
  - `1529a72b`（`v2.0.42`）为接入插件自定义应用更新源透传字符串 ID，直接向 `Release` 与 `Asset` 新增了 `ID string`（`json:"id,omitempty"`）。
  - 真实 GitHub Releases API 返回的 `release.id` 与 `asset.id` 均为 JSON 整数（此前因结构体无 `ID` 字段而被 `encoding/json` 静默忽略）；新增 `string` 字段后强类型解码必败。
- **修复与加固落点**：
  - [../../internal/updater/release.go](../../internal/updater/release.go)：`Release.UnmarshalJSON` / `Asset.UnmarshalJSON` 统一兼容数字、字符串与 `null` ID，并在结构体声明处写明主链路契约约束。
  - [../../internal/plugins/app_update.go](../../internal/plugins/app_update.go)：插件更新源侧同步兼容数字/字符串 ID。
  - [../../scripts/verify-public-release.mjs](../../scripts/verify-public-release.mjs)：发布后匿名隔离验收新增真实 `POST /api/v1/update/check` 主链路核验。
- **未证实范围 / 刻意不做**：
  - 不为插件源另起独立下载安装管线，保持共用 `updater.Release` 简洁结构，以完整真实上游载荷契约门禁和发布后真实更新检查双层兜底。

## 3. 逃逸原因

- 既有单测 [../../internal/updater/updater_test.go](../../internal/updater/updater_test.go) 的 mock GitHub Release JSON 均省略了 `"id"` 字段，Go 解码器对缺失字段静默放行，单测全绿。
- 开发验证聚焦插件自定义更新源（返回字符串 ID），改共用结构体后未对着真实 GitHub Releases API 实测默认公开主链路。
- 早期发布后隔离验收（PR `#156`）仅由脚本自行查询最新 tag 并核验健康检查与基础读写，未调用发布二进制自身的更新检查接口。

## 4. 关联回归测试与门禁

- 完整真实 GitHub API 契约与反射字段门禁 [../../internal/updater/github_contract_test.go](../../internal/updater/github_contract_test.go)：
  - `TestGitHubReleasePrimaryUpdateContract`、`TestReleaseAndAssetJSONContractGuard`
- 数字/字符串/空 ID 兼容单测：
  - [../../internal/updater/updater_test.go](../../internal/updater/updater_test.go)：`TestFetchReleaseAndReleasesAcceptNumericAndStringIDs`
  - [../../internal/plugins/app_update_test.go](../../internal/plugins/app_update_test.go)：`TestAppUpdateReleaseAndAssetAcceptNumericIDs`
- 发布后匿名真装主链路验收：
  - [../../scripts/verify-public-release.mjs](../../scripts/verify-public-release.mjs)（`verifyPublicUpdateCheck` / `verifyUpdateCheckResponse`）与 [../../scripts/verify-public-release.test.mjs](../../scripts/verify-public-release.test.mjs)

## 5. 关联 Issue / PR / SHA

- 引入 Commit：`1529a72bdb2d4ef02398fc74e7236c8c725d3336`（2026-12-21，`v2.0.42`）
- 修复 Commit：`79870ff7f715270615d359110f40b1fec084b964`（2026-12-21，`v2.0.48`）
- 日期：`2026-12-21`
