package runtime

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"reflect"
	goruntime "runtime"
	"strings"
	"testing"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/procutil"
)

func TestAllBuiltinHarnessesRuntimeParity(t *testing.T) {
	t.Parallel()
	for _, s := range BuiltinSpecs() {
		if s.NewRunner == nil {
			t.Fatal(s.ID)
		}
		t.Run(s.ID, func(t *testing.T) {
			t.Parallel()
			r := s.NewRunner()
			dir := t.TempDir()
			var bin string
			if goruntime.GOOS != "windows" && s.ID != "pi" {
				// Lightweight POSIX argv recorder avoids launching the ~50MB -race test binary 9 times.
				script := "#!/bin/sh\nprintf '%s' \"$0${1:+ $*}\" > \"$PARITY_FILE\"\n"
				bin = filepath.Join(dir, "argv-helper")
				if err := os.WriteFile(bin, []byte(script), 0700); err != nil {
					t.Fatal(err)
				}
			} else {
				var err error
				bin, err = os.Executable()
				if err != nil {
					t.Fatal(err)
				}
			}
			reflect.ValueOf(r).Elem().FieldByName("Binary").SetString(bin)
			path := filepath.Join(dir, "args")
			ctx, cancel := context.WithTimeout(context.Background(), 8*time.Second)
			defer cancel()
			req := RunRequest{Cwd: dir, Prompt: "PRIVATE_TEXT", SystemPrompt: "PRIVATE_SYS", Env: map[string]string{"GO_PARITY_HELPER": "argv", "PARITY_FILE": path}}
			if s.ID == "codearts" {
				req.Env["KERNEL_CONFIG_DIR"] = dir
			}
			if s.ID == "pi" {
				req.SessionID = "resume"
			}
			h, _ := r.Run(ctx, req)
			if h != nil {
				for range h.Events() {
				}
			}
			raw, err := os.ReadFile(path)
			if err != nil || strings.Contains(string(raw), "PRIVATE_") {
				t.Fatalf("argv: %s %v", raw, err)
			}
			if s.ID == "pi" && !strings.Contains(string(raw), "--append-system-prompt") {
				t.Fatal("missing resumed system prompt file")
			}
			if s.ID == "cursor" {
				got := string(raw)
				if !strings.HasSuffix(got, " --trust acp") || strings.Contains(got, "--yolo") || strings.Contains(got, "--force") {
					t.Fatalf("cursor runner args must pass --trust before acp without --yolo/--force, got %q", got)
				}
			}
		})
		mode := SystemPromptUserPrepend
		steer := false
		switch s.NewRunner().(type) {
		case *CodexRunner, *PiRunner:
			mode = SystemPromptNativeMutable
			steer = true
		case *ClaudeRunner, *AntigravityRunner:
			mode = SystemPromptNativeSnapshot
			steer = true
		case *DeepSeekRunner, *DevinRunner, *OpenCodeRunner, *CopilotRunner, *TraeRunner:
			steer = true
		case *GeminiRunner, *KimiRunner, *GrokRunner, *CursorRunner, *QwenRunner, *CodeBuddyRunner, *CodeArtsRunner:
		default:
			t.Fatal(s.ID)
		}
		if s.SystemPromptMode != mode || s.SupportsSteer != steer {
			t.Error(s.ID)
		}
	}
}
func runParityHelper(mode string) {
	if mode == "split-url" {
		url := os.Getenv("TEST_URL")
		cut := strings.LastIndexByte(url, ':') + 2
		fmt.Fprint(os.Stderr, url[:cut])
		time.Sleep(50 * time.Millisecond)
		fmt.Fprintln(os.Stderr, url[cut:])
		time.Sleep(10 * time.Second)
		return
	}
	if mode == "dsh-env" {
		if err := os.WriteFile(os.Getenv("PARITY_FILE"), []byte(os.Getenv("DSH_PERMISSION_MODE")), 0600); err != nil {
			panic(err)
		}
		return
	}
	if mode == "cursor-probe" {
		wd, _ := os.Getwd()
		scan := bufio.NewScanner(os.Stdin)
		for scan.Scan() {
			var q struct {
				ID     int
				Method string
				Params struct {
					Cwd string `json:"cwd"`
				}
			}
			if json.Unmarshal(scan.Bytes(), &q) != nil {
				os.Exit(2)
			}
			reply := func(result string) { fmt.Printf(`{"jsonrpc":"2.0","id":%d,"result":%s}`+"\n", q.ID, result) }
			switch q.Method {
			case "initialize":
				reply(`{"protocolVersion":1}`)
			case "session/new":
				if p := os.Getenv("PARITY_FILE"); p != "" {
					_ = os.WriteFile(p, []byte(strings.Join(os.Args[1:], " ")+"\n"+wd+"\n"+q.Params.Cwd), 0o600)
				}
				reply(`{"sessionId":"cur-1","configOptions":[{"id":"model","category":"model","currentValue":"auto","options":[{"value":"auto","name":"Auto"},{"value":"claude-4.5-sonnet","name":"Claude 4.5 Sonnet"}]}]}`)
			}
		}
		return
	}
	if version, ok := strings.CutPrefix(mode, "opencode-probe-"); ok {
		trace, err := os.OpenFile(os.Getenv("PARITY_FILE"), os.O_APPEND|os.O_CREATE|os.O_WRONLY, 0o600)
		if err != nil {
			panic(err)
		}
		defer trace.Close()
		caps := `{"list":{}}`
		if version == "2.7.0" {
			caps = `{"delete":{}}`
		}
		scan := bufio.NewScanner(os.Stdin)
		for scan.Scan() {
			var q struct {
				ID     int
				Method string
				Params struct{ SessionID string }
			}
			if json.Unmarshal(scan.Bytes(), &q) != nil {
				os.Exit(2)
			}
			fmt.Fprintf(trace, "%s%s db=%s\n", q.Method, q.Params.SessionID, os.Getenv("OPENCODE_DB"))
			result := `{}`
			switch q.Method {
			case "initialize":
				result = `{"protocolVersion":1,"agentInfo":{"name":"OpenCode","version":"` + version + `"},"agentCapabilities":{"sessionCapabilities":` + caps + `}}`
			case "session/new":
				effCur := "low"
				if version == "2.7.0" {
					effCur = "default"
				}
				result = `{"sessionId":"-s1","configOptions":[{"id":"model","category":"model","currentValue":"go/luna","options":[{"value":"go/luna","name":"OpenCode Go/Luna"},{"value":"zen/pickle","name":"OpenCode / Big Pickle"}]},{"id":"effort","category":"thought_level","currentValue":"` + effCur + `","options":[{"value":"low","name":"Low"},{"value":"default","name":"Default"}]}]}`
			}
			fmt.Printf(`{"jsonrpc":"2.0","id":%d,"result":%s}`+"\n", q.ID, result)
		}
		return
	}
	if mode == "gemini-acp" {
		if p := os.Getenv("PARITY_FILE"); p != "" {
			_ = os.WriteFile(p, []byte(strings.Join(os.Args[1:], " ")), 0o600)
		}
		scan := bufio.NewScanner(os.Stdin)
		for scan.Scan() {
			var q struct {
				ID     int
				Method string
			}
			if json.Unmarshal(scan.Bytes(), &q) != nil {
				os.Exit(2)
			}
			reply := func(result string) { fmt.Printf(`{"jsonrpc":"2.0","id":%d,"result":%s}`+"\n", q.ID, result) }
			switch q.Method {
			case "initialize":
				reply(`{"protocolVersion":1,"authMethods":[{"id":"oauth-personal","name":"Log in with Google"}],"agentCapabilities":{"loadSession":true,"promptCapabilities":{"image":true}}}`)
			case "session/new":
				reply(`{"sessionId":"gem-sess-1","models":{"currentModelId":"auto","availableModels":[{"modelId":"auto","name":"Auto"},{"modelId":"gemini-3.1-pro-preview","name":"gemini-3.1-pro-preview"}]}}`)
			case "session/load":
				fmt.Println(`{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"gem-sess-1","update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"REPLAY_DROPPED"}}}}`)
				reply(`{"models":{"currentModelId":"auto","availableModels":[{"modelId":"auto","name":"Auto"}]}}`)
			case "session/prompt":
				fmt.Println(`{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"gem-sess-1","update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"hello acp"}}}}`)
				reply(`{"stopReason":"end_turn","usage":{"inputTokens":50,"outputTokens":10},"_meta":{"quota":{"model_usage":[{"model":"gemini-3.8-flash"}]}}}`)
				return
			}
		}
		return
	}
	if strings.HasPrefix(mode, "pi-recovery-") {
		runPiRecoveryHelper(strings.TrimPrefix(mode, "pi-recovery-"))
		return
	}
	if strings.HasPrefix(mode, "resume-matrix:") {
		runResumeMatrixHelper(strings.TrimPrefix(mode, "resume-matrix:"))
		return
	}
	if mode == "agy-env" {
		f, err := os.OpenFile(os.Getenv("PARITY_FILE"), os.O_APPEND|os.O_CREATE|os.O_WRONLY, 0600)
		if err != nil {
			panic(err)
		}
		defer f.Close()
		if browser, ok := os.LookupEnv("BROWSER"); ok && browser == "" && os.Getenv("CI") == "1" && os.Getenv("NO_BROWSER") == "1" {
			fmt.Fprint(f, "silent ")
		}
		suffix := ""
		if os.Getenv("PARITY_GODEBUG") == "1" {
			suffix = " GODEBUG=" + os.Getenv("GODEBUG")
		}
		fmt.Fprintln(f, os.Getenv("AGY_CLI_DISABLE_AUTO_UPDATE"), strings.Join(os.Args[1:], " ")+os.Getenv(AntigravityGeminiDirEnv)+suffix)
		return
	}
	if mode == "argv" {
		os.WriteFile(os.Getenv("PARITY_FILE"), []byte(strings.Join(os.Args, " ")), 0600)
		if strings.Contains(strings.Join(os.Args, " "), "--session-id resume") {
			scan := bufio.NewScanner(os.Stdin)
			for scan.Scan() {
				var q struct{ ID, Type string }
				json.Unmarshal(scan.Bytes(), &q)
				fmt.Printf(`{"id":%q,"type":"response","command":%q,"success":true,"data":{"sessionId":"resume"}}`+"\n", q.ID, q.Type)
				if q.Type == "prompt" {
					fmt.Println(`{"type":"agent_end"}`)
					break
				}
			}
		}
		return
	}
	if strings.Contains(strings.Join(os.Args, " "), "PRIVATE_") {
		os.Exit(8)
	}
	if mode == "old" {
		fmt.Fprintln(os.Stderr, "unknown command acp")
		os.Exit(1)
	}
	scan := bufio.NewScanner(os.Stdin)
	var first int
	for scan.Scan() {
		var q struct {
			ID     int
			Method string
			Params json.RawMessage
		}
		if json.Unmarshal(scan.Bytes(), &q) != nil {
			os.Exit(2)
		}
		reply := func(id int, result string) { fmt.Printf(`{"jsonrpc":"2.0","id":%d,"result":%s}`+"\n", id, result) }
		switch q.Method {
		case "initialize":
			meta := ""
			if mode == "legacy" {
				meta = `,"agentInfo":{"name":"Antigravity ACP Server","version":"1.4.0"}`
			}
			if mode == "opencode" {
				meta = `,"_meta":{"steering":{"supported":true}}`
			}
			reply(q.ID, `{"protocolVersion":1,"agentCapabilities":{"loadSession":true,"promptCapabilities":{"image":true},"session_capabilities":{"resume":{},"additionalDirectories":{}},"_meta":{"antigravity":{"systemPrompt":{"append":true}}}}`+meta+"}")
		case "session/resume", "session/load", "session/new":
			var p struct{ AdditionalDirectories []string }
			json.Unmarshal(q.Params, &p)
			if mode == "load" && q.Method != "session/load" {
				os.Exit(5)
			}
			if mode == "legacy" && (q.Method != "session/new" || !strings.Contains(string(q.Params), `"systemPrompt":{"append":"PRIVATE_SYS"}`)) {
				os.Exit(6)
			}
			if len(p.AdditionalDirectories) != 1 || mode != "legacy" && strings.Contains(string(q.Params), "PRIVATE_SYS") {
				os.Exit(3)
			}
			if q.Method == "session/resume" && mode == "agy" {
				fmt.Printf(`{"jsonrpc":"2.0","id":%d,"error":{"code":-32002,"message":"Failed to read session; load it with session/load"}}`+"\n", q.ID)
				continue
			}
			if mode == "agy" {
				reply(q.ID, `{"sessionId":"test","models":{"currentModelId":"gemini-helium","availableModels":[{"modelId":"gemini-helium","name":"Gemini Helium"}]}}`)
				continue
			}
			if mode == "agy-empty" {
				fmt.Fprintln(os.Stderr, "loadCodeAssist: EOF")
			}
			reply(q.ID, `{"sessionId":"test"}`)
		case "session/set_model":
			fmt.Printf(`{"jsonrpc":"2.0","id":%d,"error":{"code":-32602,"message":"Unknown model ID"}}`+"\n", q.ID)
		case "session/prompt":
			if mode == "agy-empty" {
				os.Exit(7)
			}
			if mode == "legacy" || mode == "load" || mode == "kimi" {
				reply(q.ID, `{"stopReason":"end_turn"}`)
				continue
			}
			if first == 0 {
				first = q.ID
				continue
			}
			reply(first, `{"stopReason":"cancelled","usage":{"inputTokens":19926,"outputTokens":140}}`)
			reply(q.ID, `{"stopReason":"end_turn","usage":{"inputTokens":2470,"outputTokens":41,"cachedReadTokens":17709}}`)
		case "_session/steering":
			if strings.Contains(string(q.Params), "disconnect") {
				return
			}
			if !strings.Contains(string(q.Params), "idleBehavior") {
				os.Exit(4)
			}

			if strings.Contains(string(q.Params), "idle-test") {
				reply(q.ID, `{"outcome":"promptRequired","reason":"noRunningTurn"}`)
				continue
			}

			reply(q.ID, `{"outcome":"injected"}`)
			reply(first, `{"stopReason":"end_turn"}`)
		}
	}
}
func TestACPParity(t *testing.T) {
	t.Parallel()
	bin, _ := os.Executable()
	for mode, r := range map[string]Runner{"agy": &AntigravityRunner{Binary: bin}, "agy-empty": &AntigravityRunner{Binary: bin}, "opencode": &OpenCodeRunner{Binary: bin}, "kimi": &KimiRunner{Binary: bin}, "old": &KimiRunner{Binary: bin}} {
		t.Run(mode, func(t *testing.T) {
			t.Parallel()
			ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
			defer cancel()
			dir := t.TempDir()
			req := RunRequest{Cwd: dir, AdditionalDirs: []string{dir, dir}, Env: map[string]string{"GO_PARITY_HELPER": mode}, SessionID: "test", Prompt: "PRIVATE_TEXT", SystemPrompt: "PRIVATE_SYS"}
			if mode == "agy" {
				req.Model = "gemini-4-preview"
			}
			h, err := r.Run(ctx, req)
			if mode == "agy-empty" {
				if err == nil || errors.Is(err, ErrSessionExpired) || !strings.Contains(err.Error(), "FetchAvailableModels failed") || !strings.Contains(err.Error(), "loadCodeAssist: EOF") {
					t.Fatal(err)
				}
				return
			}
			if mode == "old" {
				if err == nil || strings.Contains(err.Error(), ErrSteerClosed.Error()) || !strings.Contains(err.Error(), "unknown command acp") {
					t.Fatal(err)
				}
				return
			}
			if err != nil {
				t.Fatal(err)
			}
			if mode == "opencode" {
				if err = h.Steer(ctx, "idle-test"); !errors.Is(err, ErrSteerClosed) {
					t.Fatal(err)
				}
			}
			if mode == "opencode" {
				select {
				case <-h.(*acpRunHandle).allDone:
					t.Fatal("idle steering ended prompt")
				default:
				}
			}
			if mode != "kimi" {
				if err = h.Steer(ctx, "next"); err != nil {
					t.Fatal(err)
				}
			}
			var last Event
			for e := range h.Events() {
				if e.Kind == EventUsage {
					last = e
				}
				if e.Kind == EventError {
					t.Fatalf("%+v", e)
				}
			}
			if ctx.Err() != nil {
				t.Fatal(ctx.Err())
			}
			if mode == "agy" && (last.InputTokens != 22396 || last.OutputTokens != 181 || last.CacheReadTokens != 17709) {
				t.Fatalf("%+v", last)
			}
		})
	}
}
func TestACPBlocks(t *testing.T) {
	t.Parallel()
	dir := t.TempDir()
	var atts []Attachment
	for i, n := range []int{3 << 20, 3 << 20, 1, 3<<20 + 1} {
		path := filepath.Join(dir, fmt.Sprint(i))
		if err := os.WriteFile(path, make([]byte, n), 0600); err != nil {
			t.Fatal(err)
		}
		atts = append(atts, Attachment{Path: path, MimeType: " IMAGE/PNG ", IsImage: true})
	}
	b := acpBlocks("hello", "", false, atts, true)
	if len(b) != 3 || b[1]["mimeType"] != "image/png" || !strings.Contains(b[0]["text"].(string), atts[2].Path) || !strings.Contains(b[0]["text"].(string), atts[3].Path) {
		t.Fatal("mixed fallback")
	}
	if len(acpBlocks("hello", "", false, atts, false)) != 1 {
		t.Fatal("text bridge")
	}
}

func TestACPUsageAndExecutorError(t *testing.T) {
	t.Parallel()
	var frames []Event
	h := acpRunHandle{ctx: context.Background(), segmented: true, parser: &acpEventParser{}, emit: func(e Event) { frames = append(frames, e) }}
	h.parser.appendAssistantText("agent executor error: upstream failed")
	first := rpcResponse{Result: json.RawMessage(`{"stopReason":"end_turn"}`)}
	h.observeResult(&first)
	if first.Err == "" {
		t.Fatal("lost first segment error")
	}
	for _, v := range []int{8755, 11490, 13913} {
		h.parser.HandleUpdate(json.RawMessage(fmt.Sprintf(`{"sessionId":"s","update":{"sessionUpdate":"usage_update","_meta":{"antigravity":{"turnUsage":{"inputTokens":%d}}}}}`, v)), "s", h.update)
	}
	h.observeResult(&rpcResponse{Result: json.RawMessage(`{"stopReason":"end_turn","usage":{"inputTokens":13913,"outputTokens":437}}`)})
	if len(frames) != 4 || frames[3].InputTokens != 13913 || frames[3].OutputTokens != 437 {
		t.Fatal(frames)
	}
}

func TestACPUpdateOnlySegment(t *testing.T) {
	t.Parallel()
	var last Event
	h := acpRunHandle{segmented: true, emit: func(e Event) { last = e }}
	h.update(Event{Kind: EventUsage, InputTokens: 19926, OutputTokens: 140})
	h.observeResult(&rpcResponse{Result: json.RawMessage(`{"stopReason":"end_turn"}`)})
	h.update(Event{Kind: EventUsage, InputTokens: 2470, OutputTokens: 41})
	if last.InputTokens != 22396 || last.OutputTokens != 181 {
		t.Fatal(last)
	}
}

func TestACPFinalCancellation(t *testing.T) {
	t.Parallel()
	for _, order := range [][]uint64{{1, 2}, {2, 1}} {
		h := acpRunHandle{ctx: context.Background(), lastPrompt: 2, inFlight: 2, allDone: make(chan struct{})}
		for _, seq := range order {
			ch := make(chan rpcResponse, 1)
			ch <- rpcResponse{Result: json.RawMessage(`{"stopReason":"cancelled"}`)}
			h.awaitPrompt(ch, func() {}, seq)
		}
		if h.firstErr == nil {
			t.Fatal("lost final cancellation")
		}
	}
}

func TestACPSessionAndSteerBoundaries(t *testing.T) {
	t.Parallel()
	bin, _ := os.Executable()
	for _, mode := range []string{"legacy", "load", "cancel", "opencode"} {
		t.Run(mode, func(t *testing.T) {
			t.Parallel()
			ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
			defer cancel()
			dir := t.TempDir()
			r := ACPRunner{Binary: bin, Args: []string{"acp"}, AllowConcurrentPromptSteer: true, PreferSessionLoad: mode == "load"}
			sid := "test"
			if mode == "legacy" {
				sid = ""
			}
			h, err := r.Run(ctx, RunRequest{Cwd: dir, SessionID: sid, Env: map[string]string{"GO_PARITY_HELPER": mode}, AdditionalDirs: []string{dir}, SystemPrompt: "PRIVATE_SYS", Prompt: "hello"})
			if err != nil {
				t.Fatal(err)
			}
			switch mode {
			case "legacy":
				if err := h.Steer(ctx, "next"); !errors.Is(err, ErrSteerUnsupported) {
					t.Fatal(err)
				}
			case "cancel":
				caller, stop := context.WithCancel(ctx)
				stop()
				if err := h.Steer(caller, "caller"); !errors.Is(err, context.Canceled) {
					t.Fatal(err)
				}
				cancel()
				if err := h.Steer(context.Background(), "after"); !errors.Is(err, ErrSteerClosed) {
					t.Fatal(err)
				}
			case "opencode":
				if err := h.Steer(ctx, "disconnect"); !errors.Is(err, ErrSteerClosed) {
					t.Fatal(err)
				}
			}
			for e := range h.Events() {
				if (mode == "legacy" || mode == "load") && e.Kind == EventError {
					t.Fatal(e.Err)
				}
			}
		})
	}
}

// The probe must leave no session behind: 2.x deletes it from the real database (where logins live),
// 1.x cannot delete, so it only creates one in an in-memory database, or none where that is unsupported.
func TestProbeOpenCodeModelsLeavesNoSession(t *testing.T) {
	t.Parallel()
	exe, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	for version, want := range map[string]string{
		"1.3.2": "initialize db=user.db\n",
		"1.3.3": "initialize db=user.db\ninitialize db=:memory:\nsession/new db=:memory:\n",
		"2.7.0": "initialize db=user.db\nsession/new db=user.db\nsession/delete-s1 db=user.db\n",
	} {
		t.Run(version, func(t *testing.T) {
			t.Parallel()
			out, cfg := filepath.Join(t.TempDir(), "trace.txt"), filepath.Join(t.TempDir(), "opencode.json")
			if err := os.WriteFile(cfg, []byte(`{"model":"from/config"}`), 0o600); err != nil {
				t.Fatal(err)
			}
			ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
			defer cancel()
			res, ok := probeOpenCodeModels(withProbeEnv(ctx, ProbeEnvOverrides{ExtraEnv: map[string]string{
				"GO_PARITY_HELPER": "opencode-probe-" + version, "PARITY_FILE": out, "OPENCODE_DB": "user.db", "OPENCODE_CONFIG": cfg,
			}}), exe)
			if raw, _ := os.ReadFile(out); string(raw) != want {
				t.Fatalf("trace = %q, want %q", raw, want)
			}
			if version == "1.3.2" {
				if !ok || res.DefaultModel != "from/config" {
					t.Fatalf("expected config fallback, got ok=%v %+v", ok, res)
				}
				return
			}
			if !ok || res.DefaultModel != "go/luna" || res.DefaultModelLabel != "Luna" || len(res.Options) != 2 || len(res.DefaultEffortLevels) != 0 || res.DefaultEffort != "" {
				t.Fatalf("unexpected probe result: ok=%v %+v", ok, res)
			}
			luna, pickle := res.Options[0], res.Options[1]
			wantDefaultEff := "low"
			if version == "2.7.0" {
				wantDefaultEff = ""
			}
			if luna.Group != "OpenCode Go" || len(luna.EffortLevels) != 1 || luna.DefaultEffort != wantDefaultEff || pickle.Group != "OpenCode" || pickle.Label != "Big Pickle" || len(pickle.EffortLevels) != 0 {
				t.Fatalf("unexpected options: %+v", res.Options)
			}
		})
	}
}

func TestProbeCursorModelsArgsAndIsolatedWorkDir(t *testing.T) {
	t.Parallel()
	exe, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	outPath := filepath.Join(t.TempDir(), "probe.txt")
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	ctx = withProbeEnv(ctx, ProbeEnvOverrides{ExtraEnv: map[string]string{
		"GO_PARITY_HELPER": "cursor-probe",
		"PARITY_FILE":      outPath,
	}})

	probed, ok := probeCursorModels(ctx, exe)
	if !ok || probed.DefaultModel != "auto" || len(probed.Options) != 2 {
		t.Fatalf("probeCursorModels = (ok=%v, %+v), want 2 options with default auto", ok, probed)
	}
	raw, err := os.ReadFile(outPath)
	if err != nil {
		t.Fatalf("read probe trace: %v", err)
	}
	lines := strings.Split(strings.TrimSpace(string(raw)), "\n")
	if len(lines) != 3 {
		t.Fatalf("unexpected probe trace: %q", string(raw))
	}
	gotArgs, gotProcWD, gotParamCwd := lines[0], lines[1], lines[2]
	if gotArgs != "--trust acp" {
		t.Fatalf("cursor probe args = %q, want %q", gotArgs, "--trust acp")
	}
	if !procutil.SamePath(gotProcWD, gotParamCwd) {
		t.Fatalf("probe process cwd %q != session/new cwd %q", gotProcWD, gotParamCwd)
	}
	if !strings.HasPrefix(filepath.Base(gotParamCwd), "clowder-probe-") {
		t.Fatalf("probe cwd %q is not an isolated clowder-probe-* dir", gotParamCwd)
	}
	if hostWD, err := os.Getwd(); err == nil && procutil.SamePath(gotParamCwd, hostWD) {
		t.Fatalf("probe cwd %q inherited server process cwd %q", gotParamCwd, hostWD)
	}
	if home, err := os.UserHomeDir(); err == nil && procutil.SamePath(gotParamCwd, home) {
		t.Fatalf("probe cwd %q must not be user home dir", gotParamCwd)
	}
	if _, err := os.Stat(gotParamCwd); !os.IsNotExist(err) {
		t.Fatalf("probe workdir %q was not cleaned up: err=%v", gotParamCwd, err)
	}
}

func runResumeMatrixHelper(scenario string) {
	scan := bufio.NewScanner(os.Stdin)
	reply := func(id int, result string) { fmt.Printf(`{"jsonrpc":"2.0","id":%d,"result":%s}`+"\n", id, result) }
	fail := func(id, code int, msg string) {
		fmt.Printf(`{"jsonrpc":"2.0","id":%d,"error":{"code":%d,"message":%q}}`+"\n", id, code, msg)
	}
	for scan.Scan() {
		var q struct {
			ID     int
			Method string
		}
		if json.Unmarshal(scan.Bytes(), &q) != nil {
			continue
		}
		switch q.Method {
		case "initialize":
			reply(q.ID, `{"protocolVersion":1,"userAgent":"fake","agentCapabilities":{"loadSession":true,"session_capabilities":{"resume":{}}}}`)
		case "thread/resume", "session/resume", "session/load":
			if q.Method == "session/resume" && scenario == "acp-fallback-slow" {
				fail(q.ID, -32601, "method not found")
				continue
			}
			switch scenario {
			case "slow-ok", "acp-fallback-slow":
				time.Sleep(700 * time.Millisecond)
				if q.Method == "thread/resume" {
					reply(q.ID, `{"thread":{"id":"sess-1"}}`)
				} else {
					reply(q.ID, `{"sessionId":"sess-1"}`)
				}
			case "timeout":
				time.Sleep(2 * time.Second)
			case "crash":
				os.Exit(2)
			case "mismatch":
				if q.Method == "thread/resume" {
					reply(q.ID, `{"thread":{"id":"different-id"}}`)
				} else {
					reply(q.ID, `{"sessionId":"different-id"}`)
				}
			case "no-rollout":
				fail(q.ID, -32600, "no rollout found for thread id sess-1")
			case "resource-not-found":
				fail(q.ID, -32002, "Resource not found")
			case "config-err":
				fail(q.ID, -32000, "failed to load session: failed to load configuration: missing mcp")
			case "http-503":
				fail(q.ID, -32000, "failed to read session: HTTP 503 Service Unavailable")
			case "fetch-failed":
				fail(q.ID, -32000, "failed to resume: fetch failed")
			case "invalid-key":
				fail(q.ID, -32000, "failed to load session: invalid api key")
			case "db-locked":
				fail(q.ID, -32000, "failed to load session: database is locked")
			case "rate-limit":
				fail(q.ID, -32000, "HTTP 429 Too Many Requests: rate limit exceeded")
			case "auth":
				fail(q.ID, -32000, "Authentication required")
			case "google-404":
				fail(q.ID, -32002, "NOT_FOUND (code 404): Requested entity was not found.")
			}
		case "turn/start":
			reply(q.ID, `{"turn":{"id":"turn-1"}}`)
			fmt.Println(`{"jsonrpc":"2.0","method":"turn/completed","params":{"threadId":"sess-1","turn":{"id":"turn-1","status":"completed"}}}`)
			return
		case "session/prompt":
			reply(q.ID, `{"stopReason":"end_turn"}`)
			return
		}
	}
}

func TestCodexAndACPResumeSemanticsAndTimeouts(t *testing.T) {
	t.Parallel()
	bin, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	cases := []struct {
		name          string
		acp           bool
		scenario      string
		wantOK        bool
		wantExpired   bool
		wantSentinel  error
		initTimeout   time.Duration
		resumeTimeout time.Duration
	}{
		// Split timeouts: slow resume (> initTimeout, < resumeTimeout) succeeds for both Codex and ACP (+ fallback).
		{name: "codex slow resume exceeds initTimeout but succeeds within resumeTimeout", scenario: "slow-ok", wantOK: true, initTimeout: 500 * time.Millisecond, resumeTimeout: 3 * time.Second},
		{name: "acp slow resume exceeds initTimeout but succeeds within resumeTimeout", acp: true, scenario: "slow-ok", wantOK: true, initTimeout: 500 * time.Millisecond, resumeTimeout: 3 * time.Second},
		{name: "acp resume->load fallback gets fresh resumeTimeout", acp: true, scenario: "acp-fallback-slow", wantOK: true, initTimeout: 500 * time.Millisecond, resumeTimeout: 3 * time.Second},
		// Non-expired errors MUST NOT wrap ErrSessionExpired.
		{name: "codex resume timeout preserves session", scenario: "timeout", wantSentinel: context.DeadlineExceeded, initTimeout: 2 * time.Second, resumeTimeout: 250 * time.Millisecond},
		{name: "acp resume timeout preserves session", acp: true, scenario: "timeout", wantSentinel: context.DeadlineExceeded, initTimeout: 2 * time.Second, resumeTimeout: 250 * time.Millisecond},
		{name: "codex resume crash preserves session", scenario: "crash", wantSentinel: ErrSteerClosed},
		{name: "acp resume crash preserves session", acp: true, scenario: "crash", wantSentinel: ErrSteerClosed},
		{name: "codex config error preserves session", scenario: "config-err"},
		{name: "codex 503 error preserves session", scenario: "http-503"},
		{name: "codex fetch failed preserves session", scenario: "fetch-failed"},
		{name: "codex invalid api key preserves session", scenario: "invalid-key"},
		{name: "codex db locked preserves session", scenario: "db-locked"},
		{name: "codex 429 error preserves session", scenario: "rate-limit"},
		{name: "codex auth error preserves session", scenario: "auth"},
		{name: "acp config error preserves session", acp: true, scenario: "config-err"},
		{name: "acp 503 error preserves session", acp: true, scenario: "http-503"},
		{name: "acp fetch failed preserves session", acp: true, scenario: "fetch-failed"},
		{name: "acp invalid api key preserves session", acp: true, scenario: "invalid-key"},
		{name: "acp db locked preserves session", acp: true, scenario: "db-locked"},
		{name: "acp 429 error preserves session", acp: true, scenario: "rate-limit"},
		{name: "acp auth error preserves session", acp: true, scenario: "auth"},
		{name: "acp google transient 404 with -32002 preserves session", acp: true, scenario: "google-404"},
		// True missing / mismatched sessions MUST return ErrSessionExpired.
		{name: "codex no rollout found returns ErrSessionExpired", scenario: "no-rollout", wantExpired: true},
		{name: "codex mismatched thread id returns ErrSessionExpired", scenario: "mismatch", wantExpired: true},
		{name: "acp -32002 resource not found returns ErrSessionExpired", acp: true, scenario: "resource-not-found", wantExpired: true},
		{name: "acp mismatched session id returns ErrSessionExpired", acp: true, scenario: "mismatch", wantExpired: true},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
			defer cancel()
			req := RunRequest{
				Cwd:              t.TempDir(),
				SessionID:        "sess-1",
				CodexServiceTier: "default",
				Prompt:           "hi",
				Env:              map[string]string{"GO_PARITY_HELPER": "resume-matrix:" + tc.scenario},
			}
			var h RunHandle
			var runErr error
			if tc.acp {
				h, runErr = (&ACPRunner{Binary: bin, InitTimeout: tc.initTimeout, ResumeTimeout: tc.resumeTimeout}).Run(ctx, req)
			} else {
				h, runErr = (&CodexRunner{Binary: bin, InitTimeout: tc.initTimeout, ResumeTimeout: tc.resumeTimeout}).Run(ctx, req)
			}
			if tc.wantOK {
				if runErr != nil {
					t.Fatalf("expected resume success, got %v", runErr)
				}
				for range h.Events() {
				}
				return
			}
			if runErr == nil {
				t.Fatalf("expected resume error, got nil")
			}
			if errors.Is(runErr, ErrSessionExpired) != tc.wantExpired {
				t.Fatalf("errors.Is(ErrSessionExpired) = %v, want %v (err=%v)", errors.Is(runErr, ErrSessionExpired), tc.wantExpired, runErr)
			}
			if tc.wantSentinel != nil && !errors.Is(runErr, tc.wantSentinel) {
				t.Fatalf("expected wrapped sentinel %v, got %v", tc.wantSentinel, runErr)
			}
		})
	}
}
