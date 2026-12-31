package applog

import (
	"bytes"
	"fmt"
	"io"
	"log"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/procutil"
)

// Level controls log verbosity. Default is LevelInfo.
type Level int32

const (
	LevelDebug Level = iota
	LevelInfo
	LevelWarn
	LevelError
)

func (l Level) Tag() string {
	switch l {
	case LevelDebug:
		return "DBG"
	case LevelInfo:
		return "INF"
	case LevelWarn:
		return "WRN"
	case LevelError:
		return "ERR"
	default:
		return "INF"
	}
}

// ParseLevel parses CLOWDER_LOG_LEVEL values (debug, info, warn, error).
func ParseLevel(raw string) Level {
	switch strings.ToLower(strings.TrimSpace(raw)) {
	case "debug", "dbg":
		return LevelDebug
	case "warn", "warning", "wrn":
		return LevelWarn
	case "error", "err":
		return LevelError
	default:
		return LevelInfo
	}
}

// Options configures rotating file logging.
type Options struct {
	Path       string
	MaxBytes   int64
	MaxBackups int
	Level      *Level
}

type writerBox struct {
	w io.Writer
}

type logTap struct {
	fn func(line string)
}

var (
	minLevel atomic.Int32

	// outWriter is read lock-free on the hot logging paths (emit and stdLogBridge.Write)
	// so stdLogBridge.Write—which runs while Go's std log mutex is held—never acquires
	// any applog lock. Lock order is strictly: cfgMu -> std log mutex -> RotatingWriter.mu.
	outWriter atomic.Pointer[writerBox]
	testTaps  atomic.Pointer[[]*logTap]

	cfgMu      sync.Mutex
	activeRot  *RotatingWriter
	activePath string
)

func init() {
	minLevel.Store(int32(ParseLevel(os.Getenv("CLOWDER_LOG_LEVEL"))))
	outWriter.Store(&writerBox{w: os.Stderr})
}

func currentWriter() io.Writer {
	if box := outWriter.Load(); box != nil {
		return box.w
	}
	return os.Stderr
}

// SetLevel updates the global minimum log level.
func SetLevel(l Level) {
	minLevel.Store(int32(l))
}

// CurrentLevel returns the active global minimum log level.
func CurrentLevel() Level {
	return Level(minLevel.Load())
}

// InitFile directs applog and Go's standard log package to a size-capped
// rotating file at path. Calling InitFile repeatedly with the same path is
// a safe no-op and returns a no-op closer.
func InitFile(path string) (func() error, error) {
	return Init(Options{Path: path})
}

// Init configures rotating file output and bridges Go's standard log package.
func Init(opts Options) (func() error, error) {
	if opts.Level != nil {
		SetLevel(*opts.Level)
	} else if env := strings.TrimSpace(os.Getenv("CLOWDER_LOG_LEVEL")); env != "" {
		SetLevel(ParseLevel(env))
	}

	path := strings.TrimSpace(opts.Path)
	if path == "" {
		return func() error { return nil }, nil
	}
	abs, err := filepath.Abs(path)
	if err == nil {
		path = abs
	}

	cfgMu.Lock()
	if activeRot != nil && procutil.SamePath(activePath, path) {
		cfgMu.Unlock()
		return func() error { return nil }, nil
	}

	rw, err := NewRotatingWriter(path, opts.MaxBytes, opts.MaxBackups)
	if err != nil {
		cfgMu.Unlock()
		return nil, err
	}

	prev := activeRot
	activeRot = rw
	activePath = path

	var sink io.Writer = rw
	if shouldMirrorStderr(path) {
		sink = io.MultiWriter(rw, os.Stderr)
	}
	outWriter.Store(&writerBox{w: sink})

	log.SetFlags(0)
	log.SetPrefix("")
	log.SetOutput(stdLogBridge{})
	cfgMu.Unlock()

	if prev != nil {
		_ = prev.Close()
	}

	return func() error {
		cfgMu.Lock()
		if activeRot == rw {
			activeRot = nil
			activePath = ""
			outWriter.Store(&writerBox{w: os.Stderr})
		}
		cfgMu.Unlock()
		return rw.Close()
	}, nil
}

// SetOutputForTest swaps the log sink for deterministic assertions in tests.
func SetOutputForTest(w io.Writer) func() {
	cfgMu.Lock()
	prevBox := outWriter.Load()
	prevFlags := log.Flags()
	prevPrefix := log.Prefix()
	prevLogOut := log.Writer()
	if w == nil {
		w = io.Discard
	}
	outWriter.Store(&writerBox{w: w})
	log.SetFlags(0)
	log.SetPrefix("")
	log.SetOutput(stdLogBridge{})
	cfgMu.Unlock()

	return func() {
		cfgMu.Lock()
		if prevBox == nil {
			prevBox = &writerBox{w: os.Stderr}
		}
		outWriter.Store(prevBox)
		log.SetFlags(prevFlags)
		log.SetPrefix(prevPrefix)
		log.SetOutput(prevLogOut)
		cfgMu.Unlock()
	}
}

// AddOutputTapForTest registers a concurrency-safe log observer so parallel tests
// can inspect emitted log lines without replacing the global output sink.
func AddOutputTapForTest(fn func(line string)) func() {
	if fn == nil {
		return func() {}
	}
	tap := &logTap{fn: fn}
	cfgMu.Lock()
	var next []*logTap
	if cur := testTaps.Load(); cur != nil {
		next = append(make([]*logTap, 0, len(*cur)+1), *cur...)
	}
	next = append(next, tap)
	testTaps.Store(&next)
	cfgMu.Unlock()

	return func() {
		cfgMu.Lock()
		if cur := testTaps.Load(); cur != nil {
			filtered := make([]*logTap, 0, len(*cur))
			for _, t := range *cur {
				if t != tap {
					filtered = append(filtered, t)
				}
			}
			if len(filtered) == 0 {
				testTaps.Store(nil)
			} else {
				testTaps.Store(&filtered)
			}
		}
		cfgMu.Unlock()
	}
}

func notifyTestTaps(line string) {
	taps := testTaps.Load()
	if taps == nil {
		return
	}
	for _, t := range *taps {
		t.fn(line)
	}
}

// Debug emits a debug clue (disabled unless CLOWDER_LOG_LEVEL=debug).
func Debug(component, event string, kv ...any) {
	emit(LevelDebug, component, event, kv...)
}

// Info emits a concise operational clue.
func Info(component, event string, kv ...any) {
	emit(LevelInfo, component, event, kv...)
}

// Warn emits a recoverable anomaly or degraded behavior.
func Warn(component, event string, kv ...any) {
	emit(LevelWarn, component, event, kv...)
}

// Error emits a failure clue.
func Error(component, event string, kv ...any) {
	emit(LevelError, component, event, kv...)
}

// ShortID shortens UUID-like identifiers to 8 chars for compact log lines.
func ShortID(id string) string {
	id = strings.TrimSpace(id)
	if len(id) <= 12 {
		return id
	}
	return id[:8]
}

// Clip collapses whitespace into single spaces, scrubs obvious secrets,
// and truncates to maxRunes runes so log lines stay compact.
func Clip(s string, maxRunes int) string {
	if maxRunes <= 0 {
		maxRunes = 240
	}
	s = scrubSecrets(s)
	s = collapseSpaces(s)
	if s == "" {
		return ""
	}
	runes := []rune(s)
	if len(runes) <= maxRunes {
		return s
	}
	return string(runes[:maxRunes]) + "…"
}

func emit(level Level, component, event string, kv ...any) {
	if int32(level) < minLevel.Load() {
		return
	}
	var buf bytes.Buffer
	writeHeader(&buf, time.Now(), level, component)
	buf.WriteString(strings.TrimSpace(event))
	appendKV(&buf, kv)
	buf.WriteByte('\n')

	if w := currentWriter(); w != nil {
		_, _ = w.Write(buf.Bytes())
	}
	if testTaps.Load() != nil {
		notifyTestTaps(buf.String())
	}
}

func writeHeader(buf *bytes.Buffer, ts time.Time, level Level, component string) {
	buf.WriteString(ts.Format("2006-01-02 15:04:05.000"))
	buf.WriteByte(' ')
	buf.WriteString(level.Tag())
	buf.WriteString(" [")
	comp := strings.TrimSpace(component)
	if comp == "" {
		comp = "app"
	}
	buf.WriteString(comp)
	buf.WriteString("] ")
}

func appendKV(buf *bytes.Buffer, kv []any) {
	for i := 0; i < len(kv); i += 2 {
		key := fmt.Sprint(kv[i])
		if key == "" {
			continue
		}
		var val any
		if i+1 < len(kv) {
			val = kv[i+1]
		}
		formatted, ok := formatValue(key, val)
		if !ok {
			continue
		}
		buf.WriteByte(' ')
		buf.WriteString(key)
		buf.WriteByte('=')
		buf.WriteString(formatted)
	}
}

func formatValue(key string, val any) (string, bool) {
	if val == nil {
		return "", false
	}
	if isSensitiveKey(key) {
		return "[REDACTED]", true
	}
	switch v := val.(type) {
	case string:
		clipped := Clip(v, 240)
		if clipped == "" {
			return "", false
		}
		return quoteIfNeeded(clipped), true
	case error:
		if v == nil {
			return "", false
		}
		clipped := Clip(v.Error(), 280)
		if clipped == "" {
			return "", false
		}
		return strconv.Quote(clipped), true
	case time.Duration:
		return formatDuration(v), true
	case bool:
		return strconv.FormatBool(v), true
	case int:
		return strconv.Itoa(v), true
	case int64:
		return strconv.FormatInt(v, 10), true
	case uint64:
		return strconv.FormatUint(v, 10), true
	case float64:
		return strconv.FormatFloat(v, 'f', 2, 64), true
	default:
		clipped := Clip(fmt.Sprint(v), 200)
		if clipped == "" {
			return "", false
		}
		return quoteIfNeeded(clipped), true
	}
}

func formatDuration(d time.Duration) string {
	if d < 0 {
		d = 0
	}
	switch {
	case d < time.Second:
		return fmt.Sprintf("%dms", d.Milliseconds())
	case d < time.Minute:
		return fmt.Sprintf("%.1fs", d.Seconds())
	default:
		return d.Round(time.Second).String()
	}
}

func quoteIfNeeded(s string) string {
	for _, r := range s {
		if r <= ' ' || r == '"' || r == '=' || r == '\\' {
			return strconv.Quote(s)
		}
	}
	return s
}

func isSensitiveKey(key string) bool {
	k := strings.ToLower(key)
	for _, bad := range []string{"token", "secret", "password", "passwd", "apikey", "api_key", "authorization", "cookie"} {
		if strings.Contains(k, bad) {
			return true
		}
	}
	return false
}

var (
	reBearer = regexp.MustCompile(`(?i)\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}`)
	reAPIKey = regexp.MustCompile(`\b(sk-[A-Za-z0-9_-]{12,}|ghp_[A-Za-z0-9]{12,}|AIza[0-9A-Za-z_-]{16,})`)
)

func scrubSecrets(s string) string {
	if s == "" {
		return ""
	}
	s = reBearer.ReplaceAllString(s, "$1 [REDACTED]")
	s = reAPIKey.ReplaceAllString(s, "[REDACTED]")
	return s
}

func collapseSpaces(s string) string {
	var b strings.Builder
	b.Grow(len(s))
	inSpace := false
	for _, r := range s {
		if r == '\n' || r == '\r' || r == '\t' || r == ' ' {
			if !inSpace && b.Len() > 0 {
				b.WriteByte(' ')
			}
			inSpace = true
			continue
		}
		inSpace = false
		b.WriteRune(r)
	}
	return strings.TrimSpace(b.String())
}

// shouldMirrorStderr returns true when stderr is an active destination (TTY,
// pipe, journal, or custom redirect) that is neither logPath itself nor DevNull.
func shouldMirrorStderr(logPath string) bool {
	stderrInfo, err := os.Stderr.Stat()
	if err != nil {
		return false
	}
	if logInfo, lErr := os.Stat(logPath); lErr == nil && os.SameFile(stderrInfo, logInfo) {
		return false
	}
	if nullInfo, nErr := os.Stat(os.DevNull); nErr == nil && os.SameFile(stderrInfo, nullInfo) {
		return false
	}
	return true
}

// stdLogBridge forwards legacy Go `log.Printf` / `http.Server.ErrorLog` lines
// into applog with consistent timestamp, level, and component prefixes.
type stdLogBridge struct{}

func (stdLogBridge) Write(p []byte) (int, error) {
	raw := strings.TrimRight(string(p), "\r\n")
	if strings.TrimSpace(raw) == "" {
		return len(p), nil
	}
	level, comp, msg := classifyStdLog(raw)
	if int32(level) < minLevel.Load() {
		return len(p), nil
	}
	var buf bytes.Buffer
	writeHeader(&buf, time.Now(), level, comp)
	buf.WriteString(scrubSecrets(msg))
	buf.WriteByte('\n')

	if w := currentWriter(); w != nil {
		_, _ = w.Write(buf.Bytes())
	}
	return len(p), nil
}

func classifyStdLog(raw string) (Level, string, string) {
	msg := strings.TrimSpace(raw)
	level := LevelInfo
	comp := "app"

	lower := strings.ToLower(msg)
	switch {
	case strings.HasPrefix(lower, "warn:"):
		level = LevelWarn
		msg = strings.TrimSpace(msg[5:])
	case strings.HasPrefix(lower, "warning:"):
		level = LevelWarn
		msg = strings.TrimSpace(msg[8:])
	case strings.HasPrefix(lower, "error:"):
		level = LevelError
		msg = strings.TrimSpace(msg[6:])
	case strings.HasPrefix(lower, "client error "):
		level = LevelError
		comp = "web"
	case strings.HasPrefix(lower, "http: "):
		level = LevelWarn
		comp = "http"
	}

	if strings.HasPrefix(msg, "[") {
		if end := strings.Index(msg, "]"); end > 1 && end < 24 {
			tag := strings.TrimSpace(msg[1:end])
			if tag != "" && !strings.ContainsAny(tag, " \t\n") {
				comp = tag
				msg = strings.TrimSpace(msg[end+1:])
			}
		}
	}
	return level, comp, msg
}
