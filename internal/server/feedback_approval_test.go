package server

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"

	"github.com/meow-club/clowder-ai-air/internal/store"
)

func TestFeedbackDraftApprovalRedactionAndGuards(t *testing.T) {
	t.Parallel()
	srv, st, _, _ := newTestServer(t, store.Agent{
		ID: "mock-cat", Name: "mock-cat", DisplayName: "斑斑", Adapter: "mock", Model: "mock-v1", Available: true,
	})
	tp, err := st.CreateTopic(context.Background(), store.Topic{Title: "反馈测试话题"}, nil)
	if err != nil {
		t.Fatal(err)
	}

	rawBody := map[string]any{
		"topicId":     tp.ID,
		"fromAgentId": "mock-cat",
		"actionType":  store.ActionFeedbackDraft,
		"title":       "伪造外层标题",
		"summary":     "伪造外层摘要",
		"payload": map[string]any{
			"type":        "bug",
			"title":       `导出失败 C:\Users\alice\secret.txt`,
			"description": "Windows C:\\Users\\alice\\app.db UNC \\\\server\\share\\x.log Mac /Users/alice/app Linux /home/bob/.env Home ~/.ssh/id_rsa key=sk-ant-1234567890123456 tok=ghp_12345678901234567890 Authorization: Bearer abcdef123456",
			"url":         "https://evil.example/submit",
			"command":     "rm -rf /",
			"token":       "should-be-dropped",
		},
	}
	b, _ := json.Marshal(rawBody)
	req := httptest.NewRequest(http.MethodPost, "/api/v1/approvals", bytes.NewReader(b))
	req.Host = "127.0.0.1:8080"
	req.RemoteAddr = "127.0.0.1:12345"
	rec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, req)
	if rec.Code != http.StatusCreated {
		t.Fatalf("create feedback.draft expected 201, got %d: %s", rec.Code, rec.Body.String())
	}

	var created store.Approval
	if err := json.Unmarshal(rec.Body.Bytes(), &created); err != nil {
		t.Fatal(err)
	}
	if created.WakePolicy != store.ApprovalWakeNever {
		t.Fatalf("expected wakePolicy=never, got %s", created.WakePolicy)
	}
	if created.ActionLabel != "问题反馈" {
		t.Fatalf("expected server actionLabel=问题反馈, got %q", created.ActionLabel)
	}
	if strings.Contains(created.Title, "伪造") || strings.Contains(created.Title, `C:\Users\alice`) {
		t.Fatalf("expected server-overridden redacted title, got %q", created.Title)
	}
	for _, secret := range []string{
		`C:\Users\alice\app.db`,
		`\\server\share\x.log`,
		`/Users/alice/app`,
		`/home/bob/.env`,
		`~/.ssh/id_rsa`,
		`sk-ant-1234567890123456`,
		`ghp_12345678901234567890`,
		`abcdef123456`,
		`evil.example`,
		`should-be-dropped`,
		`rm -rf`,
	} {
		if strings.Contains(created.PayloadJSON, secret) {
			t.Fatalf("payload leaked %q: %s", secret, created.PayloadJSON)
		}
	}

	// Public list and inbox MUST strip description from payloadJson.
	for _, path := range []string{"/api/v1/approvals?topicId=" + tp.ID, "/api/v1/inbox"} {
		listReq := httptest.NewRequest(http.MethodGet, path, nil)
		listReq.Host = "127.0.0.1:8080"
		listReq.RemoteAddr = "127.0.0.1:12345"
		listRec := httptest.NewRecorder()
		srv.Handler().ServeHTTP(listRec, listReq)
		if listRec.Code != http.StatusOK {
			t.Fatalf("GET %s expected 200, got %d: %s", path, listRec.Code, listRec.Body.String())
		}
		if strings.Contains(listRec.Body.String(), "description") {
			t.Fatalf("GET %s leaked full feedback description in public response: %s", path, listRec.Body.String())
		}
	}

	// On-demand feedback-draft endpoint returns full redacted draft for local human only.
	draftCLIReq := httptest.NewRequest(http.MethodGet, "/api/v1/approvals/"+created.ID+"/feedback-draft", nil)
	draftCLIReq.Host = "127.0.0.1:8080"
	draftCLIReq.RemoteAddr = "127.0.0.1:12345"
	draftCLIReq.Header.Set("X-Clowder-CLI", "1")
	draftCLIRec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(draftCLIRec, draftCLIReq)
	if draftCLIRec.Code != http.StatusForbidden {
		t.Fatalf("expected CLI feedback-draft 403, got %d", draftCLIRec.Code)
	}

	draftRemoteReq := httptest.NewRequest(http.MethodGet, "/api/v1/approvals/"+created.ID+"/feedback-draft", nil)
	draftRemoteReq.Host = "127.0.0.1:8080"
	draftRemoteReq.RemoteAddr = "203.0.113.10:12345"
	draftRemoteRec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(draftRemoteRec, draftRemoteReq)
	if draftRemoteRec.Code != http.StatusForbidden {
		t.Fatalf("expected remote feedback-draft 403, got %d", draftRemoteRec.Code)
	}

	draftReq := httptest.NewRequest(http.MethodGet, "/api/v1/approvals/"+created.ID+"/feedback-draft", nil)
	draftReq.Host = "127.0.0.1:8080"
	draftReq.RemoteAddr = "127.0.0.1:12345"
	draftRec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(draftRec, draftReq)
	if draftRec.Code != http.StatusOK {
		t.Fatalf("expected human feedback-draft 200, got %d: %s", draftRec.Code, draftRec.Body.String())
	}
	var fullDraft feedbackDraftPayload
	if err := json.Unmarshal(draftRec.Body.Bytes(), &fullDraft); err != nil {
		t.Fatal(err)
	}
	if fullDraft.Type != "bug" || fullDraft.Description == "" || strings.Contains(fullDraft.Description, `C:\Users\alice\app.db`) {
		t.Fatalf("unexpected full draft payload: %+v", fullDraft)
	}

	// Unknown ID in resolve guard must return 404 (not fall through).
	missReq := httptest.NewRequest(http.MethodPost, "/api/v1/approvals/apr_nonexistent/resolve", bytes.NewReader([]byte(`{"decision":"approve"}`)))
	missReq.Host = "127.0.0.1:8080"
	missReq.RemoteAddr = "127.0.0.1:12345"
	missRec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(missRec, missReq)
	if missRec.Code != http.StatusNotFound {
		t.Fatalf("expected unknown approval resolve 404, got %d: %s", missRec.Code, missRec.Body.String())
	}

	// Non-human resolve must be rejected.
	cliReq := httptest.NewRequest(http.MethodPost, "/api/v1/approvals/"+created.ID+"/resolve", bytes.NewReader([]byte(`{"decision":"approve"}`)))
	cliReq.Host = "127.0.0.1:8080"
	cliReq.RemoteAddr = "127.0.0.1:12345"
	cliReq.Header.Set("X-Clowder-CLI", "1")
	cliRec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(cliRec, cliReq)
	if cliRec.Code != http.StatusForbidden {
		t.Fatalf("expected CLI resolve 403, got %d: %s", cliRec.Code, cliRec.Body.String())
	}

	// Non-loopback resolve must be rejected.
	remoteReq := httptest.NewRequest(http.MethodPost, "/api/v1/approvals/"+created.ID+"/resolve", bytes.NewReader([]byte(`{"decision":"approve"}`)))
	remoteReq.Host = "127.0.0.1:8080"
	remoteReq.RemoteAddr = "203.0.113.10:12345"
	remoteRec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(remoteRec, remoteReq)
	if remoteRec.Code != http.StatusForbidden {
		t.Fatalf("expected remote resolve 403, got %d: %s", remoteRec.Code, remoteRec.Body.String())
	}

	// Human loopback resolve succeeds with zero external side effects.
	okReq := httptest.NewRequest(http.MethodPost, "/api/v1/approvals/"+created.ID+"/resolve", bytes.NewReader([]byte(`{"decision":"approve"}`)))
	okReq.Host = "127.0.0.1:8080"
	okReq.RemoteAddr = "127.0.0.1:12345"
	okRec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(okRec, okReq)
	if okRec.Code != http.StatusOK {
		t.Fatalf("expected human resolve 200, got %d: %s", okRec.Code, okRec.Body.String())
	}
	var settled store.Approval
	if err := json.Unmarshal(okRec.Body.Bytes(), &settled); err != nil {
		t.Fatal(err)
	}
	if settled.ExecStatus != store.ApprovalExecSucceeded {
		t.Fatalf("expected execStatus=succeeded, got %s", settled.ExecStatus)
	}
	if !strings.Contains(settled.ExecSummary, "审阅后提交") {
		t.Fatalf("unexpected execSummary: %q", settled.ExecSummary)
	}
	if len(srv.loadFeedbackRecords()) != 0 {
		t.Fatalf("expected zero feedback records written by feedback.draft")
	}

	// Direct submit endpoint must reject Agent/CLI requests.
	subReq := httptest.NewRequest(http.MethodPost, "/api/v1/feedback/submit", bytes.NewReader([]byte(`{"type":"bug","title":"x","description":"y"}`)))
	subReq.Host = "127.0.0.1:8080"
	subReq.RemoteAddr = "127.0.0.1:12345"
	subReq.Header.Set("X-Clowder-CLI", "1")
	subRec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(subRec, subReq)
	if subRec.Code != http.StatusForbidden {
		t.Fatalf("expected CLI feedback submit 403, got %d: %s", subRec.Code, subRec.Body.String())
	}
}

func TestFeedbackDraftSinglePendingRejectedAndCanceled(t *testing.T) {
	t.Parallel()
	srv, st, _, _ := newTestServer(t, store.Agent{
		ID: "mock-cat", Name: "mock-cat", DisplayName: "斑斑", Adapter: "mock", Model: "mock-v1", Available: true,
	})
	tp, err := st.CreateTopic(context.Background(), store.Topic{Title: "并发反馈测试"}, nil)
	if err != nil {
		t.Fatal(err)
	}

	createOne := func() (int, string, store.Approval) {
		body, _ := json.Marshal(map[string]any{
			"topicId":     tp.ID,
			"fromAgentId": "mock-cat",
			"actionType":  store.ActionFeedbackDraft,
			"payload": map[string]any{
				"type":        "feature",
				"title":       "建议标题",
				"description": "建议内容",
			},
		})
		req := httptest.NewRequest(http.MethodPost, "/api/v1/approvals", bytes.NewReader(body))
		req.Host = "127.0.0.1:8080"
		req.RemoteAddr = "127.0.0.1:12345"
		rec := httptest.NewRecorder()
		srv.Handler().ServeHTTP(rec, req)
		var apr store.Approval
		_ = json.Unmarshal(rec.Body.Bytes(), &apr)
		return rec.Code, rec.Body.String(), apr
	}

	// Concurrent create: exactly 1 succeeds, others return 409.
	const n = 5
	codes := make([]int, n)
	var firstID string
	var mu sync.Mutex
	var wg sync.WaitGroup
	wg.Add(n)
	for i := 0; i < n; i++ {
		go func(idx int) {
			defer wg.Done()
			code, _, apr := createOne()
			codes[idx] = code
			if code == http.StatusCreated {
				mu.Lock()
				firstID = apr.ID
				mu.Unlock()
			}
		}(i)
	}
	wg.Wait()

	createdCount, conflictCount := 0, 0
	for _, c := range codes {
		switch c {
		case http.StatusCreated:
			createdCount++
		case http.StatusConflict:
			conflictCount++
		default:
			t.Fatalf("unexpected status code in concurrent create: %d", c)
		}
	}
	if createdCount != 1 || conflictCount != n-1 {
		t.Fatalf("expected 1 created and %d conflict, got %d / %d", n-1, createdCount, conflictCount)
	}

	// Cancel does NOT block re-proposal.
	cancelReq := httptest.NewRequest(http.MethodPost, "/api/v1/approvals/"+firstID+"/cancel", bytes.NewReader([]byte(`{}`)))
	cancelReq.Host = "127.0.0.1:8080"
	cancelReq.RemoteAddr = "127.0.0.1:12345"
	cancelRec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(cancelRec, cancelReq)
	if cancelRec.Code != http.StatusOK {
		t.Fatalf("cancel expected 200, got %d: %s", cancelRec.Code, cancelRec.Body.String())
	}

	code2, body2, second := createOne()
	if code2 != http.StatusCreated {
		t.Fatalf("re-propose after cancel expected 201, got %d: %s", code2, body2)
	}

	// Reject DOES block re-proposal.
	rejReq := httptest.NewRequest(http.MethodPost, "/api/v1/approvals/"+second.ID+"/resolve", bytes.NewReader([]byte(`{"decision":"reject","reason":""}`)))
	rejReq.Host = "127.0.0.1:8080"
	rejReq.RemoteAddr = "127.0.0.1:12345"
	rejRec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(rejRec, rejReq)
	if rejRec.Code != http.StatusOK {
		t.Fatalf("reject expected 200, got %d: %s", rejRec.Code, rejRec.Body.String())
	}

	code3, body3, _ := createOne()
	if code3 != http.StatusConflict {
		t.Fatalf("re-propose after reject expected 409, got %d: %s", code3, body3)
	}
}
