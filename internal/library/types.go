package library

import (
	"strings"
	"time"
)

const (
	// DefaultSetID is the built-in primary instruction set stored in instructions.md.
	DefaultSetID = "default"

	// RouterEntryName is the managed MCP server entry written to agents when MCP Router is active.
	RouterEntryName = "clowder-router"

	RouteModeRouter = "router"
	RouteModeDirect = "direct"

	ProblemCodeSkillUnmanaged    = "skill_unmanaged"
	ProblemCodeMCPUnmanaged      = "mcp_unmanaged"
	ProblemCodeMCPDirectRequired = "mcp_direct_required"
	ErrCodeSkillExists           = "skill_exists"

	SkillResolveActionTakeover = "takeover"
	SkillResolveActionStop     = "stop"

	SkillResolveStatusOK      = "ok"
	SkillResolveStatusFailed  = "failed"
	SkillResolveStatusSkipped = "skipped"

	AgentRouterModeOnDemand    = "ondemand"
	AgentRouterModePassthrough = "passthrough"
	AgentRouterModeDirect      = "direct"

	// BlockBegin and BlockEnd delimit Clowder-managed instruction blocks.
	BlockBegin = "<!-- clowder:begin · written by clowder from its Library -->"
	BlockEnd   = "<!-- clowder:end -->"

	// Legacy Magpie markers recognized for seamless takeover without duplication.
	magpieBlockBeginPrefix = "<!-- magpie:begin"
	magpieBlockEnd         = "<!-- magpie:end -->"
)

// Library is the persisted metadata source of truth stored at <libraryDir>/library.json.
type Library struct {
	Version         int                `json:"version,omitempty"`
	Instructions    Instructions       `json:"instructions"`
	MCP             []MCPServer        `json:"mcp"`
	MCPRouter       bool               `json:"mcpRouter,omitempty"`
	MCPRouterAgents map[string]string  `json:"mcpRouterAgents,omitempty"`
	Skills          []Skill            `json:"skills"`
	SkillMode       string             `json:"skillMode,omitempty"` // "link" (default) | "copy"
	Projects        []*Project         `json:"projects,omitempty"`
	Applied         map[string]Applied `json:"applied,omitempty"`
}

// Instructions controls multi-set markdown instructions distributed to agents.
type Instructions struct {
	Agents []string          `json:"agents"`           // agents enabled to receive shared instructions
	Sets   []InstrSet        `json:"sets"`             // ordered instruction sets; "default" always exists
	Extras map[string]string `json:"extras,omitempty"` // optional per-agent extra instructions
}

// InstrSet is a named slice of instructions that can be toggled independently and scoped to agents.
type InstrSet struct {
	ID     string   `json:"id"`
	Name   string   `json:"name"`
	On     bool     `json:"on"`
	Agents []string `json:"agents,omitempty"`
	// Picked distinguishes "explicitly scoped to Agents (empty => none)" from
	// "unscoped (empty => every agent in Instructions.Agents)".
	Picked bool `json:"picked,omitempty"`
}

// MCPServer defines one MCP server managed by the library.
type MCPServer struct {
	hostBin        string            // Runtime trust anchor from Manager, never from library.json.
	AllAgents      bool              `json:"allAgents,omitempty"`
	Name           string            `json:"name"`
	PluginID       string            `json:"pluginId,omitempty"`
	Transport      string            `json:"transport"` // "stdio" | "http" | "sse"
	Command        string            `json:"command,omitempty"`
	Args           []string          `json:"args,omitempty"`
	Env            map[string]string `json:"env,omitempty"`
	URL            string            `json:"url,omitempty"`
	Headers        map[string]string `json:"headers,omitempty"`
	Agents         []string          `json:"agents"`
	StartupTimeout int               `json:"startupTimeout,omitempty"`
	CallTimeout    int               `json:"callTimeout,omitempty"`
	Local          bool              `json:"local,omitempty"`
	Disabled       bool              `json:"disabled,omitempty"`
	PausedAgents   []string          `json:"pausedAgents,omitempty"`
	Note           string            `json:"note,omitempty"`
	RouteMode      string            `json:"routeMode,omitempty"` // "" (default) | "router" | "direct"
}

// Skill defines one skill folder kept under <libraryDir>/skills/<Name>.
type Skill struct {
	AllAgents   bool     `json:"allAgents,omitempty"`
	Name        string   `json:"name"`
	Description string   `json:"description,omitempty"`
	Agents      []string `json:"agents"`
	PluginID    string   `json:"pluginId,omitempty"`
	Source      string   `json:"source,omitempty"` // local path or git URL / owner/repo
	Subpath     string   `json:"subpath,omitempty"`
	UpdatedAt   string   `json:"updatedAt,omitempty"`
}

// Project holds project-scoped instructions, skills, and MCP server overrides.
type Project struct {
	Dir         string              `json:"dir"`
	Copy        bool                `json:"copy,omitempty"`
	Instr       string              `json:"instr,omitempty"`
	InstrAgents []string            `json:"instrAgents,omitempty"`
	InstrFiles  []ProjectInstrFile  `json:"instrFiles,omitempty"`
	Skills      map[string][]string `json:"skills,omitempty"` // skillName -> agentIDs
	Placed      []string            `json:"placed,omitempty"` // relative skill paths created by clowder
	MadeDirs    []string            `json:"madeDirs,omitempty"`
	Servers     map[string][]string `json:"servers,omitempty"`  // serverName -> agentIDs
	WroteMCP    map[string][]string `json:"wroteMcp,omitempty"` // relFile -> serverNames written by clowder
	MadeFiles   []string            `json:"madeFiles,omitempty"`
}

// ProjectInstrFile records a project instruction file managed by clowder.
type ProjectInstrFile struct {
	Rel      string `json:"rel"`
	Created  bool   `json:"created,omitempty"`
	LastHash string `json:"lastHash,omitempty"`
}

// Applied records exactly what Clowder last wrote to an agent so withdrawals only remove owned items.
type Applied struct {
	Instructions     bool     `json:"instructions,omitempty"`
	InstructionsPath string   `json:"instructionsPath,omitempty"`
	InstructionsMade bool     `json:"instructionsMade,omitempty"`
	InstructionsHash string   `json:"instructionsHash,omitempty"`
	MCP              []string `json:"mcp,omitempty"`
	MCPMade          bool     `json:"mcpMade,omitempty"`
	Skills           []string `json:"skills,omitempty"`
}

// Problem reports a non-fatal sync warning or error for one agent/project item.
type Problem struct {
	projectSkill bool
	Scope        string   `json:"scope"` // agent ID or project dir
	Kind         string   `json:"kind"`  // instructions | mcp | skill | project
	Item         string   `json:"item,omitempty"`
	Code         string   `json:"code,omitempty"`
	Path         string   `json:"path,omitempty"`
	Agents       []string `json:"agents,omitempty"`
	Error        string   `json:"error"`
}

// SkillBackup records one backup created during skill takeover or replacement.
type SkillBackup struct {
	Agent  string   `json:"agent"`
	Agents []string `json:"agents,omitempty"`
	Path   string   `json:"path"`
}

// SkillConflictItem identifies one skill and target agent IDs to resolve.
type SkillConflictItem struct {
	Name   string   `json:"name"`
	Agents []string `json:"agents"`
}

// SkillConflictResolution reports the per-directory-group outcome of a batch resolve.
type SkillConflictResolution struct {
	Name   string   `json:"name"`
	Agents []string `json:"agents"`
	Status string   `json:"status"` // "ok" | "failed" | "skipped"
	Error  string   `json:"error,omitempty"`
}

// SkillResolveError wraps a fatal persistence error during batch resolve while
// preserving backup and per-directory results produced before the failure.
type SkillResolveError struct {
	Err     error
	Backups []SkillBackup
	Results []SkillConflictResolution
	Sync    SyncResult
}

func (e *SkillResolveError) Error() string {
	return e.Err.Error()
}

func (e *SkillResolveError) Unwrap() error {
	return e.Err
}

// SkillResolveBadRequestError marks caller validation errors so HTTP handlers return 400
// while reserving 500 for load, filesystem, and persistence failures.
type SkillResolveBadRequestError struct {
	Err error
}

func (e *SkillResolveBadRequestError) Error() string {
	return e.Err.Error()
}

func (e *SkillResolveBadRequestError) Unwrap() error {
	return e.Err
}

// SkillExistsError is returned when importing skills that already exist in the library
// without explicit replacement authorization.
type SkillExistsError struct {
	Existing []string
}

func (e *SkillExistsError) Error() string {
	return "skill(s) already exist in library: " + strings.Join(e.Existing, ", ")
}

type unmanagedSkillError struct {
	Path string
}

func (e *unmanagedSkillError) Error() string {
	return "existing unmanaged skill at " + e.Path + " (left untouched)"
}

type unmanagedMCPError struct {
	Name string
	Path string
}

func (e *unmanagedMCPError) Error() string {
	return `existing unmanaged MCP server "` + e.Name + `" in ` + e.Path + " (left untouched; use Takeover from Discovered MCP to manage it)"
}

// SyncResult summarizes one sync pass.
type SyncResult struct {
	SyncedAt time.Time `json:"syncedAt"`
	Changed  int       `json:"changed"`
	Problems []Problem `json:"problems,omitempty"`
}

// TargetInfo is the public view of a locally detected agent target.
type TargetInfo struct {
	AppliedMCP []string `json:"appliedMcp,omitempty"`

	ID               string   `json:"id"`
	Name             string   `json:"name"`
	IconURL          string   `json:"iconUrl,omitempty"`
	Installed        bool     `json:"installed"`
	InstructionsPath string   `json:"instructionsPath,omitempty"`
	OverridePath     string   `json:"overridePath,omitempty"`
	OverrideExists   bool     `json:"overrideExists,omitempty"`
	MCPPath          string   `json:"mcpPath,omitempty"`
	MCPFormat        string   `json:"mcpFormat,omitempty"`
	SkillsDir        string   `json:"skillsDir,omitempty"`
	SameAs           []string `json:"sameAs,omitempty"`
	ProjectInstr     string   `json:"projectInstr,omitempty"`
	ProjectSkills    string   `json:"projectSkills,omitempty"`
	ProjectMCP       string   `json:"projectMcp,omitempty"`
	CanInstructions  bool     `json:"canInstructions"`
	CanMCP           bool     `json:"canMcp"`
	CanSkills        bool     `json:"canSkills"`
	OwnInstrLines    int      `json:"ownInstrLines,omitempty"`
	ManagedInstr     bool     `json:"managedInstr,omitempty"`
}

// InstrSetView enriches InstrSet with its markdown body and line count for UI/CLI rendering.
type InstrSetView struct {
	ID        string   `json:"id"`
	Name      string   `json:"name"`
	On        bool     `json:"on"`
	Agents    []string `json:"agents"`
	Picked    bool     `json:"picked"`
	Text      string   `json:"text"`
	Lines     int      `json:"lines"`
	Builtin   bool     `json:"builtin,omitempty"`
	Truncated bool     `json:"truncated,omitempty"`
}

// SkillView enriches Skill with live description and folder metadata.
type SkillView struct {
	AllAgents   bool     `json:"allAgents,omitempty"`
	Name        string   `json:"name"`
	Description string   `json:"description"`
	Agents      []string `json:"agents"`
	PluginID    string   `json:"pluginId,omitempty"`
	Source      string   `json:"source,omitempty"`
	Path        string   `json:"path"`
	HasSkillMD  bool     `json:"hasSkillMd"`
	UpdatedAt   string   `json:"updatedAt,omitempty"`
	Truncated   bool     `json:"truncated,omitempty"`
}

// DiscoveredMCP describes an MCP server found in a local agent config that is not yet in the library.
// Sensitive env/header literal values are redacted before leaving the backend.
type DiscoveredMCP struct {
	Name            string            `json:"name"`
	AgentID         string            `json:"agentId"`
	AgentName       string            `json:"agentName"`
	Transport       string            `json:"transport"`
	Command         string            `json:"command,omitempty"`
	Args            []string          `json:"args,omitempty"`
	Env             map[string]string `json:"env,omitempty"`
	URL             string            `json:"url,omitempty"`
	Headers         map[string]string `json:"headers,omitempty"`
	ParseIncomplete bool              `json:"parseIncomplete,omitempty"`
}

// BuiltinMCPResidual describes an unregistered Clowder built-in MCP entry left behind
// in local agent configs (e.g. after reinstalling Clowder into a fresh data dir).
type BuiltinMCPResidual struct {
	Name          string   `json:"name"`
	Agents        []string `json:"agents"`
	StalePath     bool     `json:"stalePath,omitempty"`
	SampleCommand string   `json:"sampleCommand,omitempty"`
}

// DiscoveredMCPVariant represents one distinct normalized configuration for a discovered MCP name.
// Env/Header literal values are never exposed in plaintext; only keys and redacted summaries are returned.
type DiscoveredMCPVariant struct {
	ID              string            `json:"id"`
	Agents          []string          `json:"agents"`
	Transport       string            `json:"transport"`
	Command         string            `json:"command,omitempty"`
	Args            []string          `json:"args,omitempty"`
	URL             string            `json:"url,omitempty"`
	EnvKeys         []string          `json:"envKeys,omitempty"`
	EnvSummary      map[string]string `json:"envSummary,omitempty"`
	HeaderKeys      []string          `json:"headerKeys,omitempty"`
	HeaderSummary   map[string]string `json:"headerSummary,omitempty"`
	ParseIncomplete bool              `json:"parseIncomplete,omitempty"`
	SameAsLibrary   bool              `json:"sameAsLibrary,omitempty"`
}

// DiscoveredMCPGroup aggregates same-named MCP entries found across local agent configs.
// When InLibrary is true, it captures agents whose local config still differs from the library entry.
type DiscoveredMCPGroup struct {
	Name            string                 `json:"name"`
	Transport       string                 `json:"transport"`
	Agents          []string               `json:"agents"`
	HasDiff         bool                   `json:"hasDiff,omitempty"`
	ParseIncomplete bool                   `json:"parseIncomplete,omitempty"`
	InLibrary       bool                   `json:"inLibrary,omitempty"`
	Variants        []DiscoveredMCPVariant `json:"variants"`
}

// MCPCleanupResult reports the outcome of cleaning up one built-in MCP residual.
type MCPCleanupResult struct {
	Name        string            `json:"name"`
	Removed     []string          `json:"removed,omitempty"`
	Failed      map[string]string `json:"failed,omitempty"`
	BackupPaths []string          `json:"backupPaths,omitempty"`
	Sync        SyncResult        `json:"sync"`
}

// MCPTakeoverResult reports the outcome of taking over a discovered MCP server group.
type MCPTakeoverResult struct {
	Name        string            `json:"name"`
	Agents      []string          `json:"agents,omitempty"`
	Failed      map[string]string `json:"failed,omitempty"`
	BackupPaths []string          `json:"backupPaths,omitempty"`
	Sync        SyncResult        `json:"sync"`
}

// ProjectView is the public view of a configured project.
type ProjectView struct {
	Dir         string              `json:"dir"`
	Name        string              `json:"name"`
	Exists      bool                `json:"exists"`
	InGit       bool                `json:"inGit"`
	Copy        bool                `json:"copy,omitempty"`
	Instr       string              `json:"instr"`
	InstrAgents []string            `json:"instrAgents"`
	Skills      map[string][]string `json:"skills"`
	Servers     map[string][]string `json:"servers"`
	PlacedCount int                 `json:"placedCount"`
	Truncated   bool                `json:"truncated,omitempty"`
}

// MCPRouterServerInfo reports cached tool count and probe health for one library MCP server.
type MCPRouterServerInfo struct {
	ToolCount int    `json:"toolCount"`
	Status    string `json:"status,omitempty"` // "ready" | "error" | "idle"
	LastError string `json:"lastError,omitempty"`
	UpdatedAt string `json:"updatedAt,omitempty"`
}

// MCPRouterView describes the live MCP Router configuration and cached catalog stats.
type MCPRouterView struct {
	Enabled     bool                           `json:"enabled"`
	EntryName   string                         `json:"entryName"`
	Agents      map[string]string              `json:"agents,omitempty"`
	NativeLazy  map[string]bool                `json:"nativeLazy,omitempty"`
	ServerTools map[string]MCPRouterServerInfo `json:"serverTools,omitempty"`
}

// SkillTakeoverResult reports the outcome of taking over a discovered external skill directory.
type SkillTakeoverResult struct {
	Name      string            `json:"name"`
	BackupDir string            `json:"backupDir,omitempty"`
	Agents    []string          `json:"agents,omitempty"`
	Failed    map[string]string `json:"failed,omitempty"`
	Sync      SyncResult        `json:"sync"`
}

// DiscoveredSkillVariant represents one distinct directory variant for a discovered skill.
type DiscoveredSkillVariant struct {
	ID                string   `json:"id"`
	Agents            []string `json:"agents"`
	Description       string   `json:"description,omitempty"`
	HasSkillMD        bool     `json:"hasSkillMd"`
	FileCount         int      `json:"fileCount"`
	TotalBytes        int64    `json:"totalBytes"`
	CompareIncomplete bool     `json:"compareIncomplete,omitempty"`
	SameAsLibrary     bool     `json:"sameAsLibrary,omitempty"`
}

// DiscoveredSkillGroup aggregates same-named unmanaged skill directories across local agent SkillsDir roots.
// When InLibrary is true, it captures unmanaged external directories that differ from the library entry (read-only).
type DiscoveredSkillGroup struct {
	Name              string                   `json:"name"`
	Agents            []string                 `json:"agents"`
	HasDiff           bool                     `json:"hasDiff,omitempty"`
	CompareIncomplete bool                     `json:"compareIncomplete,omitempty"`
	InLibrary         bool                     `json:"inLibrary,omitempty"`
	Variants          []DiscoveredSkillVariant `json:"variants"`
}

// DiscoveredSkillPreview is returned on demand for inline SKILL.md inspection.
type DiscoveredSkillPreview struct {
	Name       string   `json:"name"`
	Agent      string   `json:"agent"`
	VariantID  string   `json:"variantId"`
	Content    string   `json:"content"`
	HasSkillMD bool     `json:"hasSkillMd"`
	Truncated  bool     `json:"truncated,omitempty"`
	Files      []string `json:"files"`
}

// View is the full snapshot returned by GET /api/v1/library and `clowder library status --json`.
type View struct {
	Dir                   string                 `json:"dir"`
	SkillMode             string                 `json:"skillMode"`
	Targets               []TargetInfo           `json:"targets"`
	InstrAgents           []string               `json:"instrAgents"`
	InstrExtras           map[string]string      `json:"instrExtras,omitempty"`
	InstrSets             []InstrSetView         `json:"instrSets"`
	BuiltinInstrTemplates []BuiltinInstrTemplate `json:"builtinInstrTemplates,omitempty"`
	MCP                   []MCPServer            `json:"mcp"`
	MCPRouter             MCPRouterView          `json:"mcpRouter"`
	DiscoveredMCP         []DiscoveredMCP        `json:"discoveredMcp,omitempty"`
	McpObservations       []MCPObservation       `json:"mcpObservations,omitempty"`
	DiscoveredMCPGroups   []DiscoveredMCPGroup   `json:"discoveredMcpGroups,omitempty"`
	BuiltinMCPResiduals   []BuiltinMCPResidual   `json:"builtinMcpResiduals,omitempty"`
	Skills                []SkillView            `json:"skills"`
	DiscoveredSkillGroups []DiscoveredSkillGroup `json:"discoveredSkillGroups,omitempty"`
	Projects              []ProjectView          `json:"projects"`
	MagpieDir             string                 `json:"magpieDir,omitempty"`
	MagpieDetected        bool                   `json:"magpieDetected"`
	Problems              []Problem              `json:"problems,omitempty"`
}

// ImportMagpieResult summarizes a Magpie library import / takeover run.
type ImportMagpieResult struct {
	SourceDir        string     `json:"sourceDir"`
	DryRun           bool       `json:"dryRun"`
	SetsImported     int        `json:"setsImported"`
	MCPImported      int        `json:"mcpImported"`
	SkillsImported   int        `json:"skillsImported"`
	ProjectsImported int        `json:"projectsImported"`
	Skipped          []string   `json:"skipped,omitempty"`
	Sync             SyncResult `json:"sync,omitempty"`
}

// Gives reports whether this set applies to the given agent ID.
func (s InstrSet) Gives(agentID string) bool {
	if !s.On {
		return false
	}
	if !s.Picked && len(s.Agents) == 0 {
		return true
	}
	for _, a := range s.Agents {
		if a == agentID {
			return true
		}
	}
	return false
}

// Remote reports whether the MCP server connects via HTTP or SSE URL.
func (s MCPServer) Remote() bool {
	return s.Transport == "http" || s.Transport == "sse"
}

// MCPObservationSource describes a single client config group (primary + twins,
// plus secondary profile files such as DSH cordis.patch.yml) where an MCP
// server entry was observed on disk.
type MCPObservationSource struct {
	AgentID         string   `json:"agentId"`
	Agents          []string `json:"agents"`
	ConfigPaths     []string `json:"configPaths"`
	Fingerprint     string   `json:"fingerprint"`
	ParseIncomplete bool     `json:"parseIncomplete,omitempty"`
	Different       bool     `json:"different,omitempty"`
}

// MCPObservation reports configuration evidence, never runtime availability.
type MCPObservation struct {
	Name            string                 `json:"name"`
	InLibrary       bool                   `json:"inLibrary"`
	Builtin         bool                   `json:"builtin,omitempty"`
	Disabled        bool                   `json:"disabled"`
	Local           bool                   `json:"local,omitempty"`
	States          []string               `json:"states"`
	Agents          []string               `json:"agents,omitempty"`
	LibraryHash     string                 `json:"libraryHash,omitempty"`
	ConfigPath      string                 `json:"configPath,omitempty"`
	ParseIncomplete bool                   `json:"parseIncomplete,omitempty"`
	Sources         []MCPObservationSource `json:"sources,omitempty"`
}

// MCPDisableVerify records the post-removal disk readback for one config file.
type MCPDisableVerify struct {
	Agent         string `json:"agent"`
	Kind          string `json:"kind"`
	Path          string `json:"path"`
	ObservedAfter bool   `json:"observedAfter"`
}

// MCPDisableResult reports the outcome of an explicit external MCP disable/takeover action.
type MCPDisableResult struct {
	Name              string             `json:"name"`
	Agents            []string           `json:"agents,omitempty"`
	Failed            map[string]string  `json:"failed,omitempty"`
	BackupPaths       []string           `json:"backupPaths,omitempty"`
	Verifications     []MCPDisableVerify `json:"verifications,omitempty"`
	ConfigFingerprint string             `json:"configFingerprint,omitempty"`
	Sync              SyncResult         `json:"sync"`
}
