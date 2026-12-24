package server

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/engine"
	"github.com/meow-club/clowder-ai-air/internal/relay"
	"github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

func TestTopicFilePreviewResolvesBareFilenameFromTopicContext(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	tmp := t.TempDir()
	dbPath := filepath.Join(tmp, "clowder.db")
	st, err := store.Open(dbPath)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = st.Close() })

	repoDir := filepath.Join(tmp, "repo")
	outsideDir := filepath.Join(tmp, "external dir")
	outsideOlderDir := filepath.Join(tmp, "external-old")
	cwdDir := filepath.Join(tmp, "external-cwd")
	deepDupDir := filepath.Join(repoDir, "services", "v2")
	shallowDupDir := filepath.Join(repoDir, "a")
	for _, d := range []string{repoDir, outsideDir, outsideOlderDir, cwdDir, deepDupDir, shallowDupDir} {
		if err := os.MkdirAll(d, 0o755); err != nil {
			t.Fatal(err)
		}
	}

	outsideRuntimeOld := filepath.Join(outsideOlderDir, "runtime.py")
	outsideRuntimeNew := filepath.Join(outsideDir, "runtime.py")
	outsideProseFile := filepath.Join(outsideDir, "notes_spec.md")
	cwdScript := filepath.Join(cwdDir, "runner.py")
	shallowDup := filepath.Join(shallowDupDir, "dup.ts")
	deepDup := filepath.Join(deepDupDir, "dup.ts")
	dmSecret := filepath.Join(outsideDir, "dm_only.py")

	for path, body := range map[string]string{
		outsideRuntimeOld: "old runtime\n",
		outsideRuntimeNew: "line1\ndef build_group():\n    return 'fresh-outside'\n",
		outsideProseFile:  "# external prose spec\n",
		cwdScript:         "print('from-cwd')\n",
		shallowDup:        "export const from = 'shallow';\n",
		deepDup:           "export const from = 'deep-read';\n",
		dmSecret:          "secret_dm = True\n",
	} {
		if err := os.WriteFile(path, []byte(body), 0o644); err != nil {
			t.Fatal(err)
		}
	}

	proj, err := st.EnsureProject(ctx, "repo", repoDir)
	if err != nil {
		t.Fatal(err)
	}
	tp, err := st.CreateTopic(ctx, store.Topic{Title: "Bare Filename Context Test"}, []string{proj.ID})
	if err != nil {
		t.Fatal(err)
	}

	// Older message read outsideRuntimeOld, newer message read outsideRuntimeNew and deepDup.
	oldInput, _ := json.Marshal(map[string]any{"file_path": outsideRuntimeOld})
	if _, err := st.CreateMessage(ctx, store.Message{
		TopicID:    tp.ID,
		SenderType: store.SenderAgent,
		AgentID:    "codex",
		SenderName: "Codex",
		Content:    "checked earlier `runtime.py`",
		ToolEvents: []store.ToolEvent{{
			ID:        "te-old",
			Type:      "tool_use",
			ToolName:  "Read",
			Input:     string(oldInput),
			Status:    "ok",
			Timestamp: time.Now().UTC(),
		}},
		Status: store.StatusComplete,
	}); err != nil {
		t.Fatal(err)
	}

	newInput, _ := json.Marshal(map[string]any{"Path": outsideRuntimeNew})
	deepInput, _ := json.Marshal(map[string]any{"file_path": deepDup})
	cwdInput, _ := json.Marshal(map[string]any{"cwd": cwdDir, "command": "python runner.py"})
	if _, err := st.CreateMessage(ctx, store.Message{
		TopicID:    tp.ID,
		SenderType: store.SenderAgent,
		AgentID:    "codex",
		SenderName: "Codex",
		Content:    "1) `runtime.py` · group 构造\n参考 `" + outsideProseFile + "`",
		ToolEvents: []store.ToolEvent{
			{
				ID:        "te-cwd",
				Type:      "tool_use",
				ToolName:  "run_command",
				Input:     string(cwdInput),
				Status:    "ok",
				Timestamp: time.Now().UTC(),
			},
			{
				ID:        "te-deep",
				Type:      "tool_use",
				ToolName:  "Read",
				Input:     string(deepInput),
				Status:    "ok",
				Timestamp: time.Now().UTC(),
			},
			{
				ID:        "te-new",
				Type:      "tool_use",
				ToolName:  "read_file",
				Input:     string(newInput),
				Status:    "ok",
				Timestamp: time.Now().UTC(),
			},
		},
		Status: store.StatusComplete,
	}); err != nil {
		t.Fatal(err)
	}

	// DM message references dmSecret; public file lookup MUST NOT leak paths from DM history.
	dmInput, _ := json.Marshal(map[string]any{"file_path": dmSecret})
	if _, err := st.CreateMessage(ctx, store.Message{
		TopicID:          tp.ID,
		Channel:          store.ChannelDM,
		RecipientAgentID: "claude",
		SenderType:       store.SenderAgent,
		AgentID:          "codex",
		SenderName:       "Codex",
		Content:          "private check",
		ToolEvents: []store.ToolEvent{{
			ID:        "te-dm",
			Type:      "tool_use",
			ToolName:  "Read",
			Input:     string(dmInput),
			Status:    "ok",
			Timestamp: time.Now().UTC(),
		}},
		Status: store.StatusComplete,
	}); err != nil {
		t.Fatal(err)
	}

	reg := runtime.NewDefaultRegistry()
	eng := engine.New(st, reg)
	eng.SetCLIEnv("http://127.0.0.1:3030", "/usr/local/bin/clowder", dbPath)
	srv := New(st, eng, reg)
	t.Cleanup(func() { srv.Close() })
	ts := httptest.NewServer(srv.Handler())
	t.Cleanup(ts.Close)

	type previewResp struct {
		Path       string `json:"path"`
		RelPath    string `json:"relPath"`
		Content    string `json:"content"`
		FocusStart int    `json:"focusStart"`
		Code       string `json:"code"`
		Error      string `json:"error"`
	}
	fetchPreview := func(ref string) (int, previewResp) {
		t.Helper()
		resp, err := http.Get(ts.URL + "/api/v1/topics/" + tp.ID + "/file?path=" + url.QueryEscape(ref))
		if err != nil {
			t.Fatal(err)
		}
		defer resp.Body.Close()
		var out previewResp
		_ = json.NewDecoder(resp.Body).Decode(&out)
		return resp.StatusCode, out
	}

	// 1. Bare filename resolves to the most recently read external file (including with spaces and :line).
	status, pr := fetchPreview("runtime.py:2")
	if status != http.StatusOK || !strings.Contains(pr.Content, "fresh-outside") || pr.FocusStart != 2 {
		t.Fatalf("expected newest external runtime.py:2, got status=%d resp=%+v", status, pr)
	}

	// 2. Bare filename resolves via working directory (`cwd`) captured from tool call.
	status, pr = fetchPreview("runner.py")
	if status != http.StatusOK || !strings.Contains(pr.Content, "from-cwd") {
		t.Fatalf("expected runner.py resolved via tool cwd, got status=%d resp=%+v", status, pr)
	}

	// 3. Bare filename resolves from explicit absolute path in message prose.
	status, pr = fetchPreview("notes_spec.md")
	if status != http.StatusOK || !strings.Contains(pr.Content, "external prose spec") {
		t.Fatalf("expected notes_spec.md resolved from message prose, got status=%d resp=%+v", status, pr)
	}

	// 4. Duplicate filename prefers the file actually inspected in this topic over a shallower workspace copy.
	status, pr = fetchPreview("dup.ts")
	if status != http.StatusOK || !strings.Contains(pr.Content, "deep-read") || pr.RelPath != "services/v2/dup.ts" {
		t.Fatalf("expected topic-read services/v2/dup.ts, got status=%d resp=%+v", status, pr)
	}

	// 5. DM-only file path must NOT leak into public resolution and must return unresolved_path.
	status, pr = fetchPreview("dm_only.py")
	if status != http.StatusNotFound || pr.Code != "unresolved_path" {
		t.Fatalf("expected 404 unresolved_path for dm-only bare filename, got status=%d resp=%+v", status, pr)
	}

	// 6. Unknown bare filename returns unresolved_path while missing absolute path returns not_found.
	status, pr = fetchPreview("never_seen.py")
	if status != http.StatusNotFound || pr.Code != "unresolved_path" {
		t.Fatalf("expected 404 unresolved_path for unknown bare filename, got status=%d resp=%+v", status, pr)
	}
	missingAbs := filepath.Join(outsideDir, "definitely_deleted.py")
	status, pr = fetchPreview(missingAbs)
	if status != http.StatusNotFound || pr.Code != "not_found" {
		t.Fatalf("expected 404 not_found for missing explicit absolute path, got status=%d resp=%+v", status, pr)
	}

	// 7. File action endpoints (reveal) also distinguish unresolved_path vs not_found.
	postReveal := func(p string) (int, previewResp) {
		t.Helper()
		payload, _ := json.Marshal(map[string]string{"path": p})
		resp, err := http.Post(ts.URL+"/api/v1/topics/"+tp.ID+"/file/reveal", "application/json", bytes.NewReader(payload))
		if err != nil {
			t.Fatal(err)
		}
		defer resp.Body.Close()
		var out previewResp
		_ = json.NewDecoder(resp.Body).Decode(&out)
		return resp.StatusCode, out
	}
	status, pr = postReveal("never_seen.py")
	if status != http.StatusNotFound || pr.Code != "unresolved_path" {
		t.Fatalf("reveal unknown bare filename: expected 404 unresolved_path, got status=%d resp=%+v", status, pr)
	}
	status, pr = postReveal(missingAbs)
	if status != http.StatusNotFound || pr.Code != "not_found" {
		t.Fatalf("reveal missing absolute path: expected 404 not_found, got status=%d resp=%+v", status, pr)
	}

	// 8. Remote tunnel requests MUST remain strictly sandboxed and never resolve outside files from topic context.
	remoteReq := httptest.NewRequest(http.MethodGet, "/api/v1/topics/"+tp.ID+"/file?path="+url.QueryEscape("runtime.py"), nil)
	remoteReq = remoteReq.WithContext(relay.WithRemoteTunnel(remoteReq.Context()))
	remoteRec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(remoteRec, remoteReq)
	if remoteRec.Code != http.StatusNotFound {
		t.Fatalf("remote tunnel must not resolve outside file from topic context, got status=%d body=%s", remoteRec.Code, remoteRec.Body.String())
	}
}
