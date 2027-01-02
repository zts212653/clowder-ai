// Package handoff implements zero-downtime TCP listener handoff (Unix SCM_RIGHTS)
// and a short-lived local Unix socket drain bridge so a new Clowder instance can
// take over the serving port immediately while the predecessor finishes any in-flight
// Agent turns without interrupting them.
package handoff

import (
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/procutil"
)

// ErrUnsupported is returned on platforms that cannot pass TCP socket FDs between
// processes (e.g. Windows).
var ErrUnsupported = errors.New("hot handover is not supported on this platform")

const (
	pointerName  = "handover.json"
	pointerFresh = 2 * time.Minute
	ackLine      = "serving\n"
)

// selfPID is overridden in tests to allow self-handover testing.
var selfPID = os.Getpid

type pointer struct {
	PID      int       `json:"pid"`
	Sock     string    `json:"sock"`
	DataPath string    `json:"dataPath"`
	At       time.Time `json:"at"`
}

// Hello identifies the successor process taking over from the predecessor.
type Hello struct {
	PID     int    `json:"pid"`
	Version string `json:"version"`
}

// ActiveSlot identifies an Agent turn still executing in the predecessor during drain.
type ActiveSlot struct {
	TopicID         string `json:"topicId"`
	AgentID         string `json:"agentId"`
	MessageID       string `json:"messageId,omitempty"`
	Channel         string `json:"channel,omitempty"`
	ReturnToAgentID string `json:"returnToAgentId,omitempty"`
	// RecentPaths lets the successor keep worktrees this turn touched from being cleaned up.
	RecentPaths []string `json:"recentPaths,omitempty"`
}

// UpstreamBridge identifies a draining predecessor's Unix bridge socket and the
// active agent slots it is still draining, carried across chained hot handovers.
type UpstreamBridge struct {
	BridgeSock  string       `json:"bridgeSock,omitempty"`
	ActiveSlots []ActiveSlot `json:"activeSlots,omitempty"`
}

// Meta travels alongside the handed-off TCP listener FD.
type Meta struct {
	Addr        string           `json:"addr"`
	PID         int              `json:"pid"`
	Version     string           `json:"version,omitempty"`
	BridgeSock  string           `json:"bridgeSock,omitempty"`
	ActiveSlots []ActiveSlot     `json:"activeSlots,omitempty"`
	Upstreams   []UpstreamBridge `json:"upstreams,omitempty"`
}

// AllBridges returns every draining upstream bridge represented by m, combining
// the direct predecessor's BridgeSock/ActiveSlots with any older Upstreams.
func (m Meta) AllBridges() []UpstreamBridge {
	var out []UpstreamBridge
	if m.BridgeSock != "" || len(m.ActiveSlots) > 0 {
		out = append(out, UpstreamBridge{
			BridgeSock:  m.BridgeSock,
			ActiveSlots: append([]ActiveSlot(nil), m.ActiveSlots...),
		})
	}
	for _, u := range m.Upstreams {
		if u.BridgeSock == "" && len(u.ActiveSlots) == 0 {
			continue
		}
		if u.BridgeSock != "" && u.BridgeSock == m.BridgeSock {
			continue
		}
		out = append(out, UpstreamBridge{
			BridgeSock:  u.BridgeSock,
			ActiveSlots: append([]ActiveSlot(nil), u.ActiveSlots...),
		})
	}
	return out
}

// AllActiveSlots returns all active draining slots across the direct predecessor
// and any older upstream predecessors.
func (m Meta) AllActiveSlots() []ActiveSlot {
	bridges := m.AllBridges()
	if len(bridges) == 0 {
		return nil
	}
	var out []ActiveSlot
	for _, b := range bridges {
		out = append(out, b.ActiveSlots...)
	}
	return out
}

// BridgeEvent is streamed from the draining predecessor to the successor over the
// local Unix bridge socket (GET /events, NDJSON).
type BridgeEvent struct {
	Kind            string          `json:"kind"` // "sse" | "slot_drained" | "delegate"
	TopicID         string          `json:"topicId,omitempty"`
	AgentID         string          `json:"agentId,omitempty"`
	MessageID       string          `json:"messageId,omitempty"`
	EventType       string          `json:"eventType,omitempty"`
	EventData       json.RawMessage `json:"eventData,omitempty"`
	SpeakerID       string          `json:"speakerId,omitempty"`
	ReplyMsgID      string          `json:"replyMsgId,omitempty"`
	ReturnToAgentID string          `json:"returnToAgentId,omitempty"`
}

// SteerAttachment mirrors runtime.Attachment for JSON forwarding over the drain bridge.
type SteerAttachment struct {
	Name     string `json:"name"`
	MimeType string `json:"mimeType,omitempty"`
	Size     int64  `json:"size,omitempty"`
	Path     string `json:"path,omitempty"`
	IsImage  bool   `json:"isImage,omitempty"`
	IsText   bool   `json:"isText,omitempty"`
	Lines    int    `json:"lines,omitempty"`
}

// SteerRequest forwards a mid-turn Steer call from successor to predecessor.
type SteerRequest struct {
	TopicID      string            `json:"topicId"`
	AgentID      string            `json:"agentId"`
	Text         string            `json:"text"`
	SeenMsgID    string            `json:"seenMsgId,omitempty"`
	SplitSegment bool              `json:"splitSegment,omitempty"`
	PublicOnly   bool              `json:"publicOnly,omitempty"`
	SteerSender  string            `json:"steerSender,omitempty"`  // legacy hot-handover compat
	SteerPreview string            `json:"steerPreview,omitempty"` // legacy hot-handover compat
	Attachments  []SteerAttachment `json:"attachments,omitempty"`
}

// SteerResponse reports the result of forwarding Steer to the predecessor.
type SteerResponse struct {
	OK          bool   `json:"ok"`
	Unsupported bool   `json:"unsupported,omitempty"`
	Closed      bool   `json:"closed,omitempty"`
	NotPublic   bool   `json:"notPublic,omitempty"`
	Error       string `json:"error,omitempty"`
}

// CancelRequest forwards a Cancel call from successor to predecessor.
type CancelRequest struct {
	TopicID string `json:"topicId"`
	AgentID string `json:"agentId,omitempty"`
}

// HandoffDispatch mirrors per-target handoff overrides over the handover bridge.
type HandoffDispatch struct {
	Target string `json:"target"`
	Goal   string `json:"goal,omitempty"`
	Effort string `json:"effort,omitempty"`
}

// HandoffRequest forwards a mid-turn QueueHandoff call from successor to the draining
// predecessor that owns the sender's active turn.
type HandoffRequest struct {
	TopicID     string   `json:"topicId"`
	FromAgentID string   `json:"fromAgentId"`
	Targets     []string `json:"targets"`
	Goal        string   `json:"goal,omitempty"`
	Effort      string   `json:"effort,omitempty"`
	ThenNotify  string   `json:"thenNotify,omitempty"`
	Title       string   `json:"title,omitempty"`
	Parallel    bool     `json:"parallel,omitempty"`
}

// HandoffResponse reports the result of forwarding QueueHandoff to the predecessor.
type HandoffResponse struct {
	OK             bool              `json:"ok"`
	Closed         bool              `json:"closed,omitempty"`
	Error          string            `json:"error,omitempty"`
	FromAgentID    string            `json:"fromAgentId,omitempty"`
	Action         string            `json:"action,omitempty"`
	Targets        []string          `json:"targets,omitempty"`
	Goal           string            `json:"goal,omitempty"`
	Effort         string            `json:"effort,omitempty"`
	ThenNotify     string            `json:"thenNotify,omitempty"`
	Title          string            `json:"title,omitempty"`
	Dispatches     []HandoffDispatch `json:"dispatches,omitempty"`
	AddedTargets   []string          `json:"addedTargets,omitempty"`
	UpdatedTargets []string          `json:"updatedTargets,omitempty"`
}

// HasOffer reports whether a fresh, live handover offer exists for dataPath in dataDir.
func HasOffer(dataDir, dataPath string) bool {
	if !Supported() {
		return false
	}
	_, ok := readPointer(dataDir, dataPath)
	return ok
}

func readPointer(dataDir, dataPath string) (pointer, bool) {
	if dataDir == "" {
		return pointer{}, false
	}
	b, err := os.ReadFile(filepath.Join(dataDir, pointerName))
	if err != nil {
		return pointer{}, false
	}
	var p pointer
	if json.Unmarshal(b, &p) != nil || p.Sock == "" || p.PID <= 0 || p.PID == selfPID() {
		return pointer{}, false
	}
	if time.Since(p.At) > pointerFresh || p.At.After(time.Now().Add(time.Minute)) {
		return pointer{}, false
	}
	if dataPath != "" && p.DataPath != "" && !sameCleanPath(p.DataPath, dataPath) {
		return pointer{}, false
	}
	if !processAlive(p.PID) {
		return pointer{}, false
	}
	return p, true
}

func sameCleanPath(a, b string) bool {
	if aa, err := filepath.Abs(a); err == nil {
		a = aa
	}
	if bb, err := filepath.Abs(b); err == nil {
		b = bb
	}
	if ra, err := procutil.EvalPath(a); err == nil {
		a = ra
	}
	if rb, err := procutil.EvalPath(b); err == nil {
		b = rb
	}
	return filepath.Clean(a) == filepath.Clean(b)
}
