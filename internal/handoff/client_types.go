package handoff

import "errors"

const DefaultListenAddr = "127.0.0.1:3030"

// ErrHandoverNotSupported indicates the running server does not support the local control endpoint
// (e.g., an older binary predating the endpoint, or hot handover on Windows).
var ErrHandoverNotSupported = errors.New("running server does not support hot handover")

// ErrDesktopManagedRequired indicates a desktop-only control endpoint (shutdown / factory reset)
// was called on an independent server not managed by clowder-desktop.
var ErrDesktopManagedRequired = errors.New("desktop-managed server required")

// RuntimeSnapshot represents the subset of GET /api/v1/system/runtime used by local hosts.
type RuntimeSnapshot struct {
	Version          string   `json:"version"`
	OS               string   `json:"os"`
	PID              int      `json:"pid"`
	DataDir          string   `json:"dataDir,omitempty"`
	ManagedByDesktop bool     `json:"managedByDesktop,omitempty"`
	WorkingTopics    []string `json:"workingTopics,omitempty"`
}

// State records the currently running local Clowder server on disk (server.json).
type State struct {
	PID              int    `json:"pid"`
	Addr             string `json:"addr"`
	DataPath         string `json:"dataPath"`
	Version          string `json:"version"`
	StartedAt        string `json:"startedAt"`
	LogPath          string `json:"logPath"`
	ManagedByDesktop bool   `json:"managedByDesktop,omitempty"`
}

// HealthSnapshot represents the response from GET /api/v1/health.
type HealthSnapshot struct {
	Status  string `json:"status"`
	Version string `json:"version"`
}

// HandoverRequest configures an in-place hot handover triggered via POST /api/v1/local/handover.
type HandoverRequest struct {
	ExePath string `json:"exePath,omitempty"`
	Reason  string `json:"reason,omitempty"`
}

// HandoverResult reports the outcome of a completed hot handover handshake.
type HandoverResult struct {
	Status          string   `json:"status"`
	OldPID          int      `json:"oldPid"`
	OldVersion      string   `json:"oldVersion"`
	NewPID          int      `json:"newPid"`
	NewVersion      string   `json:"newVersion"`
	Addr            string   `json:"addr"`
	DrainingTopics  []string `json:"drainingTopics,omitempty"`
	DesktopEmbedded bool     `json:"desktopEmbedded,omitempty"`
}

// PlannedRestartRequest configures a planned cold restart handover triggered via
// POST /api/v1/local/planned-restart right before stopping the running server.
type PlannedRestartRequest struct {
	Reason       string `json:"reason,omitempty"`
	CancelActive bool   `json:"cancelActive,omitempty"` // Deprecated: ignored. Only shutdown cancels turns.
}

// PlannedRestartResult reports how many active public turns were captured for auto-resume.
type PlannedRestartResult struct {
	Status        string   `json:"status"`
	Reason        string   `json:"reason,omitempty"`
	CapturedTurns int      `json:"capturedTurns"`
	TopicIDs      []string `json:"topicIds,omitempty"`
}

// DeferRestartRequest arms an automatic idle-triggered restart (used on platforms without
// live TCP socket handover, such as Windows) via POST /api/v1/local/defer-restart.
type DeferRestartRequest struct {
	Immediate      bool   `json:"immediate,omitempty"`
	Addr           string `json:"addr,omitempty"`
	TargetVersion  string `json:"targetVersion,omitempty"`
	CLIBinPath     string `json:"cliBinPath,omitempty"`
	BackupBinPath  string `json:"backupBinPath,omitempty"`
	DesktopPath    string `json:"desktopPath,omitempty"`
	RestartDesktop bool   `json:"restartDesktop,omitempty"`
	Reason         string `json:"reason,omitempty"`
}

// DeferRestartResult reports whether the running server or desktop host armed an automatic
// idle-triggered restart watcher.
type DeferRestartResult struct {
	Armed         bool     `json:"armed"`
	Mode          string   `json:"mode,omitempty"` // "desktop" | "server"
	TargetVersion string   `json:"targetVersion,omitempty"`
	WorkingTopics []string `json:"workingTopics,omitempty"`
}

// SystemRestartRequest controls a user-initiated restart via POST /api/v1/system/restart.
type SystemRestartRequest struct {
	Mode   string `json:"mode,omitempty"` // "auto" (default) | "now" | "when_idle"
	Reason string `json:"reason,omitempty"`
}

// SystemRestartResult reports the accepted or guarded outcome of POST /api/v1/system/restart.
type SystemRestartResult struct {
	Status        string   `json:"status"`             // "restarting" | "waiting_idle" | "confirm_required"
	Strategy      string   `json:"strategy,omitempty"` // "hot_handover" | "planned_restart" | "deferred_idle"
	WorkingTopics []string `json:"workingTopics,omitempty"`
}

// ResetTopic describes a running topic blocking a factory reset.
type ResetTopic struct {
	ID     string `json:"id"`
	Title  string `json:"title"`
	Status string `json:"status"`
}

// BeginFactoryResetRequest asks the local server to pause new turns and check active topics.
type BeginFactoryResetRequest struct {
	DataPath string `json:"dataPath"`
}

// BeginFactoryResetResult reports whether the server is paused for reset or blocked by active topics.
type BeginFactoryResetResult struct {
	Paused        bool         `json:"paused"`
	WorkingTopics []ResetTopic `json:"workingTopics,omitempty"`
}

// ShutdownRequest asks a desktop-managed local server to shut down gracefully.
type ShutdownRequest struct {
	Reason string `json:"reason,omitempty"`
}
