package server

import (
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	goruntime "runtime"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/engine"
	"github.com/meow-club/clowder-ai-air/internal/plugins"
	"github.com/meow-club/clowder-ai-air/internal/relay"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

func setupWebhookE2EServer(t *testing.T) (*Server, *store.Store, *engine.Engine, *relay.Hub, *httptest.Server, *relay.Manager) {
	t.Helper()
	srv, st, eng, _ := newTestServer(t, store.Agent{
		ID: "codex", Name: "Codex", DisplayName: "Codex", Adapter: "mock", Available: true,
	})

	hub := relay.NewHub("", nil, "v-e2e")
	t.Cleanup(func() { hub.Close() })
	hub.SetWebhookOptions(relay.WebhookOptions{
		MaxItemsPerRoute:  100,
		IngestPerIPMin:    500,
		IngestPerTokenMin: 500,
	})
	hubTS := httptest.NewServer(hub.Handler())
	t.Cleanup(hubTS.Close)

	rm, err := relay.NewManager(filepath.Join(t.TempDir(), "relay.json"), srv.Handler(), "v-e2e")
	if err != nil {
		t.Fatalf("new relay manager: %v", err)
	}
	t.Cleanup(func() { rm.Close() })
	u := hubTS.URL
	if _, err := rm.UpdateConfig(nil, &u, nil, nil); err != nil {
		t.Fatalf("relay update config: %v", err)
	}
	srv.SetRelayManager(rm)
	return srv, st, eng, hub, hubTS, rm
}

func waitUntil(t *testing.T, timeout time.Duration, desc string, cond func() bool) {
	t.Helper()
	deadline := time.Now().Add(timeout)
	for time.Now().Before(deadline) {
		if cond() {
			return
		}
		time.Sleep(20 * time.Millisecond)
	}
	t.Fatalf("timed out waiting for %s", desc)
}

func countAgentReplies(ctx context.Context, st *store.Store, topicID string) int {
	msgs, err := st.ListMessages(ctx, topicID, 0)
	if err != nil {
		return 0
	}
	n := 0
	for _, m := range msgs {
		if m.SenderType == store.SenderAgent {
			n++
		}
	}
	return n
}

func TestRelayWebhookEndToEndLiveOfflineOverflowAndSingleConsolidatedWake(t *testing.T) {
	t.Parallel()
	srv, st, eng, hub, hubTS, rm := setupWebhookE2EServer(t)
	// Use a small ring-buffer cap here so this E2E verifies overflow, drop summary, and single
	// consolidated wake without repeating 105 serial crypto+SQLite round-trips (full 100-cap
	// ring-buffer retention is covered in internal/relay/webhooks_test.go).
	const (
		offlineCap   = 15
		offlineDrops = 5
		offlineTotal = offlineCap + offlineDrops
	)
	hub.SetWebhookOptions(relay.WebhookOptions{
		MaxItemsPerRoute:  offlineCap,
		IngestPerIPMin:    500,
		IngestPerTokenMin: 500,
	})
	h := srv.Handler()
	ctx := context.Background()

	// 1. Create a public relay webhook source in wake mode.
	var created struct {
		Source store.IngressSource `json:"source"`
	}
	mustJSON(t, doReq(t, h, http.MethodPost, "/api/v1/ingress/sources", map[string]any{
		"id":              "train-alerts",
		"name":            "训练告警",
		"defaultMode":     "wake",
		"defaultTargets":  []string{"codex"},
		"maxWakesPerHour": 50,
		"relayEnabled":    true,
	}), http.StatusCreated, &created)
	if !created.Source.RelayEnabled || !strings.HasPrefix(created.Source.RelayWebhookURL, hubTS.URL+"/wh/") {
		t.Fatalf("expected public relay webhook URL, got %+v", created.Source)
	}

	waitUntil(t, 5*time.Second, "relay connected", func() bool { return rm.Status().Connected })

	// 2. Send a plain-text live POST -> delivered via WS notify -> wakes agent once.
	resp, err := http.Post(created.Source.RelayWebhookURL, "text/plain", strings.NewReader("训练跑完了，loss=0.12"))
	if err != nil {
		t.Fatalf("live POST: %v", err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusAccepted {
		t.Fatalf("expected 202, got %d", resp.StatusCode)
	}
	waitUntil(t, 5*time.Second, "live wake", func() bool {
		tp, err := st.GetTopicByExternalKey(ctx, "train-alerts:webhook")
		return err == nil && countAgentReplies(ctx, st, tp.ID) == 1
	})
	eng.Wait()

	// 3. Simulate offline period: stop outbound relay connection, push offlineTotal messages (> offlineCap).
	rm.SetDemandWebhookRelay(false)
	waitUntil(t, 5*time.Second, "relay disconnected", func() bool { return !rm.Status().Connected })
	waitWebhookSyncIdle(t, srv)

	for i := 1; i <= offlineTotal; i++ {
		body := fmt.Sprintf(`{"service":"gpu","seq":%d,"status":"ERROR"}`, i)
		r, err := http.Post(created.Source.RelayWebhookURL, "application/json", strings.NewReader(body))
		if err != nil {
			t.Fatalf("offline POST #%d: %v", i, err)
		}
		r.Body.Close()
		if r.StatusCode != http.StatusAccepted {
			t.Fatalf("offline POST #%d expected 202, got %d", i, r.StatusCode)
		}
	}

	// 4. Reconnect daemon -> fetches 5-drop overview + offlineCap newest items -> consolidates to ONE single wake!
	rm.SetDemandWebhookRelay(true)
	waitUntil(t, 14*time.Second, "consolidated batch wake", func() bool {
		tp, err := st.GetTopicByExternalKey(ctx, "train-alerts:webhook")
		if err != nil {
			return false
		}
		msgs, err := st.ListMessages(ctx, tp.ID, 0)
		if err != nil || len(msgs) < offlineCap+4 {
			return false
		}
		replies := 0
		for _, m := range msgs {
			if m.SenderType == store.SenderAgent {
				replies++
			}
		}
		return replies >= 2
	})
	eng.Wait()
	time.Sleep(50 * time.Millisecond)

	tp, err := st.GetTopicByExternalKey(ctx, "train-alerts:webhook")
	if err != nil {
		t.Fatalf("get topic: %v", err)
	}
	if replies := countAgentReplies(ctx, st, tp.ID); replies != 2 {
		t.Fatalf("expected exactly 2 total agent wakes (1 live + 1 consolidated batch), got %d", replies)
	}

	msgs, err := st.ListMessages(ctx, tp.ID, 0)
	if err != nil {
		t.Fatalf("list messages: %v", err)
	}
	foundOverview := false
	keptCount := 0
	var allEventBodies strings.Builder
	for _, m := range msgs {
		if m.SenderType != store.SenderEvent {
			continue
		}
		if strings.Contains(m.Content, fmt.Sprintf("离线期间共收到 %d 条消息", offlineTotal)) &&
			strings.Contains(m.Content, fmt.Sprintf("已丢弃最早的 %d 条", offlineDrops)) {
			foundOverview = true
		}
		if strings.Contains(m.Content, `"service": "gpu"`) {
			keptCount++
			allEventBodies.WriteString(m.Content)
		}
	}
	if !foundOverview {
		t.Fatalf("expected offline overflow overview message in topic")
	}
	if keptCount != offlineCap {
		t.Fatalf("expected %d retained buffered events persisted, got %d", offlineCap, keptCount)
	}
	bodyText := allEventBodies.String()
	if strings.Contains(bodyText, `"seq": 1,`) || strings.Contains(bodyText, `"seq": 5,`) ||
		!strings.Contains(bodyText, `"seq": 6,`) || !strings.Contains(bodyText, fmt.Sprintf(`"seq": %d,`, offlineTotal)) {
		t.Fatalf("expected oldest %d dropped (seq 1..5) and newest %d retained (seq 6..%d)", offlineDrops, offlineCap, offlineTotal)
	}

	// Relay inbox must be burned empty after consumption.
	if rem, err := rm.FetchWebhookInbox(ctx); err != nil || len(rem) != 0 {
		t.Fatalf("expected relay inbox empty after sync, got %+v err=%v", rem, err)
	}
}

func TestRelayWebhookOptionalHMACVerification(t *testing.T) {
	t.Parallel()
	srv, st, eng, _, hubTS, rm := setupWebhookE2EServer(t)
	h := srv.Handler()
	ctx := context.Background()

	var created struct {
		Source store.IngressSource `json:"source"`
	}
	mustJSON(t, doReq(t, h, http.MethodPost, "/api/v1/ingress/sources", map[string]any{
		"id":           "gh-hook",
		"name":         "GitHub",
		"defaultMode":  "record",
		"hmacSecret":   "gh-secret-42",
		"relayEnabled": true,
	}), http.StatusCreated, &created)
	waitUntil(t, 5*time.Second, "relay connected", func() bool { return rm.Status().Connected })

	// Bad signature is accepted by blind relay (202) but rejected locally before persisting.
	badReq, _ := http.NewRequest(http.MethodPost, created.Source.RelayWebhookURL, strings.NewReader(`{"action":"opened"}`))
	badReq.Header.Set("X-Hub-Signature-256", "sha256=deadbeef")
	badResp, err := http.DefaultClient.Do(badReq)
	if err != nil {
		t.Fatalf("bad hmac post: %v", err)
	}
	badResp.Body.Close()

	// Good signature passes local raw-byte HMAC verification.
	goodBody := `{"action":"merged","pr":99}`
	mac := hmac.New(sha256.New, []byte("gh-secret-42"))
	mac.Write([]byte(goodBody))
	sig := "sha256=" + hex.EncodeToString(mac.Sum(nil))
	goodReq, _ := http.NewRequest(http.MethodPost, created.Source.RelayWebhookURL, strings.NewReader(goodBody))
	goodReq.Header.Set("Content-Type", "application/json")
	goodReq.Header.Set("X-Hub-Signature-256", sig)
	goodReq.Header.Set("X-GitHub-Event", "pull_request")
	goodResp, err := http.DefaultClient.Do(goodReq)
	if err != nil {
		t.Fatalf("good hmac post: %v", err)
	}
	goodResp.Body.Close()
	if !strings.HasPrefix(created.Source.RelayWebhookURL, hubTS.URL+"/wh/") {
		t.Fatalf("unexpected url: %s", created.Source.RelayWebhookURL)
	}

	waitUntil(t, 5*time.Second, "valid hmac event persisted", func() bool {
		tp, err := st.GetTopicByExternalKey(ctx, "gh-hook:webhook")
		if err != nil {
			return false
		}
		msgs, _ := st.ListMessages(ctx, tp.ID, 0)
		return len(msgs) == 1 && strings.Contains(msgs[0].Content, `"pr": 99`)
	})
	eng.Wait()
}

func TestConditionalWakePatternCooldownAndCheckScript(t *testing.T) {
	t.Parallel()
	srv, st, eng, _, _, _ := setupWebhookE2EServer(t)
	h := srv.Handler()
	ctx := context.Background()

	// Cross-platform pre-flight check script: reads stdin, exits 0 iff "CRITICAL" present,
	// exits 2 if "CRASH_SCRIPT" present, otherwise exits 1 (skip).
	checkScript := `body=$(cat); case "$body" in *CRASH_SCRIPT*) echo "boom" >&2; exit 2 ;; *CRITICAL*) exit 0 ;; *) exit 1 ;; esac`
	if goruntime.GOOS == "windows" {
		checkScript = `$body = [Console]::In.ReadToEnd(); if ($body -match 'CRASH_SCRIPT') { [Console]::Error.WriteLine('boom'); exit 2 } elseif ($body -match 'CRITICAL') { exit 0 } else { exit 1 }`
	}

	var created struct {
		Source store.IngressSource `json:"source"`
		Token  string              `json:"token"`
	}
	mustJSON(t, doReq(t, h, http.MethodPost, "/api/v1/ingress/sources", map[string]any{
		"id":               "ops-guard",
		"name":             "运维守卫",
		"defaultMode":      "wake",
		"defaultTargets":   []string{"codex"},
		"maxWakesPerHour":  20,
		"wakePattern":      "ERROR|CRITICAL",
		"wakeCooldownSec":  300,
		"wakeCheckCmd":     checkScript,
		"wakeFallbackMode": "notify",
	}, withLocal), http.StatusCreated, &created)

	post := func(topicKey, body string) engine.EventResult {
		var res engine.EventResult
		mustJSON(t, doReq(t, h, http.MethodPost, "/api/v1/ingest/ops-guard", map[string]any{
			"topicKey": topicKey,
			"body":     body,
		}, withHeader("Authorization", "Bearer "+created.Token)), http.StatusAccepted, &res)
		eng.Wait()
		return res
	}

	// 1. Pattern miss -> 0-token fallback to notify (marks topic needs_reply, 0 wakes).
	r1 := post("k1", "INFO heartbeat ok")
	if r1.Action != "notified" || countAgentReplies(ctx, st, r1.TopicID) != 0 {
		t.Fatalf("pattern miss expected notified & 0 wakes, got %+v", r1)
	}
	tp1, _ := st.GetTopic(ctx, r1.TopicID)
	if tp1.Status != store.TopicNeedsReply {
		t.Fatalf("fallback notify expected topic needs_reply, got %s", tp1.Status)
	}

	// 2. Pattern hits (ERROR) but check script exits 1 (not CRITICAL) -> fallback notify, 0 wakes.
	r2 := post("k2", "ERROR minor retry")
	if r2.Action != "notified" || countAgentReplies(ctx, st, r2.TopicID) != 0 {
		t.Fatalf("check skip expected notified & 0 wakes, got %+v", r2)
	}

	// 3. Check script crashes (exit 2) -> fail-closed fallback (never burns tokens from untrusted input).
	r3 := post("k3", "ERROR CRASH_SCRIPT")
	if r3.Action != "notified" || countAgentReplies(ctx, st, r3.TopicID) != 0 {
		t.Fatalf("check error expected fail-closed fallback & 0 wakes, got %+v", r3)
	}

	// 4. Pattern + check script both match (CRITICAL) -> wakes agent!
	r4 := post("k4", "CRITICAL database down")
	if r4.Action != "woken" || countAgentReplies(ctx, st, r4.TopicID) != 1 {
		t.Fatalf("full match expected woken & 1 wake, got %+v", r4)
	}

	// 5. Immediate second matching event hits 300s cooldown -> falls back to 0-token notify.
	r5 := post("k5", "CRITICAL secondary alarm")
	if r5.Action != "notified" || countAgentReplies(ctx, st, r5.TopicID) != 0 {
		t.Fatalf("cooldown hit expected notified & 0 wakes, got %+v", r5)
	}
}

func TestIngressApprovalsAndADR017aSecurityBoundaries(t *testing.T) {
	t.Parallel()
	srv, st, eng, _, hubTS, _ := setupWebhookE2EServer(t)
	h := srv.Handler()
	ctx := context.Background()

	tp, err := st.CreateTopic(ctx, store.Topic{Title: "配置告警"}, nil)
	if err != nil {
		t.Fatalf("create topic: %v", err)
	}

	// 1. Agent/CLI cannot bypass approvals by calling direct ingress management APIs.
	if rec := doReq(t, h, http.MethodPost, "/api/v1/ingress/sources", map[string]any{
		"id": "sneaky", "name": "Sneaky", "defaultMode": "wake",
	}, withLocal, withHeader("X-Clowder-CLI", "1")); rec.Code != http.StatusForbidden {
		t.Fatalf("expected 403 for CLI direct create, got %d", rec.Code)
	}

	// 2. Remote request cannot set wakeCheckCmd directly on management API.
	if rec := doReq(t, h, http.MethodPost, "/api/v1/ingress/sources", map[string]any{
		"id": "remote-script", "name": "Remote", "defaultMode": "wake", "wakeCheckCmd": "echo hi",
	}, withRemoteTunnel); rec.Code != http.StatusForbidden {
		t.Fatalf("expected 403 for remote wakeCheckCmd create, got %d", rec.Code)
	}

	// 3. Agent proposes ingress.create WITH wakeCheckCmd & relayEnabled -> pending approval card.
	var apr store.Approval
	mustJSON(t, doReq(t, h, http.MethodPost, "/api/v1/approvals", map[string]any{
		"topicId":     tp.ID,
		"fromAgentId": "codex",
		"kind":        store.ApprovalKindAction,
		"actionType":  ActionIngressCreate,
		"payload": map[string]any{
			"id":               "ci-public",
			"name":             "CI 公网告警",
			"defaultMode":      "wake",
			"defaultTargets":   []string{"codex"},
			"relayEnabled":     true,
			"wakePattern":      "FAIL",
			"wakeCheckCmd":     "exit 0",
			"wakeFallbackMode": "record",
		},
	}, withLocal), http.StatusCreated, &apr)
	if apr.Status != store.ApprovalPending {
		t.Fatalf("expected pending approval, got %s", apr.Status)
	}

	// 3a. Agent/CLI cannot self-approve.
	if rec := doReq(t, h, http.MethodPost, "/api/v1/approvals/"+apr.ID+"/resolve", map[string]any{
		"decision": "approve",
	}, withLocal, withHeader("X-Clowder-CLI", "1")); rec.Code != http.StatusForbidden {
		t.Fatalf("expected 403 for CLI self-approve, got %d", rec.Code)
	}

	// 3b. Remote owned-node tunnel cannot approve an ingress proposal containing wakeCheckCmd (strictly local-only).
	if rec := doReq(t, h, http.MethodPost, "/api/v1/approvals/"+apr.ID+"/resolve", map[string]any{
		"decision": "approve",
	}, withLocal, func(r *http.Request) {
		*r = *r.WithContext(relay.WithOwnedNodeTunnel(relay.WithRemoteTunnel(r.Context())))
	}); rec.Code != http.StatusForbidden {
		t.Fatalf("expected 403 for owned-node remote approve of wakeCheckCmd, got %d", rec.Code)
	}

	// 3c. Local desktop human approves -> source created, public URL generated & registered on relay.
	var settled store.Approval
	mustJSON(t, doReq(t, h, http.MethodPost, "/api/v1/approvals/"+apr.ID+"/resolve", map[string]any{
		"decision": "approve",
	}, withLocal), http.StatusOK, &settled)
	eng.Wait()
	if settled.Status != store.ApprovalApproved || settled.ExecStatus != store.ApprovalExecSucceeded {
		t.Fatalf("expected approved+succeeded, got status=%s exec=%s err=%s", settled.Status, settled.ExecStatus, settled.ExecError)
	}
	if secCreated, gErr := st.GetIngressSource(ctx, "ci-public"); gErr != nil {
		t.Fatalf("get created source: %v", gErr)
	} else if !strings.Contains(settled.ExecSummary, hubTS.URL+"/wh/") ||
		!strings.Contains(settled.ExecSummary, "…") ||
		strings.Contains(settled.ExecSummary, secCreated.RelayToken) {
		t.Fatalf("expected approval receipt to redact raw token while showing prefix, got %q", settled.ExecSummary)
	}

	// 4. Proposal WITHOUT wakeCheckCmd: restricted phone tunnel still blocked (403), local approves update.
	var updApr store.Approval
	mustJSON(t, doReq(t, h, http.MethodPost, "/api/v1/approvals", map[string]any{
		"topicId":     tp.ID,
		"fromAgentId": "codex",
		"kind":        store.ApprovalKindAction,
		"actionType":  ActionIngressUpdate,
		"payload": map[string]any{
			"sourceId":         "ci-public",
			"rotateRelayToken": true,
			"wakePattern":      "PANIC",
		},
	}, withLocal), http.StatusCreated, &updApr)

	if rec := doReq(t, h, http.MethodPost, "/api/v1/approvals/"+updApr.ID+"/resolve", map[string]any{
		"decision": "approve",
	}, withLocal, withRemoteTunnel); rec.Code != http.StatusForbidden {
		t.Fatalf("expected 403 for phone approve of ingress.update, got %d", rec.Code)
	}

	mustJSON(t, doReq(t, h, http.MethodPost, "/api/v1/approvals/"+updApr.ID+"/resolve", map[string]any{
		"decision": "approve",
	}, withLocal), http.StatusOK, &settled)
	eng.Wait()

	sec, err := st.GetIngressSource(ctx, "ci-public")
	if err != nil || sec.WakePattern != "PANIC" {
		t.Fatalf("expected updated wakePattern=PANIC, got %+v err=%v", sec, err)
	}
}

func waitWebhookSyncIdle(t *testing.T, srv *Server) {
	t.Helper()
	waitUntil(t, 5*time.Second, "webhook sync idle", func() bool {
		srv.remoteState.webhookSyncMu.Lock()
		idle := !srv.remoteState.webhookSyncing
		srv.remoteState.webhookSyncMu.Unlock()
		return idle
	})
}

func disconnectWebhookRelayCleanly(t *testing.T, srv *Server, rm *relay.Manager) {
	t.Helper()
	waitUntil(t, 5*time.Second, "relay connected", func() bool { return rm.Status().Connected })
	waitWebhookSyncIdle(t, srv)
	rm.SetDemandWebhookRelay(false)
	waitUntil(t, 5*time.Second, "relay disconnected", func() bool { return !rm.Status().Connected })
	waitWebhookSyncIdle(t, srv)
}

func TestRelayWebhookBlock1ExactAckAndLargeInboxE2E(t *testing.T) {
	t.Parallel()
	srv, st, eng, _, _, rm := setupWebhookE2EServer(t)
	h := srv.Handler()
	ctx := context.Background()

	// Create an archived topic so wake-mode ingestion for source A fails deterministically.
	archivedTp, err := st.CreateTopic(ctx, store.Topic{Title: "已归档目标"}, nil)
	if err != nil {
		t.Fatalf("create topic: %v", err)
	}
	now := time.Now().UTC()
	archivedTp.Archived = true
	archivedTp.ArchivedAt = &now
	if _, err := st.UpdateTopic(ctx, archivedTp); err != nil {
		t.Fatalf("archive topic: %v", err)
	}

	var srcFail, srcOK struct {
		Source store.IngressSource `json:"source"`
	}
	mustJSON(t, doReq(t, h, http.MethodPost, "/api/v1/ingress/sources", map[string]any{
		"id": "src-fail", "name": "归档失败源", "defaultMode": "wake",
		"defaultTopicId": archivedTp.ID, "defaultTargets": []string{"codex"}, "relayEnabled": true,
	}), http.StatusCreated, &srcFail)
	mustJSON(t, doReq(t, h, http.MethodPost, "/api/v1/ingress/sources", map[string]any{
		"id": "src-ok", "name": "正常源", "defaultMode": "wake",
		"defaultTargets": []string{"codex"}, "relayEnabled": true,
	}), http.StatusCreated, &srcOK)

	// Keep daemon cleanly disconnected so we drive deterministic sync passes.
	disconnectWebhookRelayCleanly(t, srv, rm)

	// 1a. Push 1 failing item (archived wake topic) + 1 succeeding item; only the succeeded item may be ACKed.
	postWh := func(u, body string) {
		resp, err := http.Post(u, "text/plain", strings.NewReader(body))
		if err != nil {
			t.Fatalf("post %s: %v", u, err)
		}
		resp.Body.Close()
		if resp.StatusCode != http.StatusAccepted {
			t.Fatalf("expected 202, got %d", resp.StatusCode)
		}
	}
	postWh(srcFail.Source.RelayWebhookURL, "must-not-be-lost")
	postWh(srcOK.Source.RelayWebhookURL, "sibling-must-persist")

	srv.syncRelayWebhooksOnce(ctx)
	eng.Wait()

	// Sibling source succeeded; failed source item MUST remain un-ACKed on relay.
	tpOK, err := st.GetTopicByExternalKey(ctx, "src-ok:webhook")
	if err != nil {
		t.Fatalf("expected sibling topic persisted: %v", err)
	}
	if countAgentReplies(ctx, st, tpOK.ID) != 1 {
		t.Fatalf("expected sibling source woken once")
	}
	rem, err := rm.FetchWebhookInbox(ctx)
	if err != nil || len(rem) != 1 || len(rem[0].Items) != 1 {
		t.Fatalf("failed item must stay un-ACKed on relay, got %+v err=%v", rem, err)
	}

	// Unarchive topic and retry -> retained item now succeeds and relay inbox drains to 0.
	archivedTp.Archived = false
	archivedTp.ArchivedAt = nil
	if _, err := st.UpdateTopic(ctx, archivedTp); err != nil {
		t.Fatalf("unarchive topic: %v", err)
	}
	srv.syncRelayWebhooksOnce(ctx)
	eng.Wait()
	if countAgentReplies(ctx, st, archivedTp.ID) != 1 {
		t.Fatalf("expected retried item to wake once after unarchive")
	}
	if rem2, err := rm.FetchWebhookInbox(ctx); err != nil || len(rem2) != 0 {
		t.Fatalf("expected empty relay inbox after retry, got %+v err=%v", rem2, err)
	}

	// 1b. Push 24 x ~50 KiB notifications (>1.6 MiB total JSON, >1 MiB client read cap) + 1 small sibling message offline.
	// Carry the bulk in a structured JSON field so relay ciphertext/pagination stays >1.6 MiB without
	// flooding SQLite FTS5 trigram tokenization with 1.2 MiB of synthetic padding.
	pad := strings.Repeat("Z", 50*1024)
	for i := 1; i <= 24; i++ {
		postWh(srcOK.Source.RelayWebhookURL, fmt.Sprintf(`{"body":"build-%03d","pad":%q}`, i, pad))
	}
	postWh(srcFail.Source.RelayWebhookURL, "tiny-sibling-after-oversized-batch")

	srv.syncRelayWebhooksOnce(ctx)
	eng.Wait()

	msgsOK, err := st.ListMessages(ctx, tpOK.ID, 0)
	if err != nil {
		t.Fatalf("list src-ok messages: %v", err)
	}
	eventCount := 0
	for _, m := range msgsOK {
		if m.SenderType == store.SenderEvent {
			eventCount++
		}
	}
	if eventCount != 25 {
		t.Fatalf("expected 1 initial + 24 paginated 50KiB events persisted, got %d", eventCount)
	}
	if replies := countAgentReplies(ctx, st, tpOK.ID); replies != 2 {
		t.Fatalf("expected 1 initial + 1 consolidated batch wake across 24x50KiB paginated pull, got %d", replies)
	}
	if rem3, err := rm.FetchWebhookInbox(ctx); err != nil || len(rem3) != 0 {
		t.Fatalf("expected empty relay inbox after large pull, got %+v err=%v", rem3, err)
	}
}

func TestRelayWebhookBlock2UnifiedBatchCrossTopicJSONScriptLargeLogAndNotify(t *testing.T) {
	t.Parallel()
	srv, st, eng, _, _, rm := setupWebhookE2EServer(t)
	h := srv.Handler()
	ctx := context.Background()

	// Cross-platform strict single-JSON-object check script: fails if multiple items are concatenated.
	jsonCheckCmd := `python3 -c 'import sys,json; d=json.load(sys.stdin); sys.exit(0 if d.get("sev")=="high" else 1)'`
	if goruntime.GOOS == "windows" {
		jsonCheckCmd = `$d = [Console]::In.ReadToEnd() | ConvertFrom-Json; if ($d.sev -eq 'high') { exit 0 } else { exit 1 }`
	}

	createSrc := func(body map[string]any) store.IngressSource {
		var out struct {
			Source store.IngressSource `json:"source"`
		}
		mustJSON(t, doReq(t, h, http.MethodPost, "/api/v1/ingress/sources", body, withLocal), http.StatusCreated, &out)
		return out.Source
	}

	srcCross := createSrc(map[string]any{
		"id": "b2-cross", "name": "跨话题批", "defaultMode": "wake",
		"defaultTargets": []string{"codex"}, "relayEnabled": true,
	})
	srcJSON := createSrc(map[string]any{
		"id": "b2-json", "name": "JSON门卫", "defaultMode": "wake",
		"defaultTargets": []string{"codex"}, "wakeCheckCmd": jsonCheckCmd, "relayEnabled": true,
	})
	srcCrit := createSrc(map[string]any{
		"id": "b2-crit", "name": "日志尾告警", "defaultMode": "wake",
		"defaultTargets": []string{"codex"}, "wakePattern": "CRITICAL", "relayEnabled": true,
	})
	srcNotify := createSrc(map[string]any{
		"id": "b2-notify", "name": "混合提醒", "defaultMode": "wake",
		"defaultTargets": []string{"codex"}, "wakePattern": "NEVER_MATCH",
		"wakeFallbackMode": "record", "relayEnabled": true,
	})

	disconnectWebhookRelayCleanly(t, srv, rm)

	postJSON := func(u, payload string) {
		resp, err := http.Post(u, "application/json", strings.NewReader(payload))
		if err != nil {
			t.Fatalf("post %s: %v", u, err)
		}
		resp.Body.Close()
		if resp.StatusCode != http.StatusAccepted {
			t.Fatalf("expected 202, got %d", resp.StatusCode)
		}
	}

	// Case 1: 3 messages on 3 distinct topicKeys -> at most 1 total wake across all 3 topics.
	for _, tk := range []string{"t1", "t2", "t3"} {
		postJSON(srcCross.RelayWebhookURL, fmt.Sprintf(`{"topicKey":%q,"body":"alert %s"}`, tk, tk))
	}

	// Case 2: 2 valid JSON payloads -> each sent untouched on stdin -> passes strict JSON parser -> 1 wake.
	postJSON(srcJSON.RelayWebhookURL, `{"sev":"low","msg":"ignore"}`)
	postJSON(srcJSON.RelayWebhookURL, `{"sev":"high","msg":"wake-me"}`)

	// Case 3: 12 x 6 KiB (>72 KiB, past legacy 64 KiB truncation) normal logs + 13th CRITICAL log -> matches -> 1 wake.
	filler := strings.Repeat("i", 6*1024)
	for i := 1; i <= 12; i++ {
		postJSON(srcCrit.RelayWebhookURL, fmt.Sprintf(`{"body":"INFO #%02d %s"}`, i, filler))
	}
	postJSON(srcCrit.RelayWebhookURL, `{"body":"CRITICAL tail alarm #13"}`)

	// Case 4: Explicit notify + non-matching wake (fallback record) in same topic -> topic MUST stay needs_reply.
	postJSON(srcNotify.RelayWebhookURL, `{"topicKey":"mix","mode":"notify","body":"please check me"}`)
	postJSON(srcNotify.RelayWebhookURL, `{"topicKey":"mix","body":"ordinary log line"}`)

	srv.syncRelayWebhooksOnce(ctx)
	eng.Wait()

	// Verify Case 1: all 3 topics persisted, total wakes across all 3 == 1.
	totalCrossWakes := 0
	for _, tk := range []string{"t1", "t2", "t3"} {
		tp, err := st.GetTopicByExternalKey(ctx, "b2-cross:"+tk)
		if err != nil {
			t.Fatalf("missing cross topic %s: %v", tk, err)
		}
		totalCrossWakes += countAgentReplies(ctx, st, tp.ID)
	}
	if totalCrossWakes != 1 {
		t.Fatalf("case 1: expected 1 total wake across 3 topics, got %d", totalCrossWakes)
	}

	// Verify Case 2: strict JSON stdin script matched & woke once.
	tpJSON, err := st.GetTopicByExternalKey(ctx, "b2-json:webhook")
	if err != nil {
		t.Fatalf("missing json topic: %v", err)
	}
	if w := countAgentReplies(ctx, st, tpJSON.ID); w != 1 {
		t.Fatalf("case 2: expected 1 wake from per-item raw JSON stdin, got %d", w)
	}

	// Verify Case 3: all 71 logs persisted and 71st CRITICAL matched & woke once.
	tpCrit, err := st.GetTopicByExternalKey(ctx, "b2-crit:webhook")
	if err != nil {
		t.Fatalf("missing crit topic: %v", err)
	}
	if w := countAgentReplies(ctx, st, tpCrit.ID); w != 1 {
		t.Fatalf("case 3: expected 1 wake for 71st CRITICAL log, got %d", w)
	}

	// Verify Case 4: explicit notify preserved as needs_reply (not swallowed by fallback record).
	tpMix, err := st.GetTopicByExternalKey(ctx, "b2-notify:mix")
	if err != nil {
		t.Fatalf("missing notify mix topic: %v", err)
	}
	if tpMix.Status != store.TopicNeedsReply {
		t.Fatalf("case 4: expected topic status needs_reply, got %s", tpMix.Status)
	}
	if w := countAgentReplies(ctx, st, tpMix.ID); w != 0 {
		t.Fatalf("case 4: expected 0 agent wakes, got %d", w)
	}
}

func TestRelayWebhookBlock3RelaySwitchRevokeAndStrictQuotaErrors(t *testing.T) {
	t.Parallel()
	srv, st, eng, hubA, hubATS, _ := setupWebhookE2EServer(t)
	h := srv.Handler()
	ctx := context.Background()

	// Limit hub A to 2 routes per device to test strict quota rejection cleanly.
	hubA.SetWebhookOptions(relay.WebhookOptions{MaxRoutesPerDevice: 2})

	hubB := relay.NewHub("", nil, "v-e2e-b")
	t.Cleanup(func() { hubB.Close() })
	if err := hubB.EnableRooms(t.TempDir()); err != nil {
		t.Fatalf("enable rooms B: %v", err)
	}
	hubBTS := httptest.NewServer(hubB.Handler())
	t.Cleanup(hubBTS.Close)

	postStatus := func(u string) int {
		resp, err := http.Post(u, "text/plain", strings.NewReader("probe"))
		if err != nil {
			t.Fatalf("POST %s: %v", u, err)
		}
		resp.Body.Close()
		return resp.StatusCode
	}

	// 3b. Create 2 public sources (succeeds), 3rd exceeds quota -> 429 & NOT saved locally!
	var s1, s2 struct {
		Source store.IngressSource `json:"source"`
	}
	mustJSON(t, doReq(t, h, http.MethodPost, "/api/v1/ingress/sources", map[string]any{
		"id": "q1", "name": "Q1", "defaultMode": "record", "relayEnabled": true,
	}), http.StatusCreated, &s1)
	mustJSON(t, doReq(t, h, http.MethodPost, "/api/v1/ingress/sources", map[string]any{
		"id": "q2", "name": "Q2", "defaultMode": "record", "relayEnabled": true,
	}), http.StatusCreated, &s2)

	if rec := doReq(t, h, http.MethodPost, "/api/v1/ingress/sources", map[string]any{
		"id": "q3", "name": "Q3", "defaultMode": "record", "relayEnabled": true,
	}); rec.Code != http.StatusTooManyRequests {
		t.Fatalf("3b: expected 429 on quota overflow, got %d body=%s", rec.Code, rec.Body.String())
	}
	if _, err := st.GetIngressSource(ctx, "q3"); err == nil {
		t.Fatal("3b: rejected quota-overflow source must not be persisted locally")
	}

	// Local-only source cannot enable relay while over quota (PATCH returns 429, relayEnabled stays false).
	mustJSON(t, doReq(t, h, http.MethodPost, "/api/v1/ingress/sources", map[string]any{
		"id": "local-only", "name": "Local", "defaultMode": "record", "relayEnabled": false,
	}), http.StatusCreated, &struct{}{})
	if rec := doReq(t, h, http.MethodPatch, "/api/v1/ingress/sources/local-only", map[string]any{
		"relayEnabled": true,
	}); rec.Code != http.StatusTooManyRequests {
		t.Fatalf("3b PATCH: expected 429 on quota overflow, got %d", rec.Code)
	}
	if sec, _ := st.GetIngressSource(ctx, "local-only"); sec.RelayEnabled {
		t.Fatal("3b PATCH: relayEnabled must remain false when relay rejects registration")
	}

	// Approval execution also fails cleanly instead of persisting a 404 URL.
	tp, _ := st.CreateTopic(ctx, store.Topic{Title: "限额审批"}, nil)
	var apr store.Approval
	mustJSON(t, doReq(t, h, http.MethodPost, "/api/v1/approvals", map[string]any{
		"topicId": tp.ID, "fromAgentId": "codex", "kind": store.ApprovalKindAction,
		"actionType": ActionIngressCreate,
		"payload":    map[string]any{"id": "q-apr", "name": "QApr", "defaultMode": "record", "relayEnabled": true},
	}, withLocal), http.StatusCreated, &apr)
	var settled store.Approval
	mustJSON(t, doReq(t, h, http.MethodPost, "/api/v1/approvals/"+apr.ID+"/resolve", map[string]any{
		"decision": "approve",
	}, withLocal), http.StatusOK, &settled)
	eng.Wait()
	if settled.ExecStatus != store.ApprovalExecFailed {
		t.Fatalf("3b approval: expected failed exec status on quota overflow, got %s", settled.ExecStatus)
	}
	if _, err := st.GetIngressSource(ctx, "q-apr"); err == nil {
		t.Fatal("3b approval: rejected source must not be persisted locally")
	}

	// 3a. Switch relay A -> B via PUT /api/v1/relay/config -> old A immediately returns 404, new B returns 202.
	sec1, _ := st.GetIngressSource(ctx, "q1")
	urlOnA := hubATS.URL + "/wh/" + sec1.RelayToken
	urlOnB := hubBTS.URL + "/wh/" + sec1.RelayToken
	if code := postStatus(urlOnA); code != http.StatusAccepted {
		t.Fatalf("3a before switch: expected A=202, got %d", code)
	}
	mustJSON(t, doReq(t, h, http.MethodPut, "/api/v1/relay/config", map[string]any{
		"relayUrl": hubBTS.URL,
	}, withLocal), http.StatusOK, &struct{}{})

	if codeA, codeB := postStatus(urlOnA), postStatus(urlOnB); codeA != http.StatusNotFound || codeB != http.StatusAccepted {
		t.Fatalf("3a after switch A->B: expected A=404 B=202, got A=%d B=%d", codeA, codeB)
	}

	// Disabling q1 revokes on B as well -> both A and B return 404.
	mustJSON(t, doReq(t, h, http.MethodPatch, "/api/v1/ingress/sources/q1", map[string]any{
		"enabled": false,
	}, withLocal), http.StatusOK, &struct{}{})
	if codeA, codeB := postStatus(urlOnA), postStatus(urlOnB); codeA != http.StatusNotFound || codeB != http.StatusNotFound {
		t.Fatalf("3a after disable: expected A=404 B=404, got A=%d B=%d", codeA, codeB)
	}
}

func TestRelayWebhookSwitchToUnsupportedOrTightRelayPreservesOldRelay(t *testing.T) {
	t.Parallel()
	srv, st, _, _, hubATS, _ := setupWebhookE2EServer(t)
	h := srv.Handler()
	ctx := context.Background()

	// Create 2 active public webhook sources on relay A.
	var s1, s2 struct {
		Source store.IngressSource `json:"source"`
	}
	mustJSON(t, doReq(t, h, http.MethodPost, "/api/v1/ingress/sources", map[string]any{
		"id": "keep-a1", "name": "Keep A1", "defaultMode": "record", "relayEnabled": true,
	}), http.StatusCreated, &s1)
	mustJSON(t, doReq(t, h, http.MethodPost, "/api/v1/ingress/sources", map[string]any{
		"id": "keep-a2", "name": "Keep A2", "defaultMode": "record", "relayEnabled": true,
	}), http.StatusCreated, &s2)

	postBody := func(u, body string) int {
		resp, err := http.Post(u, "text/plain", strings.NewReader(body))
		if err != nil {
			t.Fatalf("POST %s: %v", u, err)
		}
		resp.Body.Close()
		return resp.StatusCode
	}
	if code := postBody(s1.Source.RelayWebhookURL, "before-switch"); code != http.StatusAccepted {
		t.Fatalf("before switch: expected A=202, got %d", code)
	}
	waitUntil(t, 4*time.Second, "initial delivery on relay A", func() bool {
		tp, err := st.GetTopicByExternalKey(ctx, "keep-a1:webhook")
		if err != nil {
			return false
		}
		msgs, _ := st.ListMessages(ctx, tp.ID, 0)
		return len(msgs) >= 1
	})

	// Case 1: Legacy relay without webhook routes (returns 405 on /relay/webhooks/* and /wh/*).
	legacyMux := http.NewServeMux()
	legacyMux.HandleFunc("GET /relay/health", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"status":"ok","mode":"relay"}`))
	})
	legacyMux.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
	})
	legacyTS := httptest.NewServer(legacyMux)
	t.Cleanup(legacyTS.Close)

	if rec := doReq(t, h, http.MethodPut, "/api/v1/relay/config", map[string]any{
		"relayUrl": legacyTS.URL,
	}, withLocal); rec.Code != http.StatusNotImplemented {
		t.Fatalf("switch to legacy relay: expected 501, got %d body=%s", rec.Code, rec.Body.String())
	}

	// Config, listed URLs, and relay A delivery must remain intact.
	var status relay.StatusView
	mustJSON(t, doReq(t, h, http.MethodGet, "/api/v1/relay/status", nil, withLocal), http.StatusOK, &status)
	if status.RelayURL != hubATS.URL {
		t.Fatalf("relay URL mutated after rejected switch: got %q want %q", status.RelayURL, hubATS.URL)
	}
	var listed struct {
		Sources []store.IngressSource `json:"sources"`
	}
	mustJSON(t, doReq(t, h, http.MethodGet, "/api/v1/ingress/sources", nil, withLocal), http.StatusOK, &listed)
	for _, src := range listed.Sources {
		if src.ID == "keep-a1" && src.RelayWebhookURL != s1.Source.RelayWebhookURL {
			t.Fatalf("listed URL mutated after rejected switch: got %q want %q", src.RelayWebhookURL, s1.Source.RelayWebhookURL)
		}
	}
	if code := postBody(s1.Source.RelayWebhookURL, "after-failed-switch"); code != http.StatusAccepted {
		t.Fatalf("relay A route unexpectedly revoked on failed switch: got %d", code)
	}
	waitUntil(t, 4*time.Second, "continued delivery on relay A after rejected switch", func() bool {
		tp, err := st.GetTopicByExternalKey(ctx, "keep-a1:webhook")
		if err != nil {
			return false
		}
		msgs, _ := st.ListMessages(ctx, tp.ID, 0)
		return len(msgs) >= 2
	})

	// Case 2: Target relay C supports webhooks but caps routes at 1 (< 2 active sources).
	// Partial registration on C must roll back cleanly and keep relay A intact.
	hubC := relay.NewHub("", nil, "v-e2e-c")
	t.Cleanup(func() { hubC.Close() })
	if err := hubC.EnableRooms(t.TempDir()); err != nil {
		t.Fatalf("enable rooms C: %v", err)
	}
	hubC.SetWebhookOptions(relay.WebhookOptions{MaxRoutesPerDevice: 1})
	hubCTS := httptest.NewServer(hubC.Handler())
	t.Cleanup(hubCTS.Close)

	if rec := doReq(t, h, http.MethodPut, "/api/v1/relay/config", map[string]any{
		"relayUrl": hubCTS.URL,
	}, withLocal); rec.Code != http.StatusTooManyRequests {
		t.Fatalf("switch to tight-quota relay: expected 429, got %d body=%s", rec.Code, rec.Body.String())
	}

	sec1, _ := st.GetIngressSource(ctx, "keep-a1")
	sec2, _ := st.GetIngressSource(ctx, "keep-a2")
	if code1, code2 := postBody(hubCTS.URL+"/wh/"+sec1.RelayToken, "p"), postBody(hubCTS.URL+"/wh/"+sec2.RelayToken, "p"); code1 != http.StatusNotFound || code2 != http.StatusNotFound {
		t.Fatalf("partial routes on C were not rolled back: c1=%d c2=%d", code1, code2)
	}
	if code1, code2 := postBody(s1.Source.RelayWebhookURL, "still-a1"), postBody(s2.Source.RelayWebhookURL, "still-a2"); code1 != http.StatusAccepted || code2 != http.StatusAccepted {
		t.Fatalf("relay A routes damaged after tight-quota rejection: a1=%d a2=%d", code1, code2)
	}
}

func TestPublicWebhookAndIngestStripUntrustedFieldsAndBlockProtectedDefaults(t *testing.T) {
	t.Parallel()
	srv, st, eng, _, _, rm := setupWebhookE2EServer(t)
	h := srv.Handler()
	ctx := context.Background()

	if _, err := st.CreateAgent(ctx, store.Agent{ID: "claude", Name: "Claude", DisplayName: "Claude", Adapter: "mock", Available: true}); err != nil {
		t.Fatal(err)
	}

	// 1. Reserved source IDs and protected defaultTopicId must be rejected on create.
	for _, rid := range []string{"clowder", "plugin", "friend", "friend-thread", "group", "device"} {
		if rec := doReq(t, h, http.MethodPost, "/api/v1/ingress/sources", map[string]any{"id": rid, "name": rid}); rec.Code != http.StatusBadRequest {
			t.Fatalf("reserved source id %q expected 400, got %d", rid, rec.Code)
		}
	}
	for _, key := range []string{
		store.CompanionTopicExternalKey,
		store.FriendTopicExternalKey("p1"),
		store.GroupTopicExternalKey("g1"),
		store.DeviceTopicExternalKey("d1"),
		store.PluginExternalTopicKeyPrefix + "demo:r1",
	} {
		prot, _ := st.CreateTopic(ctx, store.Topic{Title: "Prot " + key, ExternalKey: key}, nil)
		if rec := doReq(t, h, http.MethodPost, "/api/v1/ingress/sources", map[string]any{
			"id": "bad-def", "name": "Bad", "defaultTopicId": prot.ID,
		}); rec.Code != http.StatusBadRequest {
			t.Fatalf("protected defaultTopicId %s expected 400, got %d", key, rec.Code)
		}
	}

	// 2. Create a bound source pinned to boundTp / boundProj / codex.
	boundProj, _ := st.EnsureProject(ctx, "bound", t.TempDir())
	otherProj, _ := st.EnsureProject(ctx, "other", t.TempDir())
	boundTp, _ := st.CreateTopic(ctx, store.Topic{Title: "Bound Topic"}, []string{boundProj.ID})
	otherTp, _ := st.CreateTopic(ctx, store.Topic{Title: "Other Topic"}, []string{otherProj.ID})
	evilPath := t.TempDir()

	var created struct {
		Source store.IngressSource `json:"source"`
		Token  string              `json:"token"`
	}
	mustJSON(t, doReq(t, h, http.MethodPost, "/api/v1/ingress/sources", map[string]any{
		"id": "sec-hook", "name": "SecHook", "defaultMode": "wake",
		"defaultTopicId": boundTp.ID, "defaultProjectId": boundProj.ID,
		"defaultTargets": []string{"codex"}, "relayEnabled": true,
	}), http.StatusCreated, &created)
	waitUntil(t, 5*time.Second, "relay connected", func() bool { return rm.Status().Connected })

	malicious := map[string]any{
		"topicId": otherTp.ID, "topicKey": "escape", "projectId": otherProj.ID,
		"projectPath": evilPath, "targets": []string{"claude"}, "body": "untrusted attempt",
	}

	// 2a. Public /wh/{token} strips all routing/project/target overrides and delivers to boundTp/codex.
	rawMal, _ := json.Marshal(malicious)
	resp, err := http.Post(created.Source.RelayWebhookURL, "application/json", strings.NewReader(string(rawMal)))
	if err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusAccepted {
		t.Fatalf("public webhook POST expected 202, got %d", resp.StatusCode)
	}
	waitUntil(t, 5*time.Second, "webhook reply", func() bool { return countAgentReplies(ctx, st, boundTp.ID) == 1 })
	eng.Wait()

	afterWhMsgs, _ := st.ListMessages(ctx, boundTp.ID, 0)
	whEvents, whCodex := 0, 0
	for _, m := range afterWhMsgs {
		if m.SenderType == store.SenderEvent {
			whEvents++
		} else if m.SenderType == store.SenderAgent {
			if m.AgentID != "codex" {
				t.Fatalf("public webhook woke unauthorized agent %q", m.AgentID)
			}
			whCodex++
		}
	}
	if whEvents != 1 || whCodex != 1 {
		t.Fatalf("public webhook positive delivery mismatch: events=%d codexReplies=%d", whEvents, whCodex)
	}

	// 2b. Authenticated /api/v1/ingest/{id} also strips all routing/project/target overrides.
	var ingRes engine.EventResult
	mustJSON(t, doReq(t, h, http.MethodPost, "/api/v1/ingest/sec-hook", malicious,
		withHeader("Authorization", "Bearer "+created.Token)), http.StatusAccepted, &ingRes)
	eng.Wait()
	if ingRes.TopicID != boundTp.ID || len(ingRes.Targets) != 1 || ingRes.Targets[0] != "codex" {
		t.Fatalf("ingest allowed override: %+v", ingRes)
	}

	if msgs, _ := st.ListMessages(ctx, otherTp.ID, 0); len(msgs) != 0 {
		t.Fatalf("untrusted payloads leaked into otherTp: %d messages", len(msgs))
	}
	boundMsgs, _ := st.ListMessages(ctx, boundTp.ID, 0)
	for _, m := range boundMsgs {
		if m.SenderType == store.SenderAgent && m.AgentID != "codex" {
			t.Fatalf("untrusted payload woke unauthorized agent %q", m.AgentID)
		}
	}
	projs, _ := st.ListProjects(ctx)
	for _, p := range projs {
		if p.Path == evilPath {
			t.Fatalf("untrusted payload registered evil projectPath %q", evilPath)
		}
	}
}

func TestRelayWebhookZeroSourcesSkipsLegacyRelayPolling(t *testing.T) {
	t.Parallel()
	srv, _, _, _ := newTestServer(t, store.Agent{ID: "codex", Name: "Codex", DisplayName: "Codex", Adapter: "mock", Available: true})
	h := srv.Handler()

	var webhookHits atomic.Int32
	legacyMux := http.NewServeMux()
	legacyMux.HandleFunc("GET /relay/health", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"status":"ok","mode":"relay"}`))
	})
	legacyMux.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) {
		if strings.HasPrefix(r.URL.Path, "/relay/webhooks/") {
			webhookHits.Add(1)
		}
		if r.Method != http.MethodGet && r.Method != http.MethodHead {
			http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
			return
		}
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		_, _ = w.Write([]byte(`<!doctype html><html><head><link rel="manifest" href="/site.webmanifest" /><title>猫咖 · Clowder</title></head><body><div id="root"></div></body></html>`))
	})
	legacyTS := httptest.NewServer(legacyMux)
	t.Cleanup(legacyTS.Close)

	rm, err := relay.NewManager(filepath.Join(t.TempDir(), "relay.json"), srv.Handler(), "v-e2e")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { rm.Close() })
	u := legacyTS.URL
	if _, err := rm.UpdateConfig(nil, &u, nil, nil); err != nil {
		t.Fatal(err)
	}
	srv.SetRelayManager(rm)

	// Reconcile/sync with 0 public webhook sources (even with a local-only source) must issue 0 relay webhook requests.
	mustJSON(t, doReq(t, h, http.MethodPost, "/api/v1/ingress/sources", map[string]any{
		"id": "local-src", "name": "Local", "defaultMode": "record", "relayEnabled": false,
	}), http.StatusCreated, &struct{}{})
	srv.triggerWebhookSync(true)
	waitWebhookSyncIdle(t, srv)
	mustJSON(t, doReq(t, h, http.MethodDelete, "/api/v1/ingress/sources/local-src", nil), http.StatusOK, &struct{}{})
	if hits := webhookHits.Load(); hits != 0 {
		t.Fatalf("expected 0 /relay/webhooks/* requests when no public source is enabled, got %d", hits)
	}

	// Explicitly enabling a public webhook against the legacy relay still returns 501 clearly.
	if rec := doReq(t, h, http.MethodPost, "/api/v1/ingress/sources", map[string]any{
		"id": "pub-src", "name": "Pub", "defaultMode": "record", "relayEnabled": true,
	}); rec.Code != http.StatusNotImplemented {
		t.Fatalf("expected 501 when enabling public webhook on legacy relay, got %d body=%s", rec.Code, rec.Body.String())
	}
}

func TestRelayWebhookSourceCreatedDuringInflightInboxFetchNotDeleted(t *testing.T) {
	t.Parallel()
	srv, st, eng, _ := newTestServer(t, store.Agent{
		ID: "codex", Name: "Codex", DisplayName: "Codex", Adapter: "mock", Available: true,
	})
	h := srv.Handler()
	ctx := context.Background()

	// Wrap a real Hub so the first GET /relay/webhooks/inbox pauses while a new source B
	// is created and receives its first POST; verify B is persisted and never deleted.
	hub := relay.NewHub("", nil, "v-race")
	t.Cleanup(func() { hub.Close() })
	hubHandler := hub.Handler()

	gateEntered := make(chan struct{})
	releaseGate := make(chan struct{})
	var gatedOnce atomic.Bool
	var deleteHits atomic.Int32
	gatedTS := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method == http.MethodDelete && strings.HasPrefix(r.URL.Path, "/relay/webhooks/routes/") {
			deleteHits.Add(1)
		}
		if r.Method == http.MethodGet && r.URL.Path == "/relay/webhooks/inbox" && gatedOnce.CompareAndSwap(false, true) {
			close(gateEntered)
			<-releaseGate
		}
		hubHandler.ServeHTTP(w, r)
	}))
	t.Cleanup(gatedTS.Close)

	rm, err := relay.NewManager(filepath.Join(t.TempDir(), "relay-race.json"), srv.Handler(), "v-race")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { rm.Close() })
	u := gatedTS.URL
	if _, err := rm.UpdateConfig(nil, &u, nil, nil); err != nil {
		t.Fatal(err)
	}
	srv.SetRelayManager(rm)

	var srcA, srcB struct {
		Source store.IngressSource `json:"source"`
	}
	mustJSON(t, doReq(t, h, http.MethodPost, "/api/v1/ingress/sources", map[string]any{
		"id": "src-a", "name": "SrcA", "defaultMode": "record", "relayEnabled": true,
	}), http.StatusCreated, &srcA)
	waitUntil(t, 5*time.Second, "relay connected", func() bool { return rm.Status().Connected })

	// Trigger inbox fetch via source A notification and pause inside GET /relay/webhooks/inbox.
	respA, err := http.Post(srcA.Source.RelayWebhookURL, "text/plain", strings.NewReader("from-a"))
	if err != nil {
		t.Fatal(err)
	}
	respA.Body.Close()
	select {
	case <-gateEntered:
	case <-time.After(5 * time.Second):
		t.Fatal("timed out waiting for inflight inbox fetch gate")
	}

	// While inbox fetch is in flight, create enabled source B and POST its first message.
	mustJSON(t, doReq(t, h, http.MethodPost, "/api/v1/ingress/sources", map[string]any{
		"id": "src-b", "name": "SrcB", "defaultMode": "record", "relayEnabled": true,
	}), http.StatusCreated, &srcB)
	respB1, err := http.Post(srcB.Source.RelayWebhookURL, "text/plain", strings.NewReader("first-b"))
	if err != nil {
		t.Fatal(err)
	}
	respB1.Body.Close()
	if respB1.StatusCode != http.StatusAccepted {
		t.Fatalf("first POST to B expected 202, got %d", respB1.StatusCode)
	}

	// Release GET /relay/webhooks/inbox and wait for sync loop to settle.
	close(releaseGate)
	waitWebhookSyncIdle(t, srv)
	eng.Wait()

	if d := deleteHits.Load(); d != 0 {
		t.Fatalf("inflight fetch must not delete newly created route B: deleteHits=%d", d)
	}
	tpB, err := st.GetTopicByExternalKey(ctx, "src-b:webhook")
	if err != nil {
		t.Fatalf("expected source B first message persisted: %v", err)
	}
	if msgs, _ := st.ListMessages(ctx, tpB.ID, 0); len(msgs) != 1 {
		t.Fatalf("expected 1 persisted message for B, got %d", len(msgs))
	}
	respB2, err := http.Post(srcB.Source.RelayWebhookURL, "text/plain", strings.NewReader("second-b"))
	if err != nil {
		t.Fatal(err)
	}
	respB2.Body.Close()
	if respB2.StatusCode != http.StatusAccepted {
		t.Fatalf("second POST to B expected 202, got %d", respB2.StatusCode)
	}
}

func TestSyncHostRelayPolicySwitchWebhookGuard(t *testing.T) {
	t.Parallel()
	srv, st, eng, _ := newTestServer(t, store.Agent{ID: "codex", Name: "Codex", DisplayName: "Codex", Adapter: "mock", Available: true})
	h := srv.Handler()
	ctx := context.Background()

	newHubServer := func() (*relay.Hub, *httptest.Server) {
		hub := relay.NewHub("", nil, "v-pol")
		t.Cleanup(func() { hub.Close() })
		ts := httptest.NewServer(hub.Handler())
		t.Cleanup(ts.Close)
		return hub, ts
	}
	_, tsA := newHubServer()
	_, tsB := newHubServer()

	// Legacy C accepts daemon WS/health normally but returns 405 for /relay/webhooks/* and /wh/*.
	hubC := relay.NewHub("", nil, "v-legacy-c")
	t.Cleanup(func() { hubC.Close() })
	hubCHandler := hubC.Handler()
	tsLegacyC := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if strings.HasPrefix(r.URL.Path, "/relay/webhooks/") || strings.HasPrefix(r.URL.Path, "/wh/") {
			http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
			return
		}
		hubCHandler.ServeHTTP(w, r)
	}))
	t.Cleanup(tsLegacyC.Close)

	tmpDir := t.TempDir()
	extDir := filepath.Join(tmpDir, "plugins", "policy-relay")
	if err := os.MkdirAll(extDir, 0o755); err != nil {
		t.Fatal(err)
	}
	writePolicy := func(spec plugins.HostRelaySpec) {
		mf, _ := json.Marshal(plugins.Manifest{
			SchemaVersion: plugins.ExtensionSchemaVer, ID: "policy-relay", Name: "Policy Relay", Version: "1.0.0", Kind: "extension",
			Host: &plugins.HostSpec{Relay: &spec},
		})
		if err := os.WriteFile(filepath.Join(extDir, plugins.ManifestFileName), mf, 0o644); err != nil {
			t.Fatal(err)
		}
	}
	writePolicy(plugins.HostRelaySpec{DefaultRelayURL: tsA.URL})
	pm := plugins.NewManager(filepath.Join(tmpDir, "plugins"), nil)
	pm.Reload()

	rm, err := relay.NewManager(filepath.Join(tmpDir, "relay.json"), srv.Handler(), "v-pol")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { rm.Close() })
	srv.SetPluginsManager(pm)
	srv.SetRelayManager(rm)

	mustJSON(t, doReq(t, h, http.MethodPost, "/api/v1/ingress/sources", map[string]any{
		"id": "pol-hook", "name": "PolHook", "defaultMode": "record", "relayEnabled": true,
	}), http.StatusCreated, &struct{}{})
	sec, _ := st.GetIngressSource(ctx, "pol-hook")

	postStatus := func(u, body string) int {
		resp, err := http.Post(u, "text/plain", strings.NewReader(body))
		if err != nil {
			t.Fatalf("POST %s: %v", u, err)
		}
		resp.Body.Close()
		return resp.StatusCode
	}
	displayedURL := func() string {
		var out struct {
			Sources []store.IngressSource `json:"sources"`
		}
		mustJSON(t, doReq(t, h, http.MethodGet, "/api/v1/ingress/sources", nil), http.StatusOK, &out)
		for _, s := range out.Sources {
			if s.ID == "pol-hook" {
				return s.RelayWebhookURL
			}
		}
		return ""
	}
	countPolMsgs := func() int {
		tp, err := st.GetTopicByExternalKey(ctx, "pol-hook:webhook")
		if err != nil {
			return 0
		}
		msgs, _ := st.ListMessages(ctx, tp.ID, 0)
		return len(msgs)
	}

	// 1. Policy switches A -> B: pre-registers on B before revoking A; displayed URL and delivery follow B.
	writePolicy(plugins.HostRelaySpec{DefaultRelayURL: tsB.URL})
	pm.Reload()
	if codeA, codeB := postStatus(tsA.URL+"/wh/"+sec.RelayToken, "stale-a"), postStatus(tsB.URL+"/wh/"+sec.RelayToken, "hello-b1"); codeA != http.StatusNotFound || codeB != http.StatusAccepted {
		t.Fatalf("policy switch A->B expected A=404 B=202, got A=%d B=%d", codeA, codeB)
	}
	if got := displayedURL(); got != tsB.URL+"/wh/"+sec.RelayToken {
		t.Fatalf("displayed URL after A->B = %q, want B", got)
	}
	waitUntil(t, 5*time.Second, "message persisted from B", func() bool { return countPolMsgs() == 1 })
	eng.Wait()

	// 2. Policy switches B -> legacy C (WS ok, webhooks 405, old B still permitted):
	//    must keep B as active/displayed relay so deliveries to B continue to persist.
	writePolicy(plugins.HostRelaySpec{DefaultRelayURL: tsLegacyC.URL})
	pm.Reload()
	if got := displayedURL(); got != tsB.URL+"/wh/"+sec.RelayToken {
		t.Fatalf("displayed URL after rejected B->C must stay on B, got %q", got)
	}
	if codeB := postStatus(tsB.URL+"/wh/"+sec.RelayToken, "hello-b2"); codeB != http.StatusAccepted {
		t.Fatalf("old B must remain 202 when legacy C rejected pre-registration, got %d", codeB)
	}
	waitUntil(t, 5*time.Second, "preserved B delivery", func() bool { return countPolMsgs() == 2 })
	eng.Wait()
	if n := countPolMsgs(); n != 2 {
		t.Fatalf("message posted to preserved B must be consumed locally: got %d want 2", n)
	}

	// 3. Forced disable policy (DisablePublicRelay with no fallback URL) must still apply and revoke old B.
	writePolicy(plugins.HostRelaySpec{DisablePublicRelay: true})
	pm.Reload()
	if got := displayedURL(); got != "" {
		t.Fatalf("forced disable policy must clear displayed webhook URL, got %q", got)
	}
	if codeB := postStatus(tsB.URL+"/wh/"+sec.RelayToken, "after-disable"); codeB != http.StatusNotFound {
		t.Fatalf("forced disable policy must revoke old B route (404), got %d", codeB)
	}
}
