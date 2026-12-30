package server

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/applog"
	"github.com/meow-club/clowder-ai-air/internal/netproxy"
	"github.com/meow-club/clowder-ai-air/internal/procutil"
	"github.com/meow-club/clowder-ai-air/internal/runtime"
)

const (
	defaultFeedbackGitHubAPIBase = "https://api.github.com"
	feedbackClosedLimit          = 20
	feedbackClosedRetention      = 30 * 24 * time.Hour
	feedbackStateSyncTTL         = 2 * time.Minute
	feedbackStateSyncBatchLimit  = 20
	feedbackStateSyncTimeout     = 10 * time.Second
)

func (s *Server) feedbackGitHubAPIBase() string {
	s.diagnostics.feedback.mu.Lock()
	override := strings.TrimSpace(s.diagnostics.feedback.githubAPIBase)
	s.diagnostics.feedback.mu.Unlock()
	if override != "" {
		return override
	}
	return defaultFeedbackGitHubAPIBase
}

func normalizeFeedbackState(raw string) string {
	switch strings.ToLower(strings.TrimSpace(raw)) {
	case "open", "opened":
		return "open"
	case "closed":
		return "closed"
	default:
		return ""
	}
}

func feedbackRecordRefTime(rec feedbackRecord) time.Time {
	for _, raw := range []string{rec.StateUpdatedAt, rec.CreatedAt} {
		if t, err := time.Parse(time.RFC3339, strings.TrimSpace(raw)); err == nil {
			return t
		}
	}
	return time.Time{}
}

// pruneFeedbackRecords bounds history: drops closed records >30d, prioritizes
// open/unknown records up to feedbackRecordsLimit (50), and caps closed at 20.
func pruneFeedbackRecords(records []feedbackRecord, now time.Time) []feedbackRecord {
	if len(records) == 0 {
		return []feedbackRecord{}
	}
	cutoff := now.Add(-feedbackClosedRetention)
	keep := make([]bool, len(records))
	openKept, closedKept := 0, 0
	for i, rec := range records {
		if normalizeFeedbackState(rec.State) != "closed" && openKept < feedbackRecordsLimit {
			keep[i] = true
			openKept++
		}
	}
	closedBudget := min(feedbackRecordsLimit-openKept, feedbackClosedLimit)
	for i, rec := range records {
		if closedKept >= closedBudget {
			break
		}
		if normalizeFeedbackState(rec.State) != "closed" {
			continue
		}
		if ref := feedbackRecordRefTime(rec); !ref.IsZero() && ref.Before(cutoff) {
			continue
		}
		keep[i] = true
		closedKept++
	}
	out := make([]feedbackRecord, 0, openKept+closedKept)
	for i, rec := range records {
		if keep[i] {
			rec.State = normalizeFeedbackState(rec.State)
			out = append(out, rec)
		}
	}
	return out
}

func recordNeedsStateSync(rec feedbackRecord, now time.Time, force bool) bool {
	state := normalizeFeedbackState(rec.State)
	if state == "closed" {
		return false
	}
	if force || state == "" {
		return true
	}
	updated, err := time.Parse(time.RFC3339, strings.TrimSpace(rec.StateUpdatedAt))
	return err != nil || now.Sub(updated) >= feedbackStateSyncTTL
}

func (s *Server) handleFeedbackRecordsSync(w http.ResponseWriter, r *http.Request) {
	if !isOwnerControlRequest(r) {
		writeErr(w, http.StatusForbidden, errors.New("feedback endpoint is only available on localhost"))
		return
	}
	var body struct {
		Force bool `json:"force"`
	}
	if r.Body != nil {
		if err := decodeJSONWithLimit(r, &body, defaultJSONBodyLimitBytes); err != nil && !errors.Is(err, io.EOF) {
			writeDecodeErr(w, err, "同步参数格式无效")
			return
		}
	}

	now := time.Now().UTC()
	records := s.loadFeedbackRecords()
	ghNums, pluginNums := []int{}, []int{}
	ghSeen, pluginSeen := map[int]bool{}, map[int]bool{}
	prov, hasProv := s.activeFeedbackProvider()
	provCanSync := hasProv && prov.HasSyncHook()

	for _, rec := range records {
		if len(ghNums)+len(pluginNums) >= feedbackStateSyncBatchLimit {
			break
		}
		if !recordNeedsStateSync(rec, now, body.Force) {
			continue
		}
		if n, _, err := parseFeedbackIssueOutput(rec.URL); err == nil {
			if !ghSeen[n] {
				ghSeen[n] = true
				ghNums = append(ghNums, n)
			}
		} else if provCanSync && rec.Number > 0 && !pluginSeen[rec.Number] {
			pluginSeen[rec.Number] = true
			pluginNums = append(pluginNums, rec.Number)
		}
	}

	if len(ghNums) == 0 && len(pluginNums) == 0 {
		writeJSON(w, http.StatusOK, map[string]any{"records": records, "synced": 0})
		return
	}

	ctx, cancel := context.WithTimeout(r.Context(), feedbackStateSyncTimeout)
	defer cancel()

	var ghStates, pluginStates map[int]string
	authExpired := false
	if len(ghNums) > 0 {
		ghStates = fetchFeedbackGitHubStates(ctx, s.feedbackGitHubAPIBase(), ghNums)
	}
	if len(pluginNums) > 0 && provCanSync {
		states, res, err := prov.SyncRecordStates(ctx, pluginNums)
		if err != nil {
			applog.Warn("feedback", "plugin.sync_failed", "plugin", prov.PluginID, "err", applog.Clip(err.Error(), 160))
		}
		if res.AuthExpired {
			authExpired = true
			_ = prov.ClearAuthSession()
		}
		pluginStates = states
	}

	updated, synced := s.applyFeedbackRecordStates(ghStates, pluginStates, time.Now().UTC())
	resp := map[string]any{"records": updated, "synced": synced}
	if authExpired {
		resp["authExpired"] = true
	}
	writeJSON(w, http.StatusOK, resp)
}

func (s *Server) applyFeedbackRecordStates(ghStates, pluginStates map[int]string, now time.Time) ([]feedbackRecord, int) {
	if len(ghStates) == 0 && len(pluginStates) == 0 {
		return s.loadFeedbackRecords(), 0
	}
	_, recordsPath := s.feedbackArtifactPaths()
	if recordsPath == "" {
		return []feedbackRecord{}, 0
	}

	nowISO := now.UTC().Format(time.RFC3339)
	s.diagnostics.feedback.mu.Lock()
	defer s.diagnostics.feedback.mu.Unlock()
	recs, rawCount, err := s.readFeedbackRecordsLocked(recordsPath)
	if err != nil {
		return []feedbackRecord{}, 0
	}

	synced, dirty := 0, false
	for i := range recs {
		var nextState string
		if n, _, err := parseFeedbackIssueOutput(recs[i].URL); err == nil {
			nextState = normalizeFeedbackState(ghStates[n])
		} else {
			nextState = normalizeFeedbackState(pluginStates[recs[i].Number])
		}
		if nextState != "" {
			if recs[i].State != nextState || recs[i].StateUpdatedAt != nowISO {
				recs[i].State = nextState
				recs[i].StateUpdatedAt = nowISO
				dirty = true
			}
			synced++
		}
	}
	pruned := pruneFeedbackRecords(recs, now)
	if dirty || len(pruned) != rawCount {
		if err := writeFeedbackHistoryLocked(recordsPath, pruned); err != nil {
			applog.Warn("feedback", "sync.write_failed", "err", applog.Clip(err.Error(), 160))
		}
	}
	return pruned, synced
}

func (s *Server) handleFeedbackRecordsRemove(w http.ResponseWriter, r *http.Request) {
	if !isOwnerControlRequest(r) {
		writeErr(w, http.StatusForbidden, errors.New("feedback endpoint is only available on localhost"))
		return
	}
	if s.rejectNonHumanRequest(w, r, "移除本地反馈记录仅限本机人类操作") {
		return
	}
	var body struct {
		URL        string `json:"url"`
		ClosedOnly bool   `json:"closedOnly"`
	}
	if err := decodeJSONWithLimit(r, &body, defaultJSONBodyLimitBytes); err != nil {
		writeDecodeErr(w, err, "移除参数格式无效")
		return
	}
	targetURL := strings.TrimSpace(body.URL)
	if !body.ClosedOnly && targetURL == "" {
		writeErr(w, http.StatusBadRequest, errors.New("请指定要移除的反馈记录"))
		return
	}

	_, recordsPath := s.feedbackArtifactPaths()
	if recordsPath == "" {
		writeJSON(w, http.StatusOK, map[string]any{"records": []feedbackRecord{}, "removed": 0})
		return
	}

	s.diagnostics.feedback.mu.Lock()
	defer s.diagnostics.feedback.mu.Unlock()
	recs, rawCount, err := s.readFeedbackRecordsLocked(recordsPath)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, errors.New("读取本地反馈记录失败"))
		return
	}
	kept := make([]feedbackRecord, 0, len(recs))
	removed := 0
	for _, rec := range recs {
		if (body.ClosedOnly && rec.State == "closed") || (!body.ClosedOnly && rec.URL == targetURL) {
			removed++
			continue
		}
		kept = append(kept, rec)
	}
	kept = pruneFeedbackRecords(kept, time.Now().UTC())
	if removed > 0 || len(kept) != rawCount {
		if err := writeFeedbackHistoryLocked(recordsPath, kept); err != nil {
			writeErr(w, http.StatusInternalServerError, errors.New("保存本地反馈记录失败"))
			return
		}
	}
	writeJSON(w, http.StatusOK, map[string]any{"records": kept, "removed": removed})
}

func fetchFeedbackGitHubStates(ctx context.Context, apiBase string, numbers []int) map[int]string {
	out := make(map[int]string, len(numbers))
	if len(numbers) == 0 {
		return out
	}
	if apiBase == defaultFeedbackGitHubAPIBase {
		for k, v := range fetchFeedbackGitHubStatesViaGH(ctx, numbers) {
			out[k] = v
		}
		if len(out) == len(numbers) {
			return out
		}
	}
	remaining := make([]int, 0, len(numbers)-len(out))
	for _, n := range numbers {
		if _, ok := out[n]; !ok {
			remaining = append(remaining, n)
		}
	}
	for k, v := range fetchFeedbackGitHubStatesViaREST(ctx, apiBase, remaining) {
		out[k] = v
	}
	return out
}

func fetchFeedbackGitHubStatesViaGH(ctx context.Context, numbers []int) map[int]string {
	bin, ok := runtime.ResolveCLIBinary("gh")
	owner, name, hasRepo := strings.Cut(feedbackRepo, "/")
	if !ok || !hasRepo || len(numbers) == 0 {
		return nil
	}
	var q strings.Builder
	fmt.Fprintf(&q, "query { repository(owner:%q, name:%q) {", owner, name)
	for _, n := range numbers {
		if n > 0 {
			fmt.Fprintf(&q, " i%d: issue(number:%d) { number state }", n, n)
		}
	}
	q.WriteString(" } }")

	cmd := procutil.CommandContext(ctx, bin, "api", "graphql", "-f", "query="+q.String())
	cmd.Env = procutil.WithNonInteractiveProbeEnv(feedbackGHCommandEnv())
	raw, _ := cmd.Output()
	var resp struct {
		Data struct {
			Repository map[string]*struct {
				Number int    `json:"number"`
				State  string `json:"state"`
			} `json:"repository"`
		} `json:"data"`
	}
	if len(raw) == 0 || json.Unmarshal(raw, &resp) != nil {
		return nil
	}
	out := make(map[int]string, len(resp.Data.Repository))
	for _, item := range resp.Data.Repository {
		if item != nil && item.Number > 0 {
			if st := normalizeFeedbackState(item.State); st != "" {
				out[item.Number] = st
			}
		}
	}
	return out
}

func fetchFeedbackGitHubStatesViaREST(ctx context.Context, apiBase string, numbers []int) map[int]string {
	base := strings.TrimRight(strings.TrimSpace(apiBase), "/")
	if len(numbers) == 0 || base == "" {
		return nil
	}
	client := netproxy.NewHTTPClient(feedbackStateSyncTimeout)
	var (
		mu          sync.Mutex
		out         = make(map[int]string, len(numbers))
		rateLimited atomic.Bool
		wg          sync.WaitGroup
		sem         = make(chan struct{}, 4)
	)
	for _, num := range numbers {
		if num <= 0 || rateLimited.Load() || ctx.Err() != nil {
			continue
		}
		wg.Add(1)
		sem <- struct{}{}
		go func(n int) {
			defer wg.Done()
			defer func() { <-sem }()
			if rateLimited.Load() {
				return
			}
			req, err := http.NewRequestWithContext(ctx, http.MethodGet, fmt.Sprintf("%s/repos/%s/issues/%d", base, feedbackRepo, n), nil)
			if err != nil {
				return
			}
			req.Header.Set("Accept", "application/vnd.github+json")
			req.Header.Set("User-Agent", "Clowder-AI")
			resp, err := client.Do(req)
			if err != nil {
				return
			}
			raw, _ := io.ReadAll(io.LimitReader(resp.Body, 64*1024))
			resp.Body.Close()
			if resp.StatusCode == http.StatusForbidden || resp.StatusCode == http.StatusTooManyRequests {
				rateLimited.Store(true)
				return
			}
			if resp.StatusCode != http.StatusOK {
				return
			}
			var item struct {
				State string `json:"state"`
			}
			if json.Unmarshal(raw, &item) == nil {
				if st := normalizeFeedbackState(item.State); st != "" {
					mu.Lock()
					out[n] = st
					mu.Unlock()
				}
			}
		}(num)
	}
	wg.Wait()
	return out
}
