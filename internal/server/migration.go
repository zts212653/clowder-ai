package server

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"strings"

	"github.com/meow-club/clowder-ai-air/internal/accounts"
	"github.com/meow-club/clowder-ai-air/internal/engine"
	"github.com/meow-club/clowder-ai-air/internal/migration"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

const (
	dismissedKey        = "migration.legacy.dismissed"
	lastTopicSettingKey = "migration.legacy.last_topic_id"
)

func (s *Server) registerMigration() {
	s.mux.HandleFunc("GET /api/v1/migration/legacy-detect", func(w http.ResponseWriter, r *http.Request) {
		rawCandidates := migration.Detect(r.URL.Query().Get("path"))
		candidates := make([]migration.SlimSource, len(rawCandidates))
		for i, c := range rawCandidates {
			candidates[i] = c.SlimForREST()
		}
		var active *migration.SlimSource
		if len(candidates) > 0 {
			active = &candidates[0]
		}
		dismissed, err := s.store.GetSetting(r.Context(), dismissedKey)
		if err != nil {
			writeErr(w, 500, err)
			return
		}
		lastTopicID, err := s.store.GetSetting(r.Context(), lastTopicSettingKey)
		if err != nil {
			writeErr(w, 500, err)
			return
		}
		lastTopicID = strings.TrimSpace(lastTopicID)
		if lastTopicID != "" {
			if t, tErr := s.store.GetTopic(r.Context(), lastTopicID); tErr != nil || t.ID == "" {
				lastTopicID = ""
			}
		}
		writeJSON(w, 200, map[string]any{
			"found":        active != nil,
			"activeSource": active,
			"candidates":   candidates,
			"dismissed":    dismissed == "true",
			"lastTopicId":  lastTopicID,
		})
	})
	s.mux.HandleFunc("POST /api/v1/migration/dismiss", func(w http.ResponseWriter, r *http.Request) {
		if err := s.store.SetSetting(r.Context(), dismissedKey, "true"); err != nil {
			writeErr(w, 500, err)
			return
		}
		writeJSON(w, 200, map[string]bool{"dismissed": true})
	})
	s.mux.HandleFunc("POST /api/v1/migration/start", s.startMigration)
}

func (s *Server) startMigration(w http.ResponseWriter, r *http.Request) {
	var in struct{ SourceDir, LeadAgentID string }
	if err := decodeJSON(r, &in); err != nil {
		writeErr(w, 400, err)
		return
	}
	sources := migration.Detect(in.SourceDir)
	if len(sources) == 0 {
		writeErr(w, 404, errors.New("没有找到旧版数据"))
		return
	}
	ctx := r.Context()
	agents, err := s.store.ListAgents(ctx)
	if err != nil {
		writeErr(w, 500, err)
		return
	}
	lead := ""
	for _, a := range s.EvaluateAgentsReadiness(ctx, agents) {
		if a.Available && !a.RuntimeUnavailable && (in.LeadAgentID == "" || a.ID == in.LeadAgentID) {
			lead = a.ID
			break
		}
	}
	if lead == "" {
		writeJSON(w, 409, map[string]string{"code": "no_ready_agent", "error": "请先配置就绪成员"})
		return
	}
	src := sources[0]
	topic, err := s.store.CreateTopic(ctx, store.Topic{Title: "猫猫搬家 · 从旧版 Clowder AI 迁移", TitleSource: store.TitleSourceManual, Status: store.TopicIdle, LeadAgentID: lead}, nil)
	if err != nil {
		writeErr(w, 500, err)
		return
	}
	prompt := fmt.Sprintf(
		"请统筹帮我从旧版 Clowder AI（`%s`）搬家到 Clowder Air：先只读清点成员、画像、头像、项目、技能（区分用户自装 / 通用可选 / 旧版跳过）、外部 MCP、服务商与旧记忆，发拍板卡让我确认搬家范围后再动手写入。\n\n"+
			"<details>\n<summary>搬家执行指引（供猫猫小队查阅）</summary>\n\n"+
			"- **只读与安全红线**：旧目录始终只读，严禁执行其中脚本，严禁读取或输出账号、凭据、环境文件及含密钥的原文。\n"+
			"- **先清点与查重，再拍板**：运行 `clowder migrate detect \"%s\"`（需提取 `profiles/` 胶囊摘录时加 `--include-profiles`），并对照 `clowder agent list` 与 `clowder library` 查重。再用 `clowder ask` 提供「按推荐范围搬家 / 调整范围 / 取消」确认后再写入。可 `handoff` 分工，单猫也可独立完成。\n"+
			"- **目标写入命令**（遇同名/409 冲突先询问，勿静默覆盖）：\n"+
			"  - 服务商：`clowder migrate import-providers \"%s\"`（走本地审批安全导入，明文密钥不进对话）\n"+
			"  - 成员与昵称：`clowder agent create` / `clowder agent update`（改名须显式带 `--custom-name true`；同名冲突可用「昵称 · 原显示名」区分；仅迁真实用户成员，不计模板猫）\n"+
			"  - 头像：内置路径直接用映射后的 `/avatars/family/*.webp`；本地上传头像走 `clowder migrate import-avatar \"%s\" \"<旧catId>\" \"<Air成员ID>\"`（自动缩图至 160×160、≤64 KiB）；**>64 KiB 的 WebP 与 Canon 资产库头像列为非阻断待补项**，在回执中为每只待补头像成员输出可点击直达链接 `[补传头像](clowder://member/<Air成员ID>)`\n"+
			"  - 成员画像：`clowder agent profile set`（留意字段截断提示；遇 `423 Locked` 跳过并在回执说明）\n"+
			"  - 项目：`clowder project add \"<项目目录>\" \"<名称>\"`\n"+
			"  - 技能与外部 MCP：`clowder library`（写入后按需执行 `clowder library sync`）。默认仅推荐用户自装技能与非插件/非禁用外部 MCP；`optional` 通用技能迁移后提示旧相对引用（`../.cat-cafe-shared-refs/`）与工具名微调，`overlap` 重叠 MCP 仅在用户点选时导入\n"+
			"  - 记忆提炼：仅提炼获准的非敏感摘要，固定个人画像、边界与挂念写入主猫活记忆 `clowder companion memory set`，原子条目写入长尾记忆 `clowder memory save`，跨项目结构化结晶写入共享库 `clowder db`\n"+
			"- **跳过与验收**：跳过 Redis 聊天流、OAuth 会话、不支持的协议与已禁用的旧插件 MCP；完成后按**成功 / 复用 / 跳过 / 失败 / 待补**逐项回读验收并汇报回退方式。\n\n"+
			"</details>",
		src.Root, src.Root, src.Root, src.Root,
	)
	if _, err = s.engine.PostUserMessage(ctx, engine.PostInput{TopicID: topic.ID, Content: prompt, SystemGenerated: true}); err != nil {
		writeErr(w, 500, errors.Join(err, s.store.DeleteTopic(context.WithoutCancel(ctx), topic.ID)))
		return
	}
	_ = s.store.SetSetting(ctx, lastTopicSettingKey, topic.ID)
	_ = s.store.SetSetting(ctx, dismissedKey, "true")
	writeJSON(w, 201, map[string]any{"topic": topic, "source": src.SlimForREST()})
}

type providerImport struct{ s *Server }

func (providerImport) ActionType() string                          { return "migration.import_providers" }
func (providerImport) ActionLabel() string                         { return "搬家导入服务商" }
func (providerImport) DefaultWakePolicy() store.ApprovalWakePolicy { return store.ApprovalWakeAlways }

type importPlan struct {
	SourceDir string `json:"sourceDir"`
	Digest    string `json:"digest"`
}

func installedTargetLabels(targets []accounts.APIProviderTarget) (map[string]bool, []string, []string) {
	selected := map[string]bool{}
	var ids, labels []string
	for _, t := range targets {
		if !t.Installed {
			continue
		}
		id := strings.TrimSpace(t.ID)
		if id == "" || selected[id] {
			continue
		}
		selected[id] = true
		ids = append(ids, id)
		label := strings.TrimSpace(t.Label)
		if label == "" {
			label = id
		}
		labels = append(labels, label)
	}
	return selected, ids, labels
}

func (h providerImport) Validate(_ context.Context, _ store.Topic, raw json.RawMessage) (engine.ApprovalValidation, error) {
	var plan importPlan
	var result engine.ApprovalValidation
	if json.Unmarshal(raw, &plan) != nil || plan.SourceDir == "" {
		return result, errors.New("需要旧目录")
	}
	sources := migration.Detect(plan.SourceDir)
	if len(sources) == 0 {
		return result, errors.New("未找到旧数据")
	}
	src := sources[0]
	rawList, err := migration.Providers(src.Cafe, false)
	if err != nil || len(rawList) == 0 {
		return result, errors.New("没有可识别的 API 服务商配置")
	}
	list := toAccountProviderRequests(rawList)
	plan.SourceDir = src.Root
	b, _ := json.Marshal(list)
	plan.Digest = fmt.Sprintf("%x", sha256.Sum256(b))
	result.NormalizedPayload, _ = json.Marshal(plan)
	result.Title = "导入旧版 API 服务商"
	result.Summary = fmt.Sprintf("从 %s 导入 %d 个候选服务商，跳过同名项和缺少密钥的项。", src.Root, len(list))
	result.OverrideMetadata = true
	result.Preview = make([]store.ApprovalPreviewRow, 0, len(list)+2)
	result.Preview = append(result.Preview, store.ApprovalPreviewRow{Label: "旧目录", Value: src.Root})
	syncLabel := "暂存账号保险库（暂未关联同步 CLI）"
	if h.s != nil && h.s.accountsManager() != nil {
		if _, _, labels := installedTargetLabels(h.s.accountsManager().ProviderTargets()); len(labels) > 0 {
			syncLabel = strings.Join(labels, "、")
		}
	}
	result.Preview = append(result.Preview, store.ApprovalPreviewRow{Label: "自动同步目标", Value: syncLabel})
	for _, p := range list {
		val := p.Protocol
		if u, err := url.Parse(strings.TrimSpace(p.BaseURL)); err == nil && u.Scheme != "" && u.Host != "" {
			val = fmt.Sprintf("%s · %s://%s", val, u.Scheme, u.Host)
		}
		if len(p.Models) > 0 {
			val = fmt.Sprintf("%s (%d 模型)", val, len(p.Models))
		}
		result.Preview = append(result.Preview, store.ApprovalPreviewRow{Label: p.Name, Value: val})
	}
	return result, nil
}

func (h providerImport) Execute(ctx context.Context, a store.Approval) (any, string, error) {
	var plan importPlan
	if err := json.Unmarshal([]byte(a.PayloadJSON), &plan); err != nil {
		return nil, "", err
	}
	if h.s.accountsManager() == nil {
		return nil, "", errors.New("账号管理未就绪")
	}
	src := migration.Detect(plan.SourceDir)
	if len(src) == 0 {
		return nil, "", errors.New("旧目录已不存在")
	}
	rawList, err := migration.Providers(src[0].Cafe, true)
	if err != nil {
		return nil, "", errors.New("无法读取旧版配置或凭据")
	}
	list := toAccountProviderRequests(rawList)
	keys := make([]string, len(list))
	for i := range list {
		keys[i] = list[i].APIKey
		list[i].APIKey = ""
	}
	b, _ := json.Marshal(list)
	if fmt.Sprintf("%x", sha256.Sum256(b)) != plan.Digest {
		return nil, "", errors.New("服务商配置已变化，请重新审批")
	}
	return importProviders(ctx, h.s.accountsManager(), list, keys)
}

func toAccountProviderRequests(in []migration.ImportedProvider) []accounts.CreateAPIProviderRequest {
	out := make([]accounts.CreateAPIProviderRequest, len(in))
	for i, p := range in {
		out[i] = accounts.CreateAPIProviderRequest{
			Name:     p.Name,
			Protocol: p.Protocol,
			BaseURL:  p.BaseURL,
			Models:   p.Models,
			APIKey:   p.APIKey,
		}
	}
	return out
}

type providerVault interface {
	List(context.Context) accounts.ListSnapshot
	ProviderTargets() []accounts.APIProviderTarget
	CreateProvider(context.Context, accounts.CreateAPIProviderRequest) (accounts.APIProviderView, error)
}

type providerImportFailure struct {
	Name  string `json:"name"`
	Error string `json:"error"`
}

func redactSecret(msg, secret string) string {
	s := strings.TrimSpace(secret)
	if s == "" {
		return msg
	}
	return strings.ReplaceAll(msg, s, "[REDACTED]")
}

func importProviders(ctx context.Context, vault providerVault, list []accounts.CreateAPIProviderRequest, keys []string) (any, string, error) {
	seen := map[string]bool{}
	for _, p := range vault.List(ctx).Providers {
		seen[strings.ToLower(p.Name)] = true
	}
	targets, targetIDs, targetLabels := installedTargetLabels(vault.ProviderTargets())
	n := 0
	skipped := 0
	var failures []providerImportFailure
	for i, p := range list {
		name := strings.ToLower(p.Name)
		if seen[name] || len(strings.TrimSpace(keys[i])) < 6 {
			skipped++
			continue
		}
		p.APIKey = keys[i]
		if len(targets) > 0 {
			p.Targets = targets
		}
		if _, err := vault.CreateProvider(ctx, p); err != nil {
			failures = append(failures, providerImportFailure{
				Name:  p.Name,
				Error: redactSecret(err.Error(), keys[i]),
			})
			continue
		}
		seen[name] = true
		n++
	}
	if n == 0 && len(failures) > 0 {
		return nil, "", fmt.Errorf("服务商导入失败（%d 个）：%s", len(failures), failures[0].Error)
	}
	summary := fmt.Sprintf("已导入 %d 个，跳过 %d 个", n, skipped)
	if len(failures) > 0 {
		summary += fmt.Sprintf("，失败 %d 个（首条原因：%s）", len(failures), failures[0].Error)
	}
	if n > 0 {
		if len(targetLabels) > 0 {
			summary += fmt.Sprintf("，已同步至 %s", strings.Join(targetLabels, "、"))
		} else {
			summary += "（已存入账号保险库，暂未关联同步 CLI）"
		}
	}
	res := map[string]any{
		"imported": n,
		"skipped":  skipped,
		"failed":   len(failures),
		"targets":  targetIDs,
	}
	if len(failures) > 0 {
		res["failures"] = failures
	}
	return res, summary, nil
}
