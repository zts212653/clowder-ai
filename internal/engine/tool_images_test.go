package engine_test

import (
	"bytes"
	"context"
	"encoding/base64"
	"image"
	"image/color"
	"image/png"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/engine"
	"github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/server"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

func makeTestPNG(t *testing.T, c color.RGBA) []byte {
	t.Helper()
	img := image.NewRGBA(image.Rect(0, 0, 4, 4))
	for y := 0; y < 4; y++ {
		for x := 0; x < 4; x++ {
			img.Set(x, y, c)
		}
	}
	var buf bytes.Buffer
	if err := png.Encode(&buf, img); err != nil {
		t.Fatalf("encode png: %v", err)
	}
	return buf.Bytes()
}

func TestToolImagesEndToEndReadScreenshotOverwriteAndServe(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	tmpDir := t.TempDir()
	dbPath := filepath.Join(tmpDir, "clowder.db")
	st, err := store.Open(dbPath)
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	defer st.Close()

	workDir := filepath.Join(tmpDir, "repo")
	if err := os.MkdirAll(workDir, 0o755); err != nil {
		t.Fatal(err)
	}

	pngRed := makeTestPNG(t, color.RGBA{R: 220, G: 40, B: 40, A: 255})
	pngBlue := makeTestPNG(t, color.RGBA{R: 40, G: 90, B: 230, A: 255})
	pngGreen := makeTestPNG(t, color.RGBA{R: 40, G: 180, B: 90, A: 255})

	localImgPath := filepath.Join(workDir, "shot.png")
	if err := os.WriteFile(localImgPath, pngRed, 0o644); err != nil {
		t.Fatal(err)
	}
	fakeImgPath := filepath.Join(workDir, "fake.png")
	if err := os.WriteFile(fakeImgPath, []byte("plain text pretending to be png"), 0o644); err != nil {
		t.Fatal(err)
	}

	var waitV1 func()
	mock := runtime.NewMockRunner()
	mock.Handler = func(ctx context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
		// 1. Local file read (no inline base64 from CLI, e.g. ACP read_file / view_file)
		emit(runtime.Event{
			Kind:      runtime.EventToolUse,
			ToolUseID: "t-read-v1",
			ToolName:  "read_file",
			ToolInput: `{"Path":"shot.png"}`,
		})
		emit(runtime.Event{
			Kind:       runtime.EventToolResult,
			ToolUseID:  "t-read-v1",
			ToolName:   "read_file",
			ToolOutput: "image loaded",
			ToolStatus: "ok",
		})
		if waitV1 != nil {
			waitV1()
		}

		// 2. Overwrite shot.png on disk and read again -> must snapshot a distinct immutable URL!
		_ = os.WriteFile(localImgPath, pngBlue, 0o644)
		emit(runtime.Event{
			Kind:      runtime.EventToolUse,
			ToolUseID: "t-read-v2",
			ToolName:  "Read",
			ToolInput: `{"file_path":"shot.png"}`,
		})
		emit(runtime.Event{
			Kind:       runtime.EventToolResult,
			ToolUseID:  "t-read-v2",
			ToolName:   "Read",
			ToolStatus: "ok",
			ToolImages: []runtime.ToolImage{{
				MimeType: "image/png",
				Data:     base64.StdEncoding.EncodeToString(pngBlue),
			}},
		})

		// 3. Browser MCP screenshot returning inline base64 only
		emit(runtime.Event{
			Kind:      runtime.EventToolUse,
			ToolUseID: "t-shot",
			ToolName:  "mcp__clowder-browser__browser_screenshot",
			ToolInput: `{"fullPage":false}`,
		})
		emit(runtime.Event{
			Kind:       runtime.EventToolResult,
			ToolUseID:  "t-shot",
			ToolName:   "mcp__clowder-browser__browser_screenshot",
			ToolOutput: "Captured https://example.com",
			ToolStatus: "ok",
			ToolImages: []runtime.ToolImage{{
				MimeType: "image/png",
				Data:     base64.StdEncoding.EncodeToString(pngGreen),
			}},
		})

		// 4. Fake PNG file (plain text) -> must be rejected by magic-byte sniffing
		emit(runtime.Event{
			Kind:      runtime.EventToolUse,
			ToolUseID: "t-fake",
			ToolName:  "Read",
			ToolInput: `{"file_path":"fake.png"}`,
		})
		emit(runtime.Event{
			Kind:       runtime.EventToolResult,
			ToolUseID:  "t-fake",
			ToolName:   "Read",
			ToolStatus: "ok",
		})

		// 5. Errored Read -> must not persist image
		emit(runtime.Event{
			Kind:      runtime.EventToolUse,
			ToolUseID: "t-err",
			ToolName:  "Read",
			ToolInput: `{"file_path":"shot.png"}`,
		})
		emit(runtime.Event{
			Kind:       runtime.EventToolResult,
			ToolUseID:  "t-err",
			ToolName:   "Read",
			ToolOutput: "permission denied",
			ToolStatus: "error",
		})

		// 6. Shell command mentioning shot.png -> must NOT treat as image view
		emit(runtime.Event{
			Kind:      runtime.EventToolUse,
			ToolUseID: "t-bash",
			ToolName:  "Bash",
			ToolInput: `{"command":"ls shot.png"}`,
		})
		emit(runtime.Event{
			Kind:       runtime.EventToolResult,
			ToolUseID:  "t-bash",
			ToolName:   "Bash",
			ToolOutput: "shot.png",
			ToolStatus: "ok",
		})

		emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "已完成检查。"})
	}

	reg := runtime.NewDefaultRegistry()
	reg.Register("mock", mock)

	eng := engine.New(st, reg)
	eng.SetCLIEnv("http://127.0.0.1:0", "/bin/echo", dbPath)

	if _, err := st.CreateAgent(ctx, store.Agent{
		ID:          "mock",
		Name:        "mock",
		DisplayName: "测试猫",
		Adapter:     "mock",
		Available:   true,
	}); err != nil {
		t.Fatal(err)
	}
	proj, err := st.EnsureProject(ctx, "repo", workDir)
	if err != nil {
		t.Fatal(err)
	}
	tp, err := st.CreateTopic(ctx, store.Topic{
		Title:             "tool-images",
		PreferredAgentIDs: []string{"mock"},
	}, []string{proj.ID})
	if err != nil {
		t.Fatal(err)
	}

	subCh, unsub := eng.Broker().Subscribe(tp.ID)
	defer unsub()
	v1Done := make(chan struct{})
	waitV1 = func() {
		select {
		case <-v1Done:
		case <-time.After(3 * time.Second):
		}
	}
	go func() {
		for ev := range subCh {
			if ev.Type != "tool_event" {
				continue
			}
			if m, ok := ev.Data.(map[string]any); ok {
				if te, ok := m["event"].(store.ToolEvent); ok && te.Type == "tool_result" && te.ID == "t-read-v1" {
					close(v1Done)
					return
				}
			}
		}
	}()

	if _, err := eng.PostUserMessage(ctx, engine.PostInput{
		TopicID: tp.ID,
		Content: "@mock 看看图片",
	}); err != nil {
		t.Fatal(err)
	}

	deadline := time.Now().Add(5 * time.Second)
	var agentMsg *store.Message
	for time.Now().Before(deadline) {
		msgs, err := st.ListMessages(ctx, tp.ID, 0)
		if err != nil {
			t.Fatal(err)
		}
		for i := range msgs {
			if msgs[i].SenderType == "agent" && msgs[i].Status == store.StatusComplete {
				agentMsg = &msgs[i]
				break
			}
		}
		if agentMsg != nil {
			break
		}
		time.Sleep(25 * time.Millisecond)
	}
	if agentMsg == nil {
		t.Fatalf("timed out waiting for agent reply")
	}

	byID := map[string]store.ToolEvent{}
	for _, ev := range agentMsg.ToolEvents {
		if ev.Type == "tool_result" {
			byID[ev.ID] = ev
		}
	}

	// Verify 1: read_file v1
	r1 := byID["t-read-v1"]
	if len(r1.Images) != 1 || r1.Images[0].Name != "shot.png" || r1.Images[0].Path != "shot.png" || r1.Images[0].MimeType != "image/png" {
		t.Fatalf("expected 1 image for t-read-v1, got %+v", r1.Images)
	}

	// Verify 2: Read v2 (overwritten file + inline base64 -> 1 image with distinct URL and carried filename)
	r2 := byID["t-read-v2"]
	if len(r2.Images) != 1 || r2.Images[0].Name != "shot.png" || r2.Images[0].Path != "shot.png" {
		t.Fatalf("expected 1 image for t-read-v2, got %+v", r2.Images)
	}
	if r2.Images[0].URL == r1.Images[0].URL {
		t.Fatalf("expected distinct snapshot URLs after image overwrite, both got %q", r1.Images[0].URL)
	}

	// Verify 3: Browser MCP screenshot
	r3 := byID["t-shot"]
	if len(r3.Images) != 1 || r3.Images[0].Name != "screenshot.png" || r3.Images[0].MimeType != "image/png" {
		t.Fatalf("expected screenshot.png for t-shot, got %+v", r3.Images)
	}

	// Verify 4, 5, 6: rejected / errored / shell
	if len(byID["t-fake"].Images) != 0 {
		t.Fatalf("fake png should not produce tool image: %+v", byID["t-fake"].Images)
	}
	if len(byID["t-err"].Images) != 0 {
		t.Fatalf("errored Read should not produce tool image: %+v", byID["t-err"].Images)
	}
	if len(byID["t-bash"].Images) != 0 {
		t.Fatalf("Bash command should not produce tool image: %+v", byID["t-bash"].Images)
	}

	// Verify HTTP serving of both immutable snapshots via existing attachment endpoint
	srv := server.New(st, eng, reg)
	defer srv.Close()
	h := srv.Handler()

	for _, tc := range []struct {
		label string
		url   string
		want  []byte
	}{
		{"v1 red", r1.Images[0].URL, pngRed},
		{"v2 blue", r2.Images[0].URL, pngBlue},
		{"mcp green", r3.Images[0].URL, pngGreen},
	} {
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, tc.url, nil))
		if rec.Code != http.StatusOK {
			t.Fatalf("%s: GET %s returned %d: %s", tc.label, tc.url, rec.Code, rec.Body.String())
		}
		if ct := rec.Header().Get("Content-Type"); !strings.HasPrefix(ct, "image/png") {
			t.Fatalf("%s: unexpected Content-Type %q", tc.label, ct)
		}
		if !bytes.Equal(rec.Body.Bytes(), tc.want) {
			t.Fatalf("%s: served bytes do not match immutable snapshot", tc.label)
		}
	}
}
