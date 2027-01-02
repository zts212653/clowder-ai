package server

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	goruntime "runtime"
	"strconv"
	"strings"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/applog"
	"github.com/meow-club/clowder-ai-air/internal/netproxy"
	"github.com/meow-club/clowder-ai-air/internal/plugins"
	"github.com/meow-club/clowder-ai-air/internal/procutil"
	"github.com/meow-club/clowder-ai-air/internal/runtime"
)

const (
	feedbackRepo               = "zts212653/clowder-ai"
	feedbackGitHubHost         = "github.com"
	feedbackRecordsLimit       = 50
	feedbackGHSubmitTimeout    = 60 * time.Second
	feedbackGHStatusTimeout    = 5 * time.Second
	feedbackLogTailBytes       = 64 * 1024
	feedbackLogLineLimit       = 6
	feedbackLogLineMaxRunes    = 400
	feedbackLogSummaryMaxRunes = 1800
)

var errFeedbackGHUnavailable = errors.New("gh cli unavailable")

type feedbackRecord struct {
	Number             int    `json:"number"`
	URL                string `json:"url"`
	Title              string `json:"title"`
	Type               string `json:"type"`
	CreatedAt          string `json:"createdAt"`
	State              string `json:"state,omitempty"`
	StateUpdatedAt     string `json:"stateUpdatedAt,omitempty"`
	AnalysisTopicID    string `json:"analysisTopicId,omitempty"`
	AnalysisTopicTitle string `json:"analysisTopicTitle,omitempty"`
}

type feedbackHistoryFile struct {
	Records []feedbackRecord `json:"records"`
}

type feedbackStatusResponse struct {
	Version        string           `json:"version"`
	OS             string           `json:"os"`
	PluginID       string           `json:"pluginId,omitempty"`
	Provider       string           `json:"provider,omitempty"`
	Repo           string           `json:"repo,omitempty"`
	RepoURL        string           `json:"repoUrl,omitempty"`
	IssuesURL      string           `json:"issuesUrl,omitempty"`
	NewIssueURL    string           `json:"newIssueUrl,omitempty"`
	CLIName        string           `json:"cliName,omitempty"`
	CLIInstallURL  string           `json:"cliInstallUrl,omitempty"`
	CLIInstallHint string           `json:"cliInstallHint,omitempty"`
	CLILoginCmd    string           `json:"cliLoginCmd,omitempty"`
	CLIInstalled   bool             `json:"cliInstalled"`
	CLILoggedIn    bool             `json:"cliLoggedIn"`
	GHInstalled    bool             `json:"ghInstalled"`
	GHLoggedIn     bool             `json:"ghLoggedIn"`
	CanBrowserAuth bool             `json:"canBrowserAuth,omitempty"`
	AuthLabel      string           `json:"authLabel,omitempty"`
	AuthMethod     string           `json:"authMethod,omitempty"`
	AuthExpired    bool             `json:"authExpired,omitempty"`
	AuthMessage    string           `json:"authMessage,omitempty"`
	DirectReady    bool             `json:"directReady"`
	Records        []feedbackRecord `json:"records"`
}

type feedbackLogSummaryResponse struct {
	LogSummary string `json:"logSummary"`
}

type feedbackSubmitBody struct {
	Type               string `json:"type"`
	Title              string `json:"title"`
	Description        string `json:"description"`
	IncludeVersion     *bool  `json:"includeVersion"`
	IncludeOS          *bool  `json:"includeOS"`
	AnalysisTopicID    string `json:"analysisTopicId"`
	AnalysisTopicTitle string `json:"analysisTopicTitle"`
}

type feedbackSubmitResponse struct {
	Record       feedbackRecord `json:"record"`
	HistorySaved bool           `json:"historySaved"`
}

type preparedFeedback struct {
	Type               string
	Title              string
	Body               string
	AnalysisTopicID    string
	AnalysisTopicTitle string
}

// SetFeedbackDataPath points feedback history and server-log summaries at the
// active instance data path (the SQLite db path). Both artifacts stay alongside it.
func (s *Server) SetFeedbackDataPath(dataPath string) {
	dataPath = strings.TrimSpace(dataPath)
	s.diagnostics.feedback.mu.Lock()
	s.diagnostics.feedback.dataPath = dataPath
	s.diagnostics.feedback.mu.Unlock()
}

func (s *Server) feedbackDataPath() string {
	s.diagnostics.feedback.mu.Lock()
	defer s.diagnostics.feedback.mu.Unlock()
	return strings.TrimSpace(s.diagnostics.feedback.dataPath)
}

func (s *Server) feedbackArtifactPaths() (logPath, recordsPath string) {
	dataPath := s.feedbackDataPath()
	if dataPath == "" {
		return "", ""
	}
	dir := filepath.Dir(dataPath)
	return filepath.Join(dir, "server.log"), filepath.Join(dir, "feedback.json")
}

func (s *Server) activeFeedbackProvider() (plugins.ActiveFeedbackProvider, bool) {
	pm := s.pluginsManager()
	if pm == nil {
		return plugins.ActiveFeedbackProvider{}, false
	}
	return pm.ActiveFeedbackProvider()
}

func defaultFeedbackStatusMeta() feedbackStatusResponse {
	base := "https://" + feedbackGitHubHost + "/" + feedbackRepo
	return feedbackStatusResponse{
		Provider:      "GitHub",
		Repo:          feedbackRepo,
		RepoURL:       base,
		IssuesURL:     base + "/issues",
		NewIssueURL:   base + "/issues/new",
		CLIName:       "gh",
		CLIInstallURL: "https://cli.github.com/",
		CLILoginCmd:   "gh auth login",
	}
}

func (s *Server) handleFeedbackStatus(w http.ResponseWriter, r *http.Request) {
	if !isOwnerControlRequest(r) {
		writeErr(w, http.StatusForbidden, errors.New("feedback endpoint is only available on localhost"))
		return
	}
	var resp feedbackStatusResponse
	if prov, ok := s.activeFeedbackProvider(); ok {
		statusRes, err := prov.ProbeStatusDetail(r.Context())
		if err != nil {
			applog.Warn("feedback", "plugin.status_failed", "plugin", prov.PluginID, "err", applog.Clip(err.Error(), 160))
		}
		if statusRes.AuthExpired {
			_ = prov.ClearAuthSession()
		}
		repoURL := strings.TrimSpace(prov.Spec.RepoURL)
		issuesURL := strings.TrimSpace(prov.Spec.IssuesURL)
		if issuesURL == "" && repoURL != "" {
			issuesURL = strings.TrimRight(repoURL, "/") + "/issues"
		}
		newIssueURL := strings.TrimSpace(prov.Spec.NewIssueURL)
		if newIssueURL == "" && issuesURL != "" {
			newIssueURL = strings.TrimRight(issuesURL, "/") + "/new"
		}
		cliLoggedIn := statusRes.LoggedIn && statusRes.AuthMethod != "browser"
		canBrowserAuth := prov.HasBrowserAuth()
		authLabel := ""
		if canBrowserAuth {
			authLabel = prov.EffectiveAuthLabel()
		}
		resp = feedbackStatusResponse{
			PluginID:       prov.PluginID,
			Provider:       prov.Spec.Provider,
			Repo:           prov.Spec.Repo,
			RepoURL:        repoURL,
			IssuesURL:      issuesURL,
			NewIssueURL:    newIssueURL,
			CLIName:        prov.Spec.CLIName,
			CLIInstallURL:  prov.Spec.CLIInstallURL,
			CLIInstallHint: prov.Spec.CLIInstallHint,
			CLILoginCmd:    prov.Spec.CLILoginCmd,
			CLIInstalled:   statusRes.Installed,
			CLILoggedIn:    cliLoggedIn,
			GHInstalled:    statusRes.Installed,
			GHLoggedIn:     cliLoggedIn,
			CanBrowserAuth: canBrowserAuth,
			AuthLabel:      authLabel,
			AuthMethod:     statusRes.AuthMethod,
			AuthExpired:    statusRes.AuthExpired,
			AuthMessage:    statusRes.AuthMessage,
			DirectReady:    statusRes.LoggedIn,
		}
	} else {
		ctx, cancel := context.WithTimeout(r.Context(), feedbackGHStatusTimeout)
		defer cancel()
		installed, loggedIn := probeFeedbackGH(ctx)
		resp = defaultFeedbackStatusMeta()
		resp.CLIInstalled = installed
		resp.CLILoggedIn = loggedIn
		resp.GHInstalled = installed
		resp.GHLoggedIn = loggedIn
		resp.DirectReady = installed && loggedIn
		if resp.DirectReady {
			resp.AuthMethod = "cli"
		}
	}
	resp.Version = feedbackVersionLabel(s.serverVersion())
	resp.OS = goruntime.GOOS
	resp.Records = s.loadFeedbackRecords()
	writeJSON(w, http.StatusOK, resp)
}

func (s *Server) handleFeedbackLogSummary(w http.ResponseWriter, r *http.Request) {
	if !isOwnerControlRequest(r) {
		writeErr(w, http.StatusForbidden, errors.New("feedback endpoint is only available on localhost"))
		return
	}
	logPath, _ := s.feedbackArtifactPaths()
	writeJSON(w, http.StatusOK, feedbackLogSummaryResponse{
		LogSummary: readFeedbackLogSummary(logPath),
	})
}

func (s *Server) handleFeedbackSubmit(w http.ResponseWriter, r *http.Request) {
	if !isOwnerControlRequest(r) {
		writeErr(w, http.StatusForbidden, errors.New("feedback endpoint is only available on localhost"))
		return
	}
	if s.rejectNonHumanRequest(w, r, "问题反馈提交仅限本机人类确认，Agent/CLI 不能直接提交") {
		return
	}
	var body feedbackSubmitBody
	if err := decodeJSONWithLimit(r, &body, largeJSONBodyLimitBytes); err != nil {
		writeDecodeErr(w, err, "反馈内容格式无效")
		return
	}
	prepared, err := prepareFeedbackSubmission(body, s.serverVersion(), goruntime.GOOS)
	if err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}

	ctx, cancel := context.WithTimeout(r.Context(), feedbackGHSubmitTimeout)
	defer cancel()

	var (
		number   int
		issueURL string
	)
	if prov, ok := s.activeFeedbackProvider(); ok {
		if !prov.HasSubmitHook() {
			writeErr(w, http.StatusServiceUnavailable, fmt.Errorf("%s 反馈插件未配置直接提交能力，请改用浏览器方式打开并复制 Markdown", prov.Spec.Provider))
			return
		}
		res, subErr := prov.Submit(ctx, plugins.FeedbackCreateRequest{
			Type:  prepared.Type,
			Title: prepared.Title,
			Body:  prepared.Body,
		})
		if subErr != nil {
			var authErr *plugins.ErrFeedbackAuthRequired
			if errors.As(subErr, &authErr) {
				_ = prov.ClearAuthSession()
				writeJSON(w, http.StatusUnauthorized, map[string]any{
					"error":          authErr.Error(),
					"authRequired":   true,
					"pluginId":       authErr.PluginID,
					"provider":       authErr.Provider,
					"authLabel":      authErr.AuthLabel,
					"canBrowserAuth": authErr.CanBrowserAuth,
				})
				return
			}
			applog.Warn("feedback", "plugin.submit_failed", "plugin", prov.PluginID, "err", applog.Clip(subErr.Error(), 180))
			if prov.HasBrowserAuth() {
				writeErr(w, http.StatusBadGateway, fmt.Errorf("创建 %s Issue 失败，请确认已登录后重试（草稿已保留）", prov.Spec.Provider))
				return
			}
			cliLabel := strings.TrimSpace(prov.Spec.CLIName)
			if cliLabel == "" {
				cliLabel = prov.Spec.Provider + " CLI"
			}
			writeErr(w, http.StatusBadGateway, fmt.Errorf("创建 %s Issue 失败，请确认 %s 已登录后重试（草稿已保留）", prov.Spec.Provider, cliLabel))
			return
		}
		number = res.Number
		issueURL = res.URL
	} else {
		rawURL, subErr := createFeedbackGitHubIssue(ctx, prepared.Title, prepared.Body)
		if errors.Is(subErr, errFeedbackGHUnavailable) {
			writeErr(w, http.StatusServiceUnavailable, errors.New("未检测到可用的 gh CLI，请改用浏览器方式打开并复制 Markdown"))
			return
		}
		if subErr != nil {
			applog.Warn("feedback", "submit.failed", "err", applog.Clip(subErr.Error(), 180))
			writeErr(w, http.StatusBadGateway, errors.New("创建 GitHub Issue 失败，请确认 gh 已登录且能访问 github.com 后重试（草稿已保留）"))
			return
		}
		var parseErr error
		number, issueURL, parseErr = parseFeedbackIssueOutput(rawURL)
		if parseErr != nil {
			applog.Warn("feedback", "submit.parse_failed", "err", applog.Clip(parseErr.Error(), 160))
			writeErr(w, http.StatusBadGateway, errors.New("gh 返回了无法识别的 Issue 链接，未记录本次提交；请先到 GitHub 确认后再试"))
			return
		}
	}

	now := time.Now().UTC().Format(time.RFC3339)
	rec := feedbackRecord{
		Number:             number,
		URL:                issueURL,
		Title:              prepared.Title,
		Type:               prepared.Type,
		CreatedAt:          now,
		State:              "open",
		StateUpdatedAt:     now,
		AnalysisTopicID:    prepared.AnalysisTopicID,
		AnalysisTopicTitle: prepared.AnalysisTopicTitle,
	}
	historySaved := true
	if err := s.appendFeedbackRecord(rec); err != nil {
		historySaved = false
		applog.Warn("feedback", "submit.record_failed", "err", applog.Clip(err.Error(), 160))
	}
	writeJSON(w, http.StatusOK, feedbackSubmitResponse{Record: rec, HistorySaved: historySaved})
}

func prepareFeedbackSubmission(body feedbackSubmitBody, version, goos string) (preparedFeedback, error) {
	code, err := normalizeFeedbackType(body.Type)
	if err != nil {
		return preparedFeedback{}, err
	}
	title := redactSingleLineFeedback(body.Title)
	if title == "" {
		return preparedFeedback{}, errors.New("请填写问题标题")
	}
	description := strings.TrimSpace(stripBOM(body.Description))
	if description == "" {
		return preparedFeedback{}, errors.New("请填写问题描述")
	}
	description = redactFeedbackText(description)

	includeVersion := body.IncludeVersion == nil || *body.IncludeVersion
	includeOS := body.IncludeOS == nil || *body.IncludeOS
	bodyText := buildFeedbackIssueBody(
		feedbackTypeLabel(code),
		title,
		description,
		includeVersion,
		includeOS,
		feedbackVersionLabel(version),
		feedbackOSLabel(goos),
	)

	topicID := strings.TrimSpace(body.AnalysisTopicID)
	topicTitle := ""
	if topicID != "" {
		topicTitle = redactSingleLineFeedback(body.AnalysisTopicTitle)
		if runes := []rune(topicTitle); len(runes) > 120 {
			topicTitle = string(runes[:120]) + "…"
		}
	}
	return preparedFeedback{
		Type:               code,
		Title:              title,
		Body:               bodyText,
		AnalysisTopicID:    topicID,
		AnalysisTopicTitle: topicTitle,
	}, nil
}

func buildFeedbackIssueBody(typeLabel, title, description string, includeVersion, includeOS bool, version, osName string) string {
	var b strings.Builder
	b.WriteString("### 标题\n")
	b.WriteString(title)
	b.WriteString("\n\n### 问题类型\n")
	b.WriteString(typeLabel)
	b.WriteString("\n\n### 问题描述\n")
	b.WriteString(description)
	b.WriteString("\n")
	if includeVersion || includeOS {
		b.WriteString("\n### 环境\n")
		if includeVersion {
			b.WriteString("- 猫咖版本：")
			b.WriteString(version)
			b.WriteString("\n")
		}
		if includeOS {
			b.WriteString("- 操作系统：")
			b.WriteString(osName)
			b.WriteString("\n")
		}
	}
	return b.String()
}

func redactSingleLineFeedback(raw string) string {
	return redactFeedbackText(strings.Join(strings.Fields(stripBOM(raw)), " "))
}

func normalizeFeedbackType(raw string) (string, error) {
	switch strings.ToLower(strings.TrimSpace(raw)) {
	case "bug":
		return "bug", nil
	case "feature":
		return "feature", nil
	case "ux":
		return "ux", nil
	default:
		return "", errors.New("请选择有效的问题类型")
	}
}

func feedbackTypeLabel(code string) string {
	switch code {
	case "bug":
		return "Bug"
	case "feature":
		return "功能建议"
	case "ux":
		return "体验问题"
	default:
		return code
	}
}

func feedbackVersionLabel(version string) string {
	version = strings.TrimSpace(version)
	if version == "" {
		return "dev"
	}
	return version
}

func feedbackOSLabel(goos string) string {
	switch strings.ToLower(strings.TrimSpace(goos)) {
	case "windows":
		return "Windows"
	case "darwin":
		return "macOS"
	case "linux":
		return "Linux"
	case "":
		return "未知"
	default:
		return goos
	}
}

func stripBOM(s string) string {
	return strings.TrimPrefix(s, "\ufeff")
}

func probeFeedbackGH(ctx context.Context) (installed, loggedIn bool) {
	bin, ok := runtime.ResolveCLIBinary("gh")
	if !ok {
		return false, false
	}
	cmd := procutil.CommandContext(ctx, bin, "auth", "status", "--hostname", feedbackGitHubHost)
	cmd.Env = procutil.WithNonInteractiveProbeEnv(feedbackGHCommandEnv())
	cmd.Stdout = io.Discard
	cmd.Stderr = io.Discard
	if err := cmd.Run(); err != nil {
		return true, false
	}
	return true, true
}

func createFeedbackGitHubIssue(ctx context.Context, title, body string) (string, error) {
	bin, ok := runtime.ResolveCLIBinary("gh")
	if !ok {
		return "", errFeedbackGHUnavailable
	}
	tmp, err := os.CreateTemp("", "clowder-feedback-*.md")
	if err != nil {
		return "", fmt.Errorf("create temp feedback body: %w", err)
	}
	tmpPath := tmp.Name()
	defer procutil.Remove(tmpPath)
	defer tmp.Close()

	if _, err := io.WriteString(tmp, strings.TrimPrefix(body, "\ufeff")); err != nil {
		return "", fmt.Errorf("write temp feedback body: %w", err)
	}
	if err := tmp.Close(); err != nil {
		return "", fmt.Errorf("close temp feedback body: %w", err)
	}

	cmd := procutil.CommandContext(
		ctx,
		bin,
		"issue", "create",
		"-R", feedbackRepo,
		"--title", title,
		"--body-file", tmpPath,
	)
	cmd.Env = feedbackGHCommandEnv()
	out, err := cmd.Output()
	if err != nil {
		return "", fmt.Errorf("gh issue create: %w", err)
	}
	return strings.TrimSpace(string(out)), nil
}

func feedbackGHCommandEnv() []string {
	env := netproxy.ApplyProxyEnv(os.Environ(), "https://github.com")
	return append(env,
		"GH_PROMPT_DISABLED=1",
		"GH_HOST="+feedbackGitHubHost,
		"GH_NO_UPDATE_NOTIFIER=1",
		"NO_COLOR=1",
		"CLICOLOR=0",
	)
}

func parseFeedbackIssueOutput(raw string) (int, string, error) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" || len(trimmed) > 512 || strings.ContainsAny(trimmed, " \t\r\n") {
		return 0, "", errors.New("invalid issue url")
	}
	u, err := url.Parse(trimmed)
	if err != nil || u == nil ||
		!strings.EqualFold(u.Scheme, "https") ||
		!strings.EqualFold(u.Host, feedbackGitHubHost) ||
		u.User != nil || u.RawQuery != "" || u.Fragment != "" {
		return 0, "", errors.New("invalid issue url")
	}
	parts := strings.Split(strings.TrimPrefix(u.Path, "/"), "/")
	if len(parts) != 4 || parts[0]+"/"+parts[1] != feedbackRepo || parts[2] != "issues" {
		return 0, "", errors.New("invalid issue url")
	}
	if parts[3] == "" || len(parts[3]) > 18 {
		return 0, "", errors.New("invalid issue url")
	}
	for _, r := range parts[3] {
		if r < '0' || r > '9' {
			return 0, "", errors.New("invalid issue url")
		}
	}
	n, err := strconv.Atoi(parts[3])
	if err != nil || n <= 0 {
		return 0, "", errors.New("invalid issue url")
	}
	return n, fmt.Sprintf("https://%s/%s/issues/%d", feedbackGitHubHost, feedbackRepo, n), nil
}

func (s *Server) validateStoredFeedbackURL(rec feedbackRecord) (int, string, error) {
	if number, issueURL, err := parseFeedbackIssueOutput(rec.URL); err == nil {
		return number, issueURL, nil
	}
	prov, ok := s.activeFeedbackProvider()
	if !ok {
		return 0, "", errors.New("invalid issue url")
	}
	trimmed := strings.TrimSpace(rec.URL)
	if rec.Number <= 0 || trimmed == "" || len(trimmed) > 512 || strings.ContainsAny(trimmed, " \t\r\n") {
		return 0, "", errors.New("invalid issue url")
	}
	u, err := url.Parse(trimmed)
	if err != nil || u == nil || (u.Scheme != "https" && u.Scheme != "http") || u.Host == "" || u.User != nil {
		return 0, "", errors.New("invalid issue url")
	}
	expectedHost := ""
	for _, cand := range []string{prov.Spec.IssuesURL, prov.Spec.NewIssueURL, prov.Spec.RepoURL} {
		if cu, err := url.Parse(strings.TrimSpace(cand)); err == nil && cu != nil && cu.Host != "" {
			expectedHost = cu.Host
			break
		}
	}
	if expectedHost != "" && !strings.EqualFold(u.Host, expectedHost) {
		return 0, "", errors.New("invalid issue url")
	}
	return rec.Number, trimmed, nil
}

func (s *Server) readFeedbackRecordsLocked(recordsPath string) ([]feedbackRecord, int, error) {
	raw, err := os.ReadFile(recordsPath)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return []feedbackRecord{}, 0, nil
		}
		return nil, 0, err
	}
	var file feedbackHistoryFile
	if err := json.Unmarshal(raw, &file); err != nil {
		return []feedbackRecord{}, 0, nil
	}
	out := make([]feedbackRecord, 0, len(file.Records))
	for _, rec := range file.Records {
		code, err := normalizeFeedbackType(rec.Type)
		if err != nil {
			continue
		}
		number, issueURL, err := s.validateStoredFeedbackURL(rec)
		if err != nil {
			continue
		}
		rec.Number, rec.URL, rec.Type = number, issueURL, code
		rec.State = normalizeFeedbackState(rec.State)
		out = append(out, rec)
	}
	return out, len(file.Records), nil
}

func (s *Server) loadFeedbackRecords() []feedbackRecord {
	_, recordsPath := s.feedbackArtifactPaths()
	if recordsPath == "" {
		return []feedbackRecord{}
	}
	s.diagnostics.feedback.mu.Lock()
	defer s.diagnostics.feedback.mu.Unlock()
	recs, _, err := s.readFeedbackRecordsLocked(recordsPath)
	if err != nil {
		return []feedbackRecord{}
	}
	return pruneFeedbackRecords(recs, time.Now().UTC())
}

func writeFeedbackHistoryLocked(recordsPath string, records []feedbackRecord) error {
	if records == nil {
		records = []feedbackRecord{}
	}
	data, err := json.MarshalIndent(feedbackHistoryFile{Records: records}, "", "  ")
	if err != nil {
		return fmt.Errorf("encode feedback history: %w", err)
	}
	data = append(data, '\n')
	if err := os.MkdirAll(filepath.Dir(recordsPath), 0o755); err != nil {
		return fmt.Errorf("create feedback history dir: %w", err)
	}
	return os.WriteFile(recordsPath, data, 0o600)
}

func (s *Server) appendFeedbackRecord(rec feedbackRecord) error {
	code, err := normalizeFeedbackType(rec.Type)
	if err != nil {
		return err
	}
	number, issueURL, err := s.validateStoredFeedbackURL(rec)
	if err != nil {
		return err
	}
	rec.Number, rec.URL, rec.Type = number, issueURL, code
	rec.State = normalizeFeedbackState(rec.State)
	if strings.TrimSpace(rec.Title) == "" {
		return errors.New("empty feedback record title")
	}
	rec.AnalysisTopicID = strings.TrimSpace(rec.AnalysisTopicID)
	rec.AnalysisTopicTitle = strings.TrimSpace(rec.AnalysisTopicTitle)

	_, recordsPath := s.feedbackArtifactPaths()
	if recordsPath == "" {
		return errors.New("feedback history path unavailable")
	}

	s.diagnostics.feedback.mu.Lock()
	defer s.diagnostics.feedback.mu.Unlock()
	records, _, err := s.readFeedbackRecordsLocked(recordsPath)
	if err != nil {
		return fmt.Errorf("read feedback history: %w", err)
	}
	return writeFeedbackHistoryLocked(recordsPath, pruneFeedbackRecords(append([]feedbackRecord{rec}, records...), time.Now().UTC()))
}

var feedbackLogLineRe = regexp.MustCompile(`^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}\.\d{3} (WRN|ERR) \[[^\]]+\] `)

func readFeedbackLogSummary(logPath string) string {
	logPath = strings.TrimSpace(logPath)
	if logPath == "" || strings.ContainsRune(logPath, 0) {
		return ""
	}
	f, err := os.Open(logPath)
	if err != nil {
		return ""
	}
	defer f.Close()
	info, err := f.Stat()
	if err != nil || !info.Mode().IsRegular() {
		return ""
	}
	size := info.Size()
	if size > feedbackLogTailBytes {
		if _, err := f.Seek(size-feedbackLogTailBytes, io.SeekStart); err != nil {
			return ""
		}
	}
	data, err := io.ReadAll(io.LimitReader(f, feedbackLogTailBytes))
	if err != nil {
		return ""
	}
	if size > feedbackLogTailBytes {
		idx := bytes.IndexByte(data, '\n')
		if idx < 0 {
			return ""
		}
		data = data[idx+1:]
	}

	lines := strings.Split(string(data), "\n")
	picked := make([]string, 0, feedbackLogLineLimit)
	for i := len(lines) - 1; i >= 0 && len(picked) < feedbackLogLineLimit; i-- {
		line := strings.TrimRight(lines[i], "\r")
		if !feedbackLogLineRe.MatchString(line) {
			continue
		}
		cleaned := truncateFeedbackRunes(strings.TrimSpace(redactFeedbackText(line)), feedbackLogLineMaxRunes)
		if cleaned != "" {
			picked = append(picked, cleaned)
		}
	}
	for i, j := 0, len(picked)-1; i < j; i, j = i+1, j-1 {
		picked[i], picked[j] = picked[j], picked[i]
	}
	return truncateFeedbackRunes(strings.Join(picked, "\n"), feedbackLogSummaryMaxRunes)
}

func truncateFeedbackRunes(s string, max int) string {
	if max <= 0 {
		return ""
	}
	runes := []rune(s)
	if len(runes) <= max {
		return s
	}
	return string(runes[:max]) + "…"
}

var (
	reFeedbackPrivateKey = regexp.MustCompile(`(?s)-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----.*?-----END [A-Z0-9 ]*PRIVATE KEY-----`)
	reFeedbackAuthHeader = regexp.MustCompile(`(?i)\b(authorization)\s*:\s*[^\r\n]+`)
	reFeedbackCookieHead = regexp.MustCompile(`(?i)\b(set-cookie|cookie)\s*:\s*[^\r\n]+`)
	reFeedbackJSONSecret = regexp.MustCompile(`(?i)("([^"\r\n]*(?:token|secret|password|passwd|api[_-]?key|authorization|cookie|access[_-]?key|private[_-]?key)[^"\r\n]*)"\s*:\s*)"([^"\r\n]*)"`)
	reFeedbackQuotedKV   = regexp.MustCompile(`(?i)\b([A-Za-z0-9_.-]*(?:token|secret|password|passwd|api[_-]?key|authorization|cookie|access[_-]?key|private[_-]?key)[A-Za-z0-9_.-]*)\s*(:=|[:=])\s*(["'])([^"'\r\n]*)(["'])`)
	reFeedbackBearer     = regexp.MustCompile(`(?i)\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{6,}`)
	reFeedbackToken      = regexp.MustCompile(`(?i)\b(?:gh[pousr]_[A-Za-z0-9_]{12,}|github_pat_[A-Za-z0-9_]{20,}|sk-(?:ant-)?[A-Za-z0-9_-]{12,}|xox[baprs]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{16,}|npm_[A-Za-z0-9]{20,}|glpat-[A-Za-z0-9_-]{16,}|hf_[A-Za-z0-9]{20,}|eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{4,})\b`)
	reFeedbackKVSecret   = regexp.MustCompile(`(?i)\b([A-Za-z0-9_.-]*(?:token|secret|password|passwd|api[_-]?key|authorization|cookie|access[_-]?key|private[_-]?key)[A-Za-z0-9_.-]*)\s*(:=|[:=])\s*([^\s,;"'\r\n]+)`)
	feedbackPathChar     = `[^\s"'<>|?*，。；：！？、)）\]】}》\x60,;]`
	reFeedbackPath       = regexp.MustCompile(
		`(?i)(^|[^A-Za-z0-9_./\\~-])(?:file:///|[A-Za-z]:[\\/]|\\\\|~/|/(?:Users|home|private|Volumes|tmp|var/folders|var/tmp|root|opt|etc|mnt|workspace)/)` +
			feedbackPathChar + `+(?:[ \t]+(?:` + feedbackPathChar + `*[\\/]` + feedbackPathChar + `*|` + feedbackPathChar + `+\.[A-Za-z0-9_-]{1,8}))?`,
	)
)

func redactFeedbackText(raw string) string {
	if raw == "" {
		return ""
	}
	s := raw
	s = reFeedbackPrivateKey.ReplaceAllString(s, "[REDACTED]")
	s = reFeedbackAuthHeader.ReplaceAllString(s, "${1}: [REDACTED]")
	s = reFeedbackCookieHead.ReplaceAllString(s, "${1}: [REDACTED]")
	s = reFeedbackJSONSecret.ReplaceAllString(s, `${1}"[REDACTED]"`)
	s = reFeedbackQuotedKV.ReplaceAllString(s, `${1}${2} "[REDACTED]"`)
	s = reFeedbackBearer.ReplaceAllString(s, `${1} [REDACTED]`)
	s = reFeedbackToken.ReplaceAllString(s, "[REDACTED]")
	s = reFeedbackKVSecret.ReplaceAllString(s, `${1}${2}[REDACTED]`)
	return reFeedbackPath.ReplaceAllString(s, "${1}[本地路径]")
}
