package server

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/elevate"
	"github.com/meow-club/clowder-ai-air/internal/engine"
	"github.com/meow-club/clowder-ai-air/internal/relay"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

const (
	elevateOptionOnce        = "once"
	elevateOptionSession5m   = "session_5m"
	elevateStoredOutputLimit = 16 * 1024
	elevateSummarySnippetMax = 2400
)

type windowsElevatePayload struct {
	Command    string   `json:"command"`
	Args       []string `json:"args,omitempty"`
	Cwd        string   `json:"cwd,omitempty"`
	TimeoutSec int      `json:"timeoutSec,omitempty"`
	Reason     string   `json:"reason,omitempty"`
}

type windowsElevateExecResult struct {
	ExitCode         int    `json:"exitCode"`
	Stdout           string `json:"stdout,omitempty"`
	Stderr           string `json:"stderr,omitempty"`
	StdoutTruncated  bool   `json:"stdoutTruncated,omitempty"`
	StderrTruncated  bool   `json:"stderrTruncated,omitempty"`
	DurationMs       int64  `json:"durationMs"`
	SessionGranted   bool   `json:"sessionGranted,omitempty"`
	SessionReused    bool   `json:"sessionReused,omitempty"`
	SessionExpiresAt string `json:"sessionExpiresAt,omitempty"`
}

type windowsElevateApprovalHandler struct {
	server *Server
}

func (*windowsElevateApprovalHandler) ActionType() string  { return store.ActionWindowsElevate }
func (*windowsElevateApprovalHandler) ActionLabel() string { return "管理员提权" }
func (*windowsElevateApprovalHandler) DefaultWakePolicy() store.ApprovalWakePolicy {
	return store.ApprovalWakeAlways
}

func (h *windowsElevateApprovalHandler) Validate(_ context.Context, tp store.Topic, raw json.RawMessage) (engine.ApprovalValidation, error) {
	if h.server == nil || h.server.elevate == nil || !h.server.elevate.Supported() {
		return engine.ApprovalValidation{}, elevate.ErrUnsupported
	}
	if tp.EndlessMode || tp.FreshLoopMode {
		return engine.ApprovalValidation{}, errors.New("当前话题处于自动循环模式，禁止使用管理员提权")
	}
	var in windowsElevatePayload
	if err := json.Unmarshal([]byte(strings.TrimSpace(string(raw))), &in); err != nil {
		return engine.ApprovalValidation{}, errors.New("Windows 管理员提权参数格式无效")
	}
	norm, err := normalizeElevatePayload(tp, in)
	if err != nil {
		return engine.ApprovalValidation{}, err
	}
	reason, _ := store.ClipRunes(strings.TrimSpace(in.Reason), 140)
	normalizedJSON, err := json.Marshal(windowsElevatePayload{
		Command:    norm.Command,
		Args:       norm.Args,
		Cwd:        norm.Cwd,
		TimeoutSec: int(norm.Timeout.Seconds()),
		Reason:     reason,
	})
	if err != nil {
		return engine.ApprovalValidation{}, err
	}

	displayCmd := elevate.FormatCommandDisplay(norm.Command, norm.Args)
	if len([]rune(displayCmd)) > store.MaxSummaryRunes {
		return engine.ApprovalValidation{}, fmt.Errorf("提权命令总长度超出 %d 字符展示上限，为防隐藏参数无法直接审批；请缩短命令或改写为脚本文件后再执行", store.MaxSummaryRunes)
	}
	titleCmd, _ := store.ClipRunes(displayCmd, 72)
	preview := []store.ApprovalPreviewRow{
		{
			Label: "风险",
			Value: "将以 Windows 管理员身份执行；批准后会弹出系统 UAC 确认窗口",
			Tone:  "risk",
		},
		{Label: "执行命令", Value: displayCmd, Mono: true},
	}
	if reason != "" {
		preview = append(preview, store.ApprovalPreviewRow{Label: "用途", Value: reason})
	}
	if norm.Cwd != "" {
		preview = append(preview, store.ApprovalPreviewRow{Label: "工作目录", Value: norm.Cwd, Mono: true})
	}
	preview = append(preview, store.ApprovalPreviewRow{
		Label: "超时上限",
		Value: fmt.Sprintf("%d 秒", int(norm.Timeout.Seconds())),
	})

	return engine.ApprovalValidation{
		Title:             "管理员权限执行：" + titleCmd,
		Summary:           "需要 Windows 管理员权限运行上述命令；确认后将由本机弹出 UAC 框并回传完整输出。",
		Preview:           preview,
		NormalizedPayload: normalizedJSON,
		OverrideMetadata:  true,
	}, nil
}

func (h *windowsElevateApprovalHandler) Preflight(ctx context.Context, approval store.Approval, _ engine.ApprovalPreflightRequest) error {
	if h.server == nil || h.server.elevate == nil || !h.server.elevate.Supported() {
		return elevate.ErrUnsupported
	}
	tp, err := h.server.store.GetTopic(ctx, approval.TopicID)
	if err != nil {
		return err
	}
	if tp.EndlessMode || tp.FreshLoopMode {
		return errors.New("当前话题已切换为自动循环模式，禁止批准或启动管理员提权")
	}
	return nil
}

func (h *windowsElevateApprovalHandler) Execute(ctx context.Context, approval store.Approval) (any, string, error) {
	if h.server == nil || h.server.elevate == nil || !h.server.elevate.Supported() {
		return nil, "", elevate.ErrUnsupported
	}
	var in windowsElevatePayload
	if err := json.Unmarshal([]byte(strings.TrimSpace(approval.PayloadJSON)), &in); err != nil {
		return nil, "", errors.New("解析提权命令参数失败")
	}
	req, err := elevate.NormalizeRequest(elevate.ExecRequest{
		Command: in.Command,
		Args:    in.Args,
		Cwd:     in.Cwd,
		Timeout: time.Duration(in.TimeoutSec) * time.Second,
	})
	if err != nil {
		return nil, "", err
	}

	opt := strings.ToLower(strings.TrimSpace(engine.ResolveOptionsFromContext(ctx).Option))
	var outcome elevate.RunOutcome
	var runErr error
	if opt == elevateOptionSession5m {
		outcome, runErr = h.server.elevate.RunOrGrant(ctx, approval.TopicID, approval.DecidedBy, elevate.DefaultSessionTTL, req)
	} else {
		outcome, runErr = h.server.elevate.RunOnce(ctx, approval.TopicID, req)
	}
	return buildElevateApprovalOutcome(outcome, runErr)
}

func normalizeElevatePayload(tp store.Topic, in windowsElevatePayload) (elevate.ExecRequest, error) {
	cwd := strings.TrimSpace(in.Cwd)
	if cwd == "" && len(tp.Projects) > 0 {
		cwd = strings.TrimSpace(tp.Projects[0].Path)
	}
	if cwd != "" {
		cleaned := filepath.Clean(cwd)
		info, err := os.Stat(cleaned)
		if err != nil {
			return elevate.ExecRequest{}, fmt.Errorf("工作目录不存在或无法访问: %w", err)
		}
		if !info.IsDir() {
			return elevate.ExecRequest{}, errors.New("工作目录必须是文件夹")
		}
		cwd = cleaned
	}
	var timeout time.Duration
	if in.TimeoutSec > 0 {
		timeout = time.Duration(in.TimeoutSec) * time.Second
	}
	return elevate.NormalizeRequest(elevate.ExecRequest{
		Command: in.Command,
		Args:    in.Args,
		Cwd:     cwd,
		Timeout: timeout,
	})
}

func buildElevateApprovalOutcome(outcome elevate.RunOutcome, runErr error) (any, string, error) {
	if runErr != nil && outcome.Result.Stdout == "" && outcome.Result.Stderr == "" && outcome.Result.DurationMs == 0 {
		return nil, "", runErr
	}
	resObj := toStoredElevateResult(outcome)
	summary := formatElevateSummary(outcome)
	if runErr != nil {
		if snippet := formatElevateOutputSnippet(outcome.Result); snippet != "" {
			return resObj, summary, fmt.Errorf("%s\n%s", runErr.Error(), snippet)
		}
		return resObj, summary, runErr
	}
	if outcome.Result.ExitCode != 0 {
		errMsg := fmt.Sprintf("命令以退出码 %d 结束（耗时 %.1fs）", outcome.Result.ExitCode, float64(outcome.Result.DurationMs)/1000.0)
		if snippet := formatElevateOutputSnippet(outcome.Result); snippet != "" {
			errMsg += "\n" + snippet
		}
		return resObj, summary, errors.New(errMsg)
	}
	return resObj, summary, nil
}

func toStoredElevateResult(outcome elevate.RunOutcome) windowsElevateExecResult {
	stdout, outTrunc := store.ClipBytes(outcome.Result.Stdout, elevateStoredOutputLimit)
	stderr, errTrunc := store.ClipBytes(outcome.Result.Stderr, elevateStoredOutputLimit)
	out := windowsElevateExecResult{
		ExitCode:        outcome.Result.ExitCode,
		Stdout:          stdout,
		Stderr:          stderr,
		StdoutTruncated: outcome.Result.StdoutTruncated || outTrunc,
		StderrTruncated: outcome.Result.StderrTruncated || errTrunc,
		DurationMs:      outcome.Result.DurationMs,
		SessionGranted:  outcome.SessionGranted,
		SessionReused:   outcome.SessionReused,
	}
	if outcome.Session != nil {
		out.SessionExpiresAt = outcome.Session.ExpiresAt.UTC().Format(time.RFC3339)
	}
	return out
}

func formatElevateSummary(outcome elevate.RunOutcome) string {
	head := fmt.Sprintf("退出码 %d · 耗时 %.1fs", outcome.Result.ExitCode, float64(outcome.Result.DurationMs)/1000.0)
	if outcome.SessionGranted && outcome.Session != nil {
		head += fmt.Sprintf(" · 本话题管理员会话已开启（约 %d 分钟，可随时收回）", max(1, (outcome.Session.RemainingSec+59)/60))
	} else if outcome.SessionReused {
		head += " · 复用本话题管理员会话"
	}
	snippet := formatElevateOutputSnippet(outcome.Result)
	if snippet == "" {
		return head
	}
	return head + "\n" + snippet
}

func formatElevateOutputSnippet(res elevate.ExecResult) string {
	var parts []string
	if s := strings.TrimSpace(res.Stdout); s != "" {
		clipped, trunc := store.ClipRunes(s, elevateSummarySnippetMax)
		if trunc || res.StdoutTruncated {
			clipped += "\n...(stdout 已截断)"
		}
		parts = append(parts, "stdout:\n"+clipped)
	}
	if s := strings.TrimSpace(res.Stderr); s != "" {
		clipped, trunc := store.ClipRunes(s, elevateSummarySnippetMax/2)
		if trunc || res.StderrTruncated {
			clipped += "\n...(stderr 已截断)"
		}
		parts = append(parts, "stderr:\n"+clipped)
	}
	return strings.Join(parts, "\n")
}

// --- Local-only HTTP endpoints for `clowder elevate` and live session status ---

type elevateRunRequest struct {
	TopicID     string   `json:"topicId"`
	FromAgentID string   `json:"fromAgentId"`
	Title       string   `json:"title"`
	Summary     string   `json:"summary"`
	Command     string   `json:"command"`
	Args        []string `json:"args"`
	Cwd         string   `json:"cwd"`
	TimeoutSec  int      `json:"timeoutSec"`
}

func (s *Server) SetElevateManager(m *elevate.Manager) {
	if m == nil {
		m = elevate.NewManager()
	}
	s.elevate = m
	s.bindElevateCallbacks()
}

func (s *Server) bindElevateCallbacks() {
	if s.elevate == nil {
		return
	}
	s.elevate.SetOnSessionChange(func(topicID string) {
		if s.engine == nil || s.engine.Broker() == nil {
			return
		}
		info, active := s.elevate.SessionForTopic(topicID)
		payload := map[string]any{
			"topicId": topicID,
			"active":  active,
		}
		if active {
			payload["session"] = info
		}
		ev := engine.SSEEvent{Type: "elevate_session_updated", Data: payload}
		if topicID != "" {
			s.engine.Broker().Publish(topicID, ev)
		}
		s.engine.Broker().Publish(engine.GlobalTopicKey, ev)
	})
}

func (s *Server) revokeElevateTopic(topicID string) {
	if s.elevate != nil && strings.TrimSpace(topicID) != "" {
		s.elevate.RevokeTopic(topicID)
	}
}

func (s *Server) handleElevateRun(w http.ResponseWriter, r *http.Request) {
	if relay.IsRemoteTunnel(r.Context()) || !isLoopbackRequest(r) {
		writeErr(w, http.StatusForbidden, errors.New("elevate endpoint is only available on localhost"))
		return
	}
	if s.elevate == nil || !s.elevate.Supported() {
		writeErr(w, http.StatusBadRequest, elevate.ErrUnsupported)
		return
	}
	var body elevateRunRequest
	if err := decodeJSON(r, &body); err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	topicID, ok := s.resolveOptionalTopicID(r.Context(), w, body.TopicID)
	if !ok {
		return
	}
	if topicID == "" {
		writeErr(w, http.StatusBadRequest, errors.New("topicId 不能为空"))
		return
	}
	tp, err := s.store.GetTopic(r.Context(), topicID)
	if err != nil {
		writeErrOrNotFound(w, http.StatusBadRequest, err)
		return
	}
	if tp.Archived {
		writeErr(w, http.StatusBadRequest, errors.New("话题已归档，无法执行管理员提权命令"))
		return
	}
	if tp.EndlessMode || tp.FreshLoopMode {
		writeErr(w, http.StatusBadRequest, errors.New("当前话题处于自动循环模式，禁止使用管理员提权"))
		return
	}
	req, err := normalizeElevatePayload(tp, windowsElevatePayload{
		Command:    body.Command,
		Args:       body.Args,
		Cwd:        body.Cwd,
		TimeoutSec: body.TimeoutSec,
	})
	if err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}

	reason := strings.TrimSpace(body.Title)
	if reason == "" {
		reason = strings.TrimSpace(body.Summary)
	}
	payloadRaw, _ := json.Marshal(windowsElevatePayload{
		Command:    req.Command,
		Args:       req.Args,
		Cwd:        req.Cwd,
		TimeoutSec: int(req.Timeout.Seconds()),
		Reason:     reason,
	})

	createIn := engine.CreateApprovalInput{
		TopicID:     topicID,
		FromAgentID: strings.TrimSpace(body.FromAgentID),
		Kind:        store.ApprovalKindAction,
		ActionType:  store.ActionWindowsElevate,
		Title:       strings.TrimSpace(body.Title),
		Summary:     strings.TrimSpace(body.Summary),
		Payload:     payloadRaw,
	}

	// Pre-validate sender, topic state, and approval contract BEFORE reusing any active
	// elevated session so unknown/deleted senders or over-limit commands never execute
	// and never skip audit logging.
	prepared, err := s.engine.PrepareSilentApprovedAction(r.Context(), createIn)
	if err != nil {
		writeErrOrNotFound(w, http.StatusBadRequest, err)
		return
	}

	// Fast path: if this topic already has an active short-lived elevated session,
	// execute immediately without another approval card or UAC prompt, and commit
	// the pre-validated silent audit record.
	if outcome, used, runErr := s.elevate.TryRunInSession(r.Context(), topicID, req); used {
		resObj, summary, evalErr := buildElevateApprovalOutcome(outcome, runErr)
		execStatus := store.ApprovalExecSucceeded
		execErrMsg := ""
		if evalErr != nil {
			execStatus = store.ApprovalExecFailed
			execErrMsg = evalErr.Error()
		}
		if _, auditErr := s.engine.CommitSilentApprovedAction(
			context.WithoutCancel(r.Context()),
			prepared,
			engine.ElevateSessionAutoDecider,
			execStatus,
			resObj,
			summary,
			execErrMsg,
		); auditErr != nil {
			writeErr(w, http.StatusInternalServerError, fmt.Errorf("记录管理员提权审计日志失败: %w", auditErr))
			return
		}
		if errors.Is(runErr, elevate.ErrSessionExpired) || errors.Is(runErr, elevate.ErrCanceled) {
			writeErr(w, http.StatusConflict, runErr)
			return
		}
		resp := map[string]any{
			"status":  "executed",
			"result":  outcome.Result,
			"session": outcome.Session,
		}
		if runErr != nil {
			resp["error"] = runErr.Error()
		}
		writeJSON(w, http.StatusOK, resp)
		return
	}

	// Cold path: create a standard human-gated approval card in this topic.
	created, err := s.engine.CreateApproval(r.Context(), createIn)
	if err != nil {
		writeErrOrNotFound(w, http.StatusBadRequest, err)
		return
	}
	writeJSON(w, http.StatusAccepted, map[string]any{
		"status":   "approval_pending",
		"approval": engine.SanitizeApprovalForPublic(created),
	})
}

func (s *Server) handleGetElevateSession(w http.ResponseWriter, r *http.Request) {
	if relay.IsRemoteTunnel(r.Context()) || !isLoopbackRequest(r) {
		writeErr(w, http.StatusForbidden, errors.New("elevate endpoint is only available on localhost"))
		return
	}
	supported := s.elevate != nil && s.elevate.Supported()
	topicID := strings.TrimSpace(r.URL.Query().Get("topicId"))
	resp := map[string]any{
		"supported": supported,
		"active":    false,
	}
	if !supported {
		resp["sessions"] = []elevate.SessionInfo{}
		writeJSON(w, http.StatusOK, resp)
		return
	}
	if topicID != "" {
		if info, ok := s.elevate.SessionForTopic(topicID); ok {
			resp["active"] = true
			resp["session"] = info
		}
		writeJSON(w, http.StatusOK, resp)
		return
	}
	sessions := s.elevate.ListSessions()
	resp["active"] = len(sessions) > 0
	resp["sessions"] = sessions
	writeJSON(w, http.StatusOK, resp)
}

func (s *Server) handleRevokeElevateSession(w http.ResponseWriter, r *http.Request) {
	if relay.IsRemoteTunnel(r.Context()) || !isLoopbackRequest(r) {
		writeErr(w, http.StatusForbidden, errors.New("elevate endpoint is only available on localhost"))
		return
	}
	if s.elevate == nil {
		writeJSON(w, http.StatusOK, map[string]any{"revoked": false, "count": 0})
		return
	}
	topicID := strings.TrimSpace(r.URL.Query().Get("topicId"))
	if topicID != "" {
		revoked := s.elevate.RevokeTopic(topicID)
		count := 0
		if revoked {
			count = 1
		}
		writeJSON(w, http.StatusOK, map[string]any{"revoked": revoked, "count": count})
		return
	}
	n := s.elevate.RevokeAll()
	writeJSON(w, http.StatusOK, map[string]any{"revoked": n > 0, "count": n})
}
