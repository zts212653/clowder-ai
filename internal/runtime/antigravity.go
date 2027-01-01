package runtime

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	"github.com/meow-club/clowder-ai-air/internal/procutil"
	"github.com/meow-club/clowder-ai-air/internal/sqliteutil"
)

// Note: SQLite reads below rely on the "sqlite" database/sql driver registered
// by the host binary (cmd/clowder via internal/store) so lightweight packages
// importing internal/runtime (such as the thin desktop shell via plugins/storage)
// do not link modernc.org/sqlite (~7 MB).

// AntigravityGeminiDirEnv carries an isolated `.gemini` directory path from
// accounts.PrepareRuntime into AntigravityRunner so `agy acp` receives
// `--gemini-dir <dir> --app-data-dir antigravity-cli` without overriding HOME.
const AntigravityGeminiDirEnv = "CLOWDER_AGY_GEMINI_DIR"

const (
	AgyDisableAutoUpdateEnv   = "AGY_CLI_DISABLE_AUTO_UPDATE"
	AgyDisableAutoUpdateValue = "true" // agy ignores "1" and still starts --bg-updater.
)

func mergeAgyGoDebug(existing string) string {
	parts := make([]string, 0, 2)
	hasTLSMLKEM := false
	for _, raw := range strings.Split(existing, ",") {
		part := strings.TrimSpace(raw)
		if part == "" {
			continue
		}
		parts = append(parts, part)
		key, _, _ := strings.Cut(part, "=")
		if strings.TrimSpace(key) == "tlsmlkem" {
			hasTLSMLKEM = true
		}
	}
	if !hasTLSMLKEM {
		parts = append(parts, "tlsmlkem=0")
	}
	return strings.Join(parts, ",")
}

// WithAgyAutoUpdateDisabled prevents agy's detached updater from opening a terminal.
func WithAgyAutoUpdateDisabled(env []string) []string {
	if env == nil {
		env = os.Environ()
	}
	out := ApplyExtraEnv(env, map[string]string{AgyDisableAutoUpdateEnv: AgyDisableAutoUpdateValue})
	for _, kv := range out {
		key, value, ok := strings.Cut(kv, "=")
		if ok && strings.EqualFold(key, "GODEBUG") {
			return ApplyExtraEnv(out, map[string]string{"GODEBUG": mergeAgyGoDebug(value)})
		}
	}
	return ApplyExtraEnv(out, map[string]string{"GODEBUG": mergeAgyGoDebug("")})
}

func WithAgyAutoUpdateDisabledIfAgy(binary string, env []string) []string {
	switch strings.ToLower(filepath.Base(strings.ReplaceAll(binary, "\\", "/"))) {
	case "agy", "agy.exe", "agy.cmd", "agy.bat":
		return WithAgyAutoUpdateDisabled(env)
	}
	return env
}

var antigravityParentEnvStrip = procutil.AntigravityParentEnvVars()

// AntigravityRunner invokes `agy acp` over JSON-RPC stdio via ACPRunner,
// passing system instructions via `_meta.antigravity.systemPrompt.append`,
// resuming sessions via `session/load`, and cancelling cleanly via `session/cancel`.
type AntigravityRunner struct {
	Binary string // defaults to "agy"
}

func buildAntigravityArgs(req RunRequest) []string {
	args := []string{
		"acp",
		"--dangerously-skip-permissions",
	}
	if gdir := strings.TrimSpace(req.Env[AntigravityGeminiDirEnv]); gdir != "" {
		args = append(args, "--gemini-dir", gdir, "--app-data-dir", "antigravity-cli")
	}
	for _, dir := range req.AdditionalDirs {
		if d := strings.TrimSpace(dir); d != "" {
			args = append(args, "--add-dir", d)
		}
	}
	return args
}

func (r *AntigravityRunner) Run(ctx context.Context, req RunRequest) (RunHandle, error) {
	bin := strings.TrimSpace(r.Binary)
	if bin == "" {
		bin = "agy"
	}
	origReq := req
	cleanEnv := make(map[string]string, len(req.Env)+1)
	goDebug := ""
	goDebugSet := false
	for k, v := range req.Env {
		if strings.EqualFold(k, "GODEBUG") {
			goDebug, goDebugSet = v, true
			continue
		}
		if k != AntigravityGeminiDirEnv && !strings.EqualFold(k, AgyDisableAutoUpdateEnv) {
			cleanEnv[k] = v
		}
	}
	if !goDebugSet {
		goDebug = os.Getenv("GODEBUG")
	}
	cleanEnv["GODEBUG"] = mergeAgyGoDebug(goDebug)
	cleanEnv[AgyDisableAutoUpdateEnv] = AgyDisableAutoUpdateValue
	req.Env = cleanEnv
	acp := &ACPRunner{
		AllowConcurrentPromptSteer: true,
		RequireModelCatalog:        true,
		Binary:                     bin,
		BuildArgs:                  func(_ RunRequest) []string { return buildAntigravityArgs(origReq) },
		EnvStrip:                   antigravityParentEnvStrip,
		ObserveTurnModel:           newAntigravityTurnModelObserver(origReq),
		NewToolObserver:            newAntigravitySubagentObserver(origReq),
	}
	return acp.Run(ctx, req)
}

// newAntigravityTurnModelObserver reads the actual backend-returned model string
// (`ChatModelMetadata.response_model`, protobuf field 1.19) from Antigravity's
// local per-conversation SQLite store (`conversations/<sessionId>.db` -> `gen_metadata`).
// Antigravity's ACP protocol does not currently expose backend canary/variant names
// (e.g. `gemini-4-neon-r`, `gemini-4-neon-d`), while `gen_metadata` records them live
// after every generation step.
func newAntigravityTurnModelObserver(req RunRequest) func(sessionID string, init bool) string {
	var (
		mu          sync.Mutex
		baselineIdx int64 = -1
		inited      bool
	)
	return func(sessionID string, init bool) string {
		dbPath, ok := antigravityConversationDBPath(req, sessionID)
		if !ok {
			return ""
		}
		mu.Lock()
		defer mu.Unlock()
		if init {
			baselineIdx = readAntigravityGenMetaMaxIdx(dbPath)
			inited = true
			return ""
		}
		if !inited {
			baselineIdx = -1
			inited = true
		}
		_, model := readAntigravityLatestResponseModel(dbPath, baselineIdx, req.Model)
		return model
	}
}

func isSafeAntigravitySessionID(sessionID string) bool {
	if sessionID == "" || sessionID != strings.TrimSpace(sessionID) ||
		sessionID == "." || strings.Contains(sessionID, "..") ||
		strings.HasSuffix(sessionID, ".") || strings.ContainsAny(sessionID, `/\:*?"<>|`) {
		return false
	}
	for _, r := range sessionID {
		if r < 0x20 || r == 0x7f {
			return false
		}
	}
	return true
}

func antigravityAppDataDir(req RunRequest) (string, bool) {
	if appDir := strings.TrimSpace(req.Env["JETSKI_APP_DATA_DIR"]); appDir != "" {
		return appDir, true
	}
	if gdir := strings.TrimSpace(req.Env[AntigravityGeminiDirEnv]); gdir != "" {
		return filepath.Join(gdir, "antigravity-cli"), true
	}
	home := strings.TrimSpace(req.Env["HOME"])
	if home == "" {
		home = strings.TrimSpace(req.Env["USERPROFILE"])
	}
	if home == "" {
		if h, err := os.UserHomeDir(); err == nil {
			home = strings.TrimSpace(h)
		}
	}
	if home == "" {
		return "", false
	}
	return filepath.Join(home, ".gemini", "antigravity-cli"), true
}

func antigravityConversationDBPath(req RunRequest, sessionID string) (string, bool) {
	if !isSafeAntigravitySessionID(sessionID) {
		return "", false
	}
	appDir, ok := antigravityAppDataDir(req)
	if !ok {
		return "", false
	}
	return filepath.Join(appDir, "conversations", sessionID+".db"), true
}

func antigravityTranscriptPath(appDir, sessionID string) (string, bool) {
	if strings.TrimSpace(appDir) == "" || !isSafeAntigravitySessionID(sessionID) {
		return "", false
	}
	return filepath.Join(appDir, "brain", sessionID, ".system_generated", "logs", "transcript.jsonl"), true
}

func readAntigravityGenMetaMaxIdx(dbPath string) int64 {
	info, err := os.Stat(dbPath)
	if err != nil || info.IsDir() || info.Size() == 0 {
		return -1
	}
	db, err := sqliteutil.OpenReadOnly(sqliteutil.FileURI(dbPath), 200)
	if err != nil {
		return -1
	}
	defer db.Close()

	ctx, cancel := context.WithTimeout(context.Background(), 500*time.Millisecond)
	defer cancel()

	var maxIdx int64 = -1
	if err := db.QueryRowContext(ctx, `SELECT COALESCE(MAX(idx), -1) FROM gen_metadata`).Scan(&maxIdx); err != nil {
		return -1
	}
	return maxIdx
}

func readAntigravityLatestResponseModel(dbPath string, afterIdx int64, requestedModel string) (int64, string) {
	info, err := os.Stat(dbPath)
	if err != nil || info.IsDir() || info.Size() == 0 {
		return -1, ""
	}
	db, err := sqliteutil.OpenReadOnly(sqliteutil.FileURI(dbPath), 200)
	if err != nil {
		return -1, ""
	}
	defer db.Close()

	ctx, cancel := context.WithTimeout(context.Background(), 500*time.Millisecond)
	defer cancel()

	rows, err := db.QueryContext(ctx, `SELECT idx, data FROM gen_metadata WHERE idx > ? ORDER BY idx DESC`, afterIdx)
	if err != nil {
		return -1, ""
	}
	defer rows.Close()

	for rows.Next() {
		var (
			idx  int64
			blob []byte
		)
		if err := rows.Scan(&idx, &blob); err != nil || len(blob) == 0 {
			continue
		}
		meta := extractAntigravityResponseModel(blob)
		if meta.ResponseModel != "" && !isAntigravityOrchestratorWorker(meta, requestedModel) {
			return idx, meta.ResponseModel
		}
	}
	return -1, ""
}

type antigravityGenMetaModel struct {
	ResponseModel string
	DisplayName   string
}

func isAntigravityOrchestratorModel(model string) bool {
	return strings.Contains(strings.ToLower(model), "orchestrator")
}

// Execution steps belong to the planner. Keep scanning for its actual variant.
func isAntigravityOrchestratorWorker(meta antigravityGenMetaModel, requestedModel string) bool {
	// The worker's display name is static, even for a rerouted standalone request.
	requestedModel = strings.TrimSpace(requestedModel)
	if requestedModel != "" && !isAntigravityOrchestratorModel(requestedModel) {
		return false
	}
	return strings.Contains(strings.ToLower(meta.DisplayName), "(orchestrator)") ||
		(requestedModel != "" && strings.EqualFold(meta.ResponseModel, "gemini-flash-worker-agy"))
}

// extractAntigravityResponseModel parses the protobuf wire format of an Antigravity
// `gen_metadata.data` blob and extracts `ChatModelMetadata.response_model` (field 1 -> 19),
// falling back to `response_model_full` (field 1 -> 22) when field 19 is absent.
func extractAntigravityResponseModel(blob []byte) antigravityGenMetaModel {
	var meta antigravityGenMetaModel
	var full string
	walkProtoFields(blob, func(fieldNum uint64, wireType uint8, payload []byte) bool {
		if fieldNum != 1 || wireType != 2 {
			return true
		}
		walkProtoFields(payload, func(subField uint64, subWire uint8, subPayload []byte) bool {
			if subWire != 2 {
				return true
			}
			switch subField {
			case 19:
				if s := sanitizeAntigravityModelString(subPayload); s != "" {
					meta.ResponseModel = s
				}
			case 21:
				meta.DisplayName = strings.TrimSpace(string(subPayload))
			case 22:
				if s := sanitizeAntigravityModelString(subPayload); s != "" {
					full = s
				}
			}
			return true
		})
		return meta.ResponseModel == ""
	})
	if meta.ResponseModel == "" {
		meta.ResponseModel = full
	}
	return meta
}

func sanitizeAntigravityModelString(b []byte) string {
	if len(b) == 0 || len(b) > 256 || !utf8.Valid(b) {
		return ""
	}
	s := strings.TrimSpace(string(b))
	if s == "" {
		return ""
	}
	for _, r := range s {
		if r < 0x21 || r > 0x7e {
			return ""
		}
	}
	return s
}

func walkProtoFields(buf []byte, fn func(fieldNum uint64, wireType uint8, payload []byte) bool) {
	i := 0
	n := len(buf)
	for i < n {
		tag, consumed := readProtoVarint(buf[i:])
		if consumed == 0 {
			return
		}
		i += consumed
		fieldNum := tag >> 3
		wireType := uint8(tag & 0x7)
		if fieldNum == 0 {
			return
		}
		switch wireType {
		case 0: // varint
			_, c := readProtoVarint(buf[i:])
			if c == 0 {
				return
			}
			i += c
			if !fn(fieldNum, wireType, nil) {
				return
			}
		case 1: // 64-bit fixed
			if i+8 > n {
				return
			}
			payload := buf[i : i+8]
			i += 8
			if !fn(fieldNum, wireType, payload) {
				return
			}
		case 2: // length-delimited
			ln, c := readProtoVarint(buf[i:])
			if c == 0 || ln > uint64(n-i-c) {
				return
			}
			i += c
			end := i + int(ln)
			payload := buf[i:end]
			i = end
			if !fn(fieldNum, wireType, payload) {
				return
			}
		case 5: // 32-bit fixed
			if i+4 > n {
				return
			}
			payload := buf[i : i+4]
			i += 4
			if !fn(fieldNum, wireType, payload) {
				return
			}
		default:
			return
		}
	}
}

func readProtoVarint(buf []byte) (uint64, int) {
	var val uint64
	for i := 0; i < len(buf) && i < 10; i++ {
		b := buf[i]
		if i == 9 && b > 1 {
			return 0, 0
		}
		val |= uint64(b&0x7f) << (7 * i)
		if b&0x80 == 0 {
			return val, i + 1
		}
	}
	return 0, 0
}
