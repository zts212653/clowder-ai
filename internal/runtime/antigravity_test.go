package runtime

import (
	"context"
	"database/sql"
	"os"
	"path/filepath"
	goruntime "runtime"
	"strings"
	"testing"
	"time"

	_ "modernc.org/sqlite"
)

func encodeProtoVarint(v uint64) []byte {
	var out []byte
	for {
		b := byte(v & 0x7f)
		v >>= 7
		if v != 0 {
			out = append(out, b|0x80)
		} else {
			out = append(out, b)
			break
		}
	}
	return out
}

func encodeProtoBytes(fieldNum uint64, payload []byte) []byte {
	out := encodeProtoVarint((fieldNum << 3) | 2)
	out = append(out, encodeProtoVarint(uint64(len(payload)))...)
	out = append(out, payload...)
	return out
}

func encodeProtoVarintField(fieldNum uint64, v uint64) []byte {
	out := encodeProtoVarint((fieldNum << 3) | 0)
	out = append(out, encodeProtoVarint(v)...)
	return out
}

func buildAntigravityGenMetadataBlob(responseModel, responseModelFull, displayName string) []byte {
	var inner []byte
	inner = append(inner, encodeProtoVarintField(3, 1532)...)
	if responseModel != "" {
		inner = append(inner, encodeProtoBytes(19, []byte(responseModel))...)
	}
	if displayName != "" {
		inner = append(inner, encodeProtoBytes(21, []byte(displayName))...)
	}
	if responseModelFull != "" {
		inner = append(inner, encodeProtoBytes(22, []byte(responseModelFull))...)
	}
	var outer []byte
	outer = append(outer, encodeProtoBytes(4, []byte("req-uuid-1"))...)
	outer = append(outer, encodeProtoBytes(1, inner)...)
	return outer
}

func writeAntigravityTestGenMetaDB(t *testing.T, dbPath string, rows map[int64][]byte) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(dbPath), 0o755); err != nil {
		t.Fatalf("mkdir conversations dir: %v", err)
	}
	db, err := sql.Open("sqlite", dbPath)
	if err != nil {
		t.Fatalf("open test sqlite: %v", err)
	}
	defer db.Close()
	if _, err := db.Exec(`CREATE TABLE IF NOT EXISTS gen_metadata (idx INTEGER PRIMARY KEY, data BLOB, size INTEGER NOT NULL DEFAULT 0)`); err != nil {
		t.Fatalf("create gen_metadata table: %v", err)
	}
	for idx, blob := range rows {
		if _, err := db.Exec(`INSERT OR REPLACE INTO gen_metadata (idx, data, size) VALUES (?, ?, ?)`, idx, blob, len(blob)); err != nil {
			t.Fatalf("insert gen_metadata idx=%d: %v", idx, err)
		}
	}
}

func TestExtractAntigravityResponseModel(t *testing.T) {
	t.Parallel()
	blob := buildAntigravityGenMetadataBlob("gemini-4-neon-r", "models/gemini-4-neon-r-full", "Gemini 4 Neon (XHigh)")
	if got := extractAntigravityResponseModel(blob).ResponseModel; got != "gemini-4-neon-r" {
		t.Fatalf("expected primary response_model gemini-4-neon-r, got %q", got)
	}

	fallbackBlob := buildAntigravityGenMetadataBlob("", "gemini-4-neon-d", "Gemini 4 Neon (Medium)")
	if got := extractAntigravityResponseModel(fallbackBlob).ResponseModel; got != "gemini-4-neon-d" {
		t.Fatalf("expected fallback response_model_full gemini-4-neon-d, got %q", got)
	}

	// Malformed/truncated wire bytes and non-printable payloads must fail closed without panicking.
	for _, bad := range [][]byte{
		nil,
		{},
		{0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff},
		{0x0a, 0x7f, 0x01, 0x02},
		buildAntigravityGenMetadataBlob("\x00\x01bad", "", ""),
	} {
		if got := extractAntigravityResponseModel(bad).ResponseModel; got != "" {
			t.Fatalf("expected empty result for malformed blob %x, got %q", bad, got)
		}
	}
}

func TestAntigravityConversationDBPathAndURI(t *testing.T) {
	t.Parallel()
	home := filepath.Join(t.TempDir(), "isolated-home")
	got, ok := antigravityConversationDBPath(RunRequest{Env: map[string]string{"HOME": home}}, "conv-123")
	want := filepath.Join(home, ".gemini", "antigravity-cli", "conversations", "conv-123.db")
	if !ok || got != want {
		t.Fatalf("HOME path: got (%q, %v), want (%q, true)", got, ok, want)
	}

	geminiDir := filepath.Join(t.TempDir(), "profile", ".gemini")
	gotGemini, ok := antigravityConversationDBPath(RunRequest{Env: map[string]string{
		"HOME":                  home,
		AntigravityGeminiDirEnv: geminiDir,
	}}, "conv-123")
	wantGemini := filepath.Join(geminiDir, "antigravity-cli", "conversations", "conv-123.db")
	if !ok || gotGemini != wantGemini {
		t.Fatalf("AntigravityGeminiDirEnv path: got (%q, %v), want (%q, true)", gotGemini, ok, wantGemini)
	}

	args := buildAntigravityArgs(RunRequest{
		Env:            map[string]string{AntigravityGeminiDirEnv: geminiDir},
		AdditionalDirs: []string{"/tmp/extra"},
	})
	wantArgs := []string{"acp", "--dangerously-skip-permissions", "--gemini-dir", geminiDir, "--app-data-dir", "antigravity-cli", "--add-dir", "/tmp/extra"}
	if strings.Join(args, "\x00") != strings.Join(wantArgs, "\x00") {
		t.Fatalf("buildAntigravityArgs: got %v, want %v", args, wantArgs)
	}

	appDir := filepath.Join(t.TempDir(), "custom-jetski")
	gotApp, ok := antigravityConversationDBPath(RunRequest{Env: map[string]string{
		"HOME":                home,
		"JETSKI_APP_DATA_DIR": appDir,
	}}, "conv-123")
	wantApp := filepath.Join(appDir, "conversations", "conv-123.db")
	if !ok || gotApp != wantApp {
		t.Fatalf("JETSKI_APP_DATA_DIR path: got (%q, %v), want (%q, true)", gotApp, ok, wantApp)
	}

	for _, badSID := range []string{"", " ", "../evil", "a/b", `a\b`, "a:b", "conv.", "bad\x00id"} {
		if p, ok := antigravityConversationDBPath(RunRequest{Env: map[string]string{"HOME": home}}, badSID); ok {
			t.Fatalf("expected invalid sessionID %q to be rejected, got %q", badSID, p)
		}
	}

	winURI := antigravitySQLiteReadOnlyURI(`C:\Users\Alice\App Data\.gemini\antigravity-cli\conversations\s1.db`)
	if !strings.HasPrefix(winURI, "file:///C:/Users/Alice/App%20Data/.gemini/antigravity-cli/conversations/s1.db?mode=ro") {
		t.Fatalf("unexpected Windows SQLite URI: %q", winURI)
	}
}

func TestACPResponseModelMatchesRequested(t *testing.T) {
	t.Parallel()
	cases := []struct {
		req  string
		act  string
		want bool
	}{
		{"gemini-4-neon-high", "gemini-4-neon", true},
		{"gemini-4-neon-xhigh", "gemini-4-neon", true},
		{"gemini-4-neon", "gemini-4-neon", true},
		{"google/gemini-4-neon-high", "gemini-4-neon", true},
		{"claude-opus-5-5-high", "claude-opus-5-5-20260514", true},
		{"gemini-4-neon-xhigh", "gemini-4-neon-r", false},
		{"gemini-4-neon-medium", "gemini-4-neon-d", false},
		{"gemini-4-hydrogen-high", "gemini-4-hydrogen-tiered-high", false},
		{"gemini-4-hydrogen", "gemini-flash-worker-agy", false},
		{"gemini-4-neon-xhigh", "gemini-4-neon-low", false},
		{"gpt-6.3-astra", "gpt-6-luna", false},
	}
	for _, tc := range cases {
		if got := acpResponseModelMatchesRequested(tc.req, tc.act); got != tc.want {
			t.Errorf("acpResponseModelMatchesRequested(%q, %q) = %v, want %v", tc.req, tc.act, got, tc.want)
		}
	}
}

func TestAntigravityRunnerObservesGenMetadataResponseVariants(t *testing.T) {
	t.Parallel()
	if goruntime.GOOS == "windows" {
		t.Skip("requires POSIX sh fake agy binary")
	}

	t.Run("detects canary variant and ignores stale prior-turn rows", func(t *testing.T) {
		fakeHome := t.TempDir()
		binDir := t.TempDir()
		sid := "agy-variant-sess"
		dbPath := filepath.Join(fakeHome, ".gemini", "antigravity-cli", "conversations", sid+".db")

		// Pre-populate a prior turn row (idx=0) so we verify baseline snapshotting skips it.
		writeAntigravityTestGenMetaDB(t, dbPath, map[int64][]byte{
			0: buildAntigravityGenMetadataBlob("gemini-4-neon-stale", "", "Gemini 4 Neon (XHigh)"),
		})

		// Prepare the new turn's row payload in a file that the fake agy script appends during session/prompt.
		nextDBPath := filepath.Join(t.TempDir(), "next.db")
		writeAntigravityTestGenMetaDB(t, nextDBPath, map[int64][]byte{
			0: buildAntigravityGenMetadataBlob("gemini-4-neon-stale", "", "Gemini 4 Neon (XHigh)"),
			1: buildAntigravityGenMetadataBlob("gemini-4-neon-r", "", "Gemini 4 Neon (XHigh)"),
		})

		fakeAgy := filepath.Join(binDir, "agy")
		script := `#!/bin/sh
while IFS= read -r line; do
  id=$(printf '%s\n' "$line" | sed -n 's/.*"id":\([0-9]*\).*/\1/p')
  case "$line" in
    *'"method":"initialize"'*)
      printf '{"jsonrpc":"2.0","id":%s,"result":{"protocolVersion":1,"agentCapabilities":{"loadSession":true}}}\n' "$id"
      ;;
    *'"method":"session/new"'*)
      printf '{"jsonrpc":"2.0","id":%s,"result":{"sessionId":"` + sid + `","configOptions":[{"id":"model","category":"model","currentValue":"gemini-4-neon-xhigh","options":[{"value":"gemini-4-neon-xhigh","name":"Gemini 4 Neon (XHigh)"}]}]}}\n' "$id"
      ;;
    *'"method":"session/prompt"'*)
      cp "` + nextDBPath + `" "` + dbPath + `"
      printf '{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"` + sid + `","update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"Hi"}}}}\n'
      printf '{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"` + sid + `","update":{"sessionUpdate":"usage_update","used":1000,"size":512000,"_meta":{"antigravity":{"turnUsage":{"inputTokens":200,"outputTokens":40}}}}}}\n'
      printf '{"jsonrpc":"2.0","id":%s,"result":{"stopReason":"end_turn"}}\n' "$id"
      ;;
  esac
done
`
		if err := os.WriteFile(fakeAgy, []byte(script), 0o755); err != nil {
			t.Fatalf("write fake agy: %v", err)
		}

		ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()

		runner := &AntigravityRunner{Binary: fakeAgy}
		handle, err := runner.Run(ctx, RunRequest{
			Model:  "gemini-4-neon-xhigh",
			Cwd:    t.TempDir(),
			Prompt: "hello",
			Env:    map[string]string{"HOME": fakeHome},
		})
		if err != nil {
			t.Fatalf("AntigravityRunner.Run failed: %v", err)
		}

		var (
			modelUpdates []Event
			usageModel   string
		)
		for ev := range handle.Events() {
			switch ev.Kind {
			case EventModelUpdate:
				modelUpdates = append(modelUpdates, ev)
			case EventUsage:
				usageModel = ev.Model
			}
		}
		if len(modelUpdates) != 1 {
			t.Fatalf("expected 1 EventModelUpdate, got %d: %+v", len(modelUpdates), modelUpdates)
		}
		if modelUpdates[0].FromModel != "gemini-4-neon-xhigh" || modelUpdates[0].Model != "gemini-4-neon-r" {
			t.Fatalf("unexpected model update: %+v", modelUpdates[0])
		}
		if usageModel != "gemini-4-neon-r" {
			t.Fatalf("expected EventUsage.Model=gemini-4-neon-r, got %q", usageModel)
		}
	})

	t.Run("suppresses spurious update for normal base model and ignores stale resumed turn", func(t *testing.T) {
		fakeHome := t.TempDir()
		binDir := t.TempDir()
		sid := "agy-base-sess"
		dbPath := filepath.Join(fakeHome, ".gemini", "antigravity-cli", "conversations", sid+".db")

		// Pre-existing row from an earlier turn had a canary variant.
		writeAntigravityTestGenMetaDB(t, dbPath, map[int64][]byte{
			0: buildAntigravityGenMetadataBlob("gemini-4-neon-r", "", "Gemini 4 Neon (High)"),
		})
		nextDBPath := filepath.Join(t.TempDir(), "next-base.db")
		writeAntigravityTestGenMetaDB(t, nextDBPath, map[int64][]byte{
			0: buildAntigravityGenMetadataBlob("gemini-4-neon-r", "", "Gemini 4 Neon (High)"),
			1: buildAntigravityGenMetadataBlob("gemini-4-neon", "", "Gemini 4 Neon (High)"),
		})

		fakeAgy := filepath.Join(binDir, "agy")
		script := `#!/bin/sh
while IFS= read -r line; do
  id=$(printf '%s\n' "$line" | sed -n 's/.*"id":\([0-9]*\).*/\1/p')
  case "$line" in
    *'"method":"initialize"'*)
      printf '{"jsonrpc":"2.0","id":%s,"result":{"protocolVersion":1,"agentCapabilities":{"loadSession":true}}}\n' "$id"
      ;;
    *'"method":"session/load"'*)
      printf '{"jsonrpc":"2.0","id":%s,"result":{"sessionId":"` + sid + `","configOptions":[{"id":"model","category":"model","currentValue":"gemini-4-neon-high","options":[{"value":"gemini-4-neon-high","name":"Gemini 4 Neon (High)"}]}]}}\n' "$id"
      ;;
    *'"method":"session/prompt"'*)
      cp "` + nextDBPath + `" "` + dbPath + `"
      printf '{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"` + sid + `","update":{"sessionUpdate":"usage_update","used":1000,"size":512000,"_meta":{"antigravity":{"turnUsage":{"inputTokens":150,"outputTokens":30}}}}}}\n'
      printf '{"jsonrpc":"2.0","id":%s,"result":{"stopReason":"end_turn"}}\n' "$id"
      ;;
  esac
done
`
		if err := os.WriteFile(fakeAgy, []byte(script), 0o755); err != nil {
			t.Fatalf("write fake agy: %v", err)
		}

		ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()

		runner := &AntigravityRunner{Binary: fakeAgy}
		handle, err := runner.Run(ctx, RunRequest{
			SessionID: sid,
			Model:     "gemini-4-neon-high",
			Cwd:       t.TempDir(),
			Prompt:    "follow up",
			Env:       map[string]string{"HOME": fakeHome},
		})
		if err != nil {
			t.Fatalf("AntigravityRunner.Run failed: %v", err)
		}

		var (
			modelUpdates []Event
			usageModel   string
		)
		for ev := range handle.Events() {
			switch ev.Kind {
			case EventModelUpdate:
				modelUpdates = append(modelUpdates, ev)
			case EventUsage:
				usageModel = ev.Model
			}
		}
		if len(modelUpdates) != 0 {
			t.Fatalf("expected no EventModelUpdate for matching base model, got %+v", modelUpdates)
		}
		if usageModel != "gemini-4-neon-high" {
			t.Fatalf("expected EventUsage.Model=gemini-4-neon-high, got %q", usageModel)
		}
	})
}

func TestExtractAntigravityPlannerAcrossWorkerSteps(t *testing.T) {
	t.Parallel()
	const planner = "gemini-pro-orchestrator-neon"
	const worker = "gemini-flash-worker-agy"
	for _, tc := range []struct{ name, requested, plan, display, want string }{
		{"long turn", planner, planner, "Gemini Helium (Orchestrator)", planner},
		{"canary", planner, planner + "-r", "Gemini Helium (Orchestrator)", planner + "-r"},
		{"worker only", planner, "", "", ""},
		{"display only", "", "", "Gemini Helium (Orchestrator)", ""},
		{"rerouted", "gemini-4-neon", "", "Gemini Helium (Orchestrator)", worker},
	} {
		t.Run(tc.name, func(t *testing.T) {
			dbPath := filepath.Join(t.TempDir(), "turn.db")
			rows := map[int64][]byte{0: buildAntigravityGenMetadataBlob(planner, "", "Orchestrator (Neon)")}
			if tc.plan != "" {
				rows[1] = buildAntigravityGenMetadataBlob(tc.plan, "", "Orchestrator (Neon)")
			}
			for i := int64(2); i < 12; i++ {
				rows[i] = buildAntigravityGenMetadataBlob(worker, "", tc.display)
			}
			writeAntigravityTestGenMetaDB(t, dbPath, rows)
			if _, got := readAntigravityLatestResponseModel(dbPath, 0, tc.requested); got != tc.want {
				t.Errorf("got %q want %q", got, tc.want)
			}
		})
	}
}
