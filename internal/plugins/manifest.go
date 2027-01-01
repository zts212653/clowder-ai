package plugins

import (
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path"
	"path/filepath"
	"regexp"
	goruntime "runtime"
	"strings"

	"github.com/meow-club/clowder-ai-air/internal/procutil"
)

const (
	ManifestFileName   = "clowder-plugin.json"
	CollectionFileName = "clowder-plugins.json"
	RegistryFileName   = "registry.json"
	CurrentSchemaVer   = 1
	ExtensionSchemaVer = 2
)

var validPluginIDRe = regexp.MustCompile(`^[a-z0-9][a-z0-9_-]{0,31}$`)
var validContentExtRe = regexp.MustCompile(`^\.[a-z0-9]+$`)
var validContentMimeRe = regexp.MustCompile(`^[a-z0-9][a-z0-9!#$&^_.+-]{0,63}/[a-z0-9][a-z0-9!#$&^_.+-]{0,127}$`)

// Manifest is the declarative schema for `clowder-plugin.json` (v1).
// A CLI harness plugin with standard ACP support can be defined with zero code;
// non-standard auth/model/account/BYOK behaviors opt into the language-agnostic Hook protocol.
type Manifest struct {
	SchemaVersion int    `json:"schemaVersion"`
	ID            string `json:"id"`
	Version       string `json:"version"`
	Name          string `json:"name"`
	Description   string `json:"description,omitempty"`
	Author        string `json:"author,omitempty"`
	Homepage      string `json:"homepage,omitempty"`
	Kind          string `json:"kind,omitempty"` // defaults to "cli-harness"
	Color         string `json:"color,omitempty"`
	Icon          string `json:"icon,omitempty"` // relative path inside plugin dir, e.g. "assets/icon.png"

	CatCafe          *CatCafeSpec          `json:"catCafe,omitempty"`
	ConfigDir        *ConfigDirSpec        `json:"configDir,omitempty"`
	Binary           BinarySpec            `json:"binary"`
	Runtime          RuntimeSpec           `json:"runtime"`
	Auth             *AuthManifest         `json:"auth,omitempty"`
	Library          *LibrarySpec          `json:"library,omitempty"`
	Accounts         *AccountsSpec         `json:"accounts,omitempty"`
	Usage            *UsageSpec            `json:"usage,omitempty"`
	CLIUpdate        *CLIUpdateSpec        `json:"cliUpdate,omitempty"`
	Hook             *HookSpec             `json:"hook,omitempty"`
	Service          *ServiceSpec          `json:"service,omitempty"`
	Speech           *SpeechSpec           `json:"speech,omitempty"`
	Host             *HostSpec             `json:"host,omitempty"`
	Skills           []string              `json:"skills,omitempty"`
	MCPServers       []BundledMCPManifest  `json:"mcpServers,omitempty"`
	Settings         []SettingFieldSpec    `json:"settings,omitempty"`
	Theme            *ThemeSpec            `json:"theme,omitempty"`
	UiSlots          []UISlotSpec          `json:"uiSlots,omitempty"`
	ContentProviders []ContentProviderSpec `json:"contentProviders,omitempty"`
}

// ThemeSpec requests optional presentation features from the host.
// A theme has a single theme.css entry and no executable hooks.
// Preserve topicParticipants and foldByBlock when copying older packages.
// These flags do not change how the host renders conversations.
type ThemeSpec struct {
	APIVersion        int  `json:"apiVersion"`
	Wallpaper         bool `json:"wallpaper,omitempty"`
	CompactNavigation bool `json:"compactNavigation,omitempty"`
	TopicParticipants bool `json:"topicParticipants,omitempty"`
	WorkbenchLabel    bool `json:"workbenchLabel,omitempty"`
	FoldByBlock       bool `json:"foldByBlock,omitempty"`
}

var themeAssetPath = regexp.MustCompile(`^assets/[a-zA-Z0-9_-][a-zA-Z0-9._-]*\.(woff2|png|webp|svg)$`)

const (
	DefaultSpeechMaxAudioBytes      int64 = 8 << 20
	DefaultSpeechMaxDurationSeconds       = 120
	maxSpeechAudioBytes             int64 = 32 << 20
	maxSpeechDurationSeconds              = 600
)

// SpeechSpec declares a local speech-to-text capability exposed by an extension service.
type SpeechSpec struct {
	MaxAudioBytes      int64 `json:"maxAudioBytes,omitempty"`
	MaxDurationSeconds int   `json:"maxDurationSeconds,omitempty"`
}

type UISlotSpec struct {
	Slot  string `json:"slot"`
	Entry string `json:"entry"`
	Title string `json:"title"`
}
type ContentProviderSpec struct {
	Extensions []string             `json:"extensions,omitempty"`
	Entry      string               `json:"entry"`
	Title      string               `json:"title"`
	SaveCopy   *ContentSaveCopySpec `json:"saveCopy,omitempty"`
}

// ContentSaveCopySpec declares optional "save revised copy to Works" capability for a content provider.
type ContentSaveCopySpec struct {
	Enabled    bool              `json:"enabled,omitempty"`
	Extensions []string          `json:"extensions,omitempty"`
	MimeTypes  map[string]string `json:"mimeTypes,omitempty"`
}

// BundledMCPManifest declares an MCP server contributed by an active plugin into the native library.
type BundledMCPManifest struct {
	Name           string            `json:"name"`
	Transport      string            `json:"transport,omitempty"` // "stdio" (default) | "http" | "sse"
	Command        string            `json:"command,omitempty"`
	Args           []string          `json:"args,omitempty"`
	Env            map[string]string `json:"env,omitempty"`
	URL            string            `json:"url,omitempty"`
	Headers        map[string]string `json:"headers,omitempty"`
	StartupTimeout int               `json:"startupTimeout,omitempty"`
	CallTimeout    int               `json:"callTimeout,omitempty"`
	RouteMode      string            `json:"routeMode,omitempty"` // "" (default) | "router" | "direct"
	Note           string            `json:"note,omitempty"`
}

type CatCafeSpec struct {
	Nickname    string `json:"nickname"`
	Breed       string `json:"breed,omitempty"`
	Avatar      string `json:"avatar,omitempty"` // relative path inside plugin dir, e.g. "assets/cat-avatar.jpg"
	AccentColor string `json:"accentColor,omitempty"`
}

type BinarySpec struct {
	Name             string         `json:"name"`
	Aliases          []string       `json:"aliases,omitempty"`
	ExtraDirs        OSPathListSpec `json:"extraDirs,omitempty"`
	SkipVersionProbe bool           `json:"skipVersionProbe,omitempty"`
}

type OSPathListSpec struct {
	Unix    []string `json:"unix,omitempty"`
	Windows []string `json:"windows,omitempty"`
}

type RuntimeSpec struct {
	Protocol            string     `json:"protocol,omitempty"`         // "acp" (default)
	SystemPromptMode    string     `json:"systemPromptMode,omitempty"` // "user_prepend" (default) | "native_snapshot" | "native_mutable"
	Binary              string     `json:"binary,omitempty"`           // optional override binary for running (e.g. "relay-acp")
	SiblingOfBinary     bool       `json:"siblingOfBinary,omitempty"`
	Args                []string   `json:"args,omitempty"`
	ACP                 *ACPConfig `json:"acp,omitempty"`
	SupportsSteer       bool       `json:"supportsSteer,omitempty"`
	FallbackModels      []string   `json:"fallbackModels,omitempty"`
	DefaultEffortLevels []string   `json:"defaultEffortLevels,omitempty"`
	DefaultEffort       string     `json:"defaultEffort,omitempty"`
}

type ACPConfig struct {
	Mode                      string            `json:"mode,omitempty"`
	ConfigOptions             map[string]string `json:"configOptions,omitempty"`
	ErrorTextPrefixes         []string          `json:"errorTextPrefixes,omitempty"`
	InitTimeoutSeconds        int               `json:"initTimeoutSeconds,omitempty"`
	RequireModelOptionSuccess bool              `json:"requireModelOptionSuccess,omitempty"`
}

type AuthManifest struct {
	Methods    []AuthMethodManifest `json:"methods,omitempty"`
	ManualHint string               `json:"manualHint,omitempty"`
	EnvVars    []string             `json:"envVars,omitempty"`
}

type AuthMethodManifest struct {
	ID            string   `json:"id"`
	Label         string   `json:"label"`
	Args          []string `json:"args"`
	ACPAuthMethod string   `json:"acpAuthMethod,omitempty"`
	Command       string   `json:"command,omitempty"`
}

type ConfigDirSpec struct {
	Env     string `json:"env,omitempty"`
	Unix    string `json:"unix,omitempty"`
	Windows string `json:"windows,omitempty"`
}

func (c ConfigDirSpec) IsEmpty() bool {
	return strings.TrimSpace(c.Env) == "" && strings.TrimSpace(c.Unix) == "" && strings.TrimSpace(c.Windows) == ""
}

// EffectiveLibraryConfigDir returns the configDir for library sync, falling back to the top-level Manifest.ConfigDir.
func (m Manifest) EffectiveLibraryConfigDir() ConfigDirSpec {
	if m.Library != nil && !m.Library.ConfigDir.IsEmpty() {
		return m.Library.ConfigDir
	}
	if m.ConfigDir != nil && !m.ConfigDir.IsEmpty() {
		return *m.ConfigDir
	}
	return ConfigDirSpec{}
}

// EffectiveAccountsConfigDir returns the configDir for account management, falling back to Manifest.ConfigDir then Library.ConfigDir.
func (m Manifest) EffectiveAccountsConfigDir() ConfigDirSpec {
	if m.Accounts != nil && !m.Accounts.ConfigDir.IsEmpty() {
		return m.Accounts.ConfigDir
	}
	if m.ConfigDir != nil && !m.ConfigDir.IsEmpty() {
		return *m.ConfigDir
	}
	if m.Library != nil && !m.Library.ConfigDir.IsEmpty() {
		return m.Library.ConfigDir
	}
	return ConfigDirSpec{}
}

type LibrarySpec struct {
	ConfigDir            ConfigDirSpec       `json:"configDir,omitempty"`
	Instructions         string              `json:"instructions,omitempty"`
	OverrideInstructions string              `json:"overrideInstructions,omitempty"`
	InstructionsJSON     string              `json:"instructionsJson,omitempty"`
	Frontmatter          string              `json:"frontmatter,omitempty"`
	SameAs               []string            `json:"sameAs,omitempty"`
	MCPPath              string              `json:"mcpPath,omitempty"`
	MCPPathOnEnv         string              `json:"mcpPathWhenEnv,omitempty"`
	MCPFormat            string              `json:"mcpFormat,omitempty"`
	MCPKeyPath           []string            `json:"mcpKeyPath,omitempty"`
	NativeLazyMCP        bool                `json:"nativeLazyMcp,omitempty"`
	SkillsDir            string              `json:"skillsDir,omitempty"`
	Project              *ProjectLibrarySpec `json:"project,omitempty"`
}

type ProjectLibrarySpec struct {
	Instructions []string `json:"instructions,omitempty"`
	MCPPath      string   `json:"mcpPath,omitempty"`
	MCPFormat    string   `json:"mcpFormat,omitempty"`
	MCPKeyPath   []string `json:"mcpKeyPath,omitempty"`
	SkillsDir    string   `json:"skillsDir,omitempty"`
}

type AccountsSpec struct {
	Kind                string        `json:"kind,omitempty"` // "account" | "byok"
	AcceptsAPIProviders bool          `json:"acceptsApiProviders,omitempty"`
	ProviderConfigHint  string        `json:"providerConfigHint,omitempty"`
	CanOAuthAdd         bool          `json:"canOAuthAdd,omitempty"`
	CanTokenAdd         bool          `json:"canTokenAdd,omitempty"`
	TokenLabel          string        `json:"tokenLabel,omitempty"`
	TokenPlaceholder    string        `json:"tokenPlaceholder,omitempty"`
	TokenHint           string        `json:"tokenHint,omitempty"`
	ManualAddHint       string        `json:"manualAddHint,omitempty"`
	SupportsQuota       bool          `json:"supportsQuota,omitempty"`
	SupportsAutoSwitch  bool          `json:"supportsAutoSwitch,omitempty"`
	ConfigDir           ConfigDirSpec `json:"configDir,omitempty"`
	ConfigDirEnv        string        `json:"configDirEnv,omitempty"`
	CredentialFile      string        `json:"credentialFile,omitempty"`
	TokenEnv            string        `json:"tokenEnv,omitempty"`
	TokenJSONField      string        `json:"tokenJsonField,omitempty"`
	StripEnv            []string      `json:"stripEnv,omitempty"`
	SymlinkHostItems    []string      `json:"symlinkHostItems,omitempty"`
	IsolateDefaultHome  bool          `json:"isolateDefaultHome,omitempty"`
}

type UsageSpec struct {
	Mode                string   `json:"mode,omitempty"` // "delegated" (default) | "direct"
	DelegatedNote       string   `json:"delegatedNote,omitempty"`
	InvalidateProviders []string `json:"invalidateProviders,omitempty"`
}

type CLIUpdateSpec struct {
	InstallHint     string               `json:"installHint,omitempty"`
	InstallURL      string               `json:"installUrl,omitempty"`
	InstallURLLabel string               `json:"installUrlLabel,omitempty"`
	InstallNote     string               `json:"installNote,omitempty"`
	NativeSource    string               `json:"nativeSource,omitempty"`
	InstallScript   *PluginInstallScript `json:"installScript,omitempty"`
	NPM             []string             `json:"npm,omitempty"`
	Brew            []string             `json:"brew,omitempty"`
	BrewCask        bool                 `json:"brewCask,omitempty"`
	WinGet          []string             `json:"winget,omitempty"`
	PyPI            string               `json:"pypi,omitempty"`
	Scripts         bool                 `json:"scripts,omitempty"`
	Target          bool                 `json:"target,omitempty"`
	SelfUpdate      *SelfUpdateMatchSpec `json:"selfUpdate,omitempty"`
}

type PluginInstallScript struct {
	Unix          string `json:"unix,omitempty"`
	Windows       string `json:"windows,omitempty"`
	Source        string `json:"source,omitempty"`
	EndsWithSetup bool   `json:"endsWithSetup,omitempty"`
}

type SelfUpdateMatchSpec struct {
	PathContains []string `json:"pathContains,omitempty"`
	Args         []string `json:"args,omitempty"`
}

// HookSpec configures an optional language-agnostic executable hook invoked via stdin/stdout JSON.
type HookSpec struct {
	Command        []string            `json:"command,omitempty"`
	CommandByOS    map[string][]string `json:"commandByOs,omitempty"`
	TimeoutSeconds int                 `json:"timeoutSeconds,omitempty"`
	Actions        []string            `json:"actions,omitempty"`
}

// CollectionManifest is an optional root index file (`clowder-plugins.json`) for multi-plugin repositories.
type CollectionManifest struct {
	SchemaVersion int                    `json:"schemaVersion,omitempty"`
	Name          string                 `json:"name,omitempty"`
	Description   string                 `json:"description,omitempty"`
	Plugins       []CollectionPluginItem `json:"plugins"`
}

type CollectionPluginItem struct {
	ID          string `json:"id"`
	Path        string `json:"path"`
	Name        string `json:"name,omitempty"`
	Description string `json:"description,omitempty"`
}

// ParseManifest reads and validates `clowder-plugin.json` from pluginDir.
func ParseManifest(pluginDir string) (Manifest, error) {
	p := filepath.Join(pluginDir, ManifestFileName)
	raw, err := os.ReadFile(p)
	if err != nil {
		return Manifest{}, err
	}
	var m Manifest
	if err := json.Unmarshal(raw, &m); err != nil {
		return Manifest{}, fmt.Errorf("解析 %s 失败: %w", ManifestFileName, err)
	}
	if err := m.Validate(); err != nil {
		return Manifest{}, err
	}
	return m, nil
}

// Validate normalizes and validates required Manifest fields and security constraints.
func (m *Manifest) Validate() error {
	if m.SchemaVersion == 0 {
		m.SchemaVersion = CurrentSchemaVer
	}
	if m.SchemaVersion != CurrentSchemaVer && m.SchemaVersion != ExtensionSchemaVer {
		return fmt.Errorf("不支持的插件 schemaVersion=%d（当前支持 %d 与 %d）", m.SchemaVersion, CurrentSchemaVer, ExtensionSchemaVer)
	}
	m.ID = strings.ToLower(strings.TrimSpace(m.ID))
	if !validPluginIDRe.MatchString(m.ID) {
		return fmt.Errorf("无效的插件 id %q（须为小写字母/数字开头，1-32 位 a-z/0-9/-/_）", m.ID)
	}
	m.Name = strings.TrimSpace(m.Name)
	if m.Name == "" {
		return fmt.Errorf("插件 %q 缺少 name", m.ID)
	}
	m.Version = strings.TrimSpace(m.Version)
	if m.Version == "" {
		m.Version = "0.0.0"
	}
	m.Kind = strings.ToLower(strings.TrimSpace(m.Kind))
	if err := m.validateCommonAssets(); err != nil {
		return err
	}
	if m.SchemaVersion == ExtensionSchemaVer {
		return m.validateExtension()
	}
	return m.validateCLIHarness()
}

func (m *Manifest) validateCommonAssets() error {
	if m.Theme != nil {
		if m.SchemaVersion != ExtensionSchemaVer || m.Kind != "extension" || m.Theme.APIVersion != 1 {
			return fmt.Errorf("插件 %q 需要 schemaVersion 2、kind extension 和 theme.apiVersion 1", m.ID)
		}
		if m.Hook != nil || m.Service != nil || m.Host != nil || len(m.Skills)+len(m.MCPServers)+len(m.UiSlots)+len(m.ContentProviders)+len(m.Settings) != 0 {
			return fmt.Errorf("主题插件 %q 不能同时声明其他扩展能力", m.ID)
		}
	}
	if m.Icon != "" {
		icon, err := sanitizeAssetRelPath(m.Icon)
		if err != nil {
			return fmt.Errorf("插件 %q icon 路径无效: %w", m.ID, err)
		}
		m.Icon = icon
	}
	if len(m.Skills) > 0 {
		skills, err := validateBundledSkillPaths(m.ID, m.Skills)
		if err != nil {
			return err
		}
		m.Skills = skills
	}
	if len(m.MCPServers) > 0 {
		servers, err := validateBundledMCPServers(m.ID, m.MCPServers)
		if err != nil {
			return err
		}
		m.MCPServers = servers
	}
	if len(m.Settings) > 0 {
		settings, err := validateSettingSpecs(m.ID, m.Settings)
		if err != nil {
			return err
		}
		m.Settings = settings
	}
	return nil
}

func (m *Manifest) validateExtension() error {
	if m.Kind != "extension" {
		return fmt.Errorf("插件 %q 的 schemaVersion=2 仅支持 kind extension", m.ID)
	}
	m.Color = strings.TrimSpace(m.Color)
	m.CatCafe, m.ConfigDir, m.Binary, m.Runtime = nil, nil, BinarySpec{}, RuntimeSpec{}
	m.Auth, m.Library, m.Accounts, m.Usage, m.CLIUpdate = nil, nil, nil, nil, nil
	if m.Service != nil {
		if err := validateServiceSpec(m.ID, m.Service); err != nil {
			return err
		}
	}
	if m.Speech != nil {
		if m.Service == nil {
			return fmt.Errorf("插件 %q 声明了 speech 但缺少 service", m.ID)
		}
		if m.Speech.MaxAudioBytes <= 0 {
			m.Speech.MaxAudioBytes = DefaultSpeechMaxAudioBytes
		} else if m.Speech.MaxAudioBytes > maxSpeechAudioBytes {
			return fmt.Errorf("插件 %q 的 speech.maxAudioBytes 超出上限", m.ID)
		}
		if m.Speech.MaxDurationSeconds <= 0 {
			m.Speech.MaxDurationSeconds = DefaultSpeechMaxDurationSeconds
		} else if m.Speech.MaxDurationSeconds > maxSpeechDurationSeconds {
			return fmt.Errorf("插件 %q 的 speech.maxDurationSeconds 超出上限", m.ID)
		}
	}
	if m.Host == nil {
		if !hasLifecycleHook(m.Hook) && !hasSettingsOrToggleHook(m.Hook) {
			m.Hook = nil
		}
	} else if err := validateHostSpec(m.ID, m.Host); err != nil {
		return err
	}
	return m.validateExtensionViews()
}

func (m *Manifest) validateExtensionViews() error {
	entries, slots, exts := map[string]bool{}, map[string]bool{}, map[string]bool{}
	for i := range m.UiSlots {
		s := &m.UiSlots[i]
		if (s.Slot != "composer_toolbar" && s.Slot != "sidebar_nav") || strings.TrimSpace(s.Title) == "" || path.Ext(s.Entry) != ".html" || slots[s.Slot] || entries[s.Entry] || !validViewPath(s.Entry) {
			return fmt.Errorf("插件 %q 的 uiSlots[%d] 无效或重复", m.ID, i)
		}
		slots[s.Slot], entries[s.Entry] = true, true
	}
	for i := range m.ContentProviders {
		p := &m.ContentProviders[i]
		if strings.TrimSpace(p.Title) == "" || path.Ext(p.Entry) != ".html" || entries[p.Entry] || len(p.Extensions) == 0 || !validViewPath(p.Entry) {
			return fmt.Errorf("插件 %q 的 contentProviders[%d] 无效或重复", m.ID, i)
		}
		entries[p.Entry] = true
		providerExts := make(map[string]bool, len(p.Extensions))
		for j, ext := range p.Extensions {
			ext = strings.ToLower(strings.TrimSpace(ext))
			if !validContentExtRe.MatchString(ext) || exts[ext] {
				return fmt.Errorf("插件 %q 的扩展名 %q 无效或重复", m.ID, ext)
			}
			p.Extensions[j] = ext
			exts[ext] = true
			providerExts[ext] = true
		}
		if p.SaveCopy != nil {
			if err := validateContentSaveCopy(m.ID, i, p.SaveCopy, providerExts); err != nil {
				return err
			}
		} else if providerExts[".docx"] {
			// Backward compatibility for legacy schemaVersion=2 manifests written before
			// declarative saveCopy existed: preserve only the legacy DOCX save-copy capability
			// without granting save-copy to other extensions or unrelated readers.
			p.SaveCopy = &ContentSaveCopySpec{
				Enabled:    true,
				Extensions: []string{".docx"},
				MimeTypes: map[string]string{
					".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
				},
			}
		}
	}
	return nil
}

func (m *Manifest) validateCLIHarness() error {
	if m.Service != nil || m.Speech != nil {
		return fmt.Errorf("插件 %q 仅 schemaVersion=2 的 extension 插件支持声明 service 或 speech", m.ID)
	}
	if m.Kind == "" {
		m.Kind = "cli-harness"
	}
	if m.Kind != "cli-harness" {
		return fmt.Errorf("插件 %q 使用了暂不支持的 kind %q（当前仅支持 cli-harness）", m.ID, m.Kind)
	}
	m.Binary.Name = strings.TrimSpace(m.Binary.Name)
	if m.Binary.Name == "" {
		return fmt.Errorf("插件 %q 缺少 binary.name", m.ID)
	}
	m.Runtime.Protocol = strings.ToLower(strings.TrimSpace(m.Runtime.Protocol))
	if m.Runtime.Protocol == "" {
		m.Runtime.Protocol = "acp"
	}
	if m.Runtime.Protocol != "acp" {
		return fmt.Errorf("插件 %q 使用了暂不支持的 runtime.protocol %q（当前支持 acp）", m.ID, m.Runtime.Protocol)
	}
	m.Runtime.SystemPromptMode = strings.ToLower(strings.TrimSpace(m.Runtime.SystemPromptMode))
	switch m.Runtime.SystemPromptMode {
	case "", "user_prepend", "native_snapshot", "native_mutable":
	default:
		return fmt.Errorf("插件 %q 使用了无效的 runtime.systemPromptMode %q（仅支持 user_prepend / native_snapshot / native_mutable）", m.ID, m.Runtime.SystemPromptMode)
	}
	if m.Runtime.ACP != nil && len(m.Runtime.ACP.ErrorTextPrefixes) > 0 {
		clean := make([]string, 0, len(m.Runtime.ACP.ErrorTextPrefixes))
		seen := make(map[string]bool, len(m.Runtime.ACP.ErrorTextPrefixes))
		for _, raw := range m.Runtime.ACP.ErrorTextPrefixes {
			p := strings.TrimSpace(raw)
			if p == "" {
				continue
			}
			if strings.ContainsAny(p, "\r\n") {
				return fmt.Errorf("插件 %q 的 runtime.acp.errorTextPrefixes 不可包含换行符", m.ID)
			}
			key := strings.ToLower(p)
			if !seen[key] {
				seen[key] = true
				clean = append(clean, p)
			}
		}
		m.Runtime.ACP.ErrorTextPrefixes = clean
	}
	if m.Library != nil {
		if kp, err := cleanMCPKeyPath(m.ID, "library.mcpKeyPath", m.Library.MCPKeyPath); err != nil {
			return err
		} else {
			m.Library.MCPKeyPath = kp
		}
		if m.Library.Project != nil {
			if kp, err := cleanMCPKeyPath(m.ID, "library.project.mcpKeyPath", m.Library.Project.MCPKeyPath); err != nil {
				return err
			} else {
				m.Library.Project.MCPKeyPath = kp
			}
		}
	}
	if m.CatCafe != nil && m.CatCafe.Avatar != "" {
		if _, err := sanitizeAssetRelPath(m.CatCafe.Avatar); err != nil {
			return fmt.Errorf("插件 %q catCafe.avatar 路径无效: %w", m.ID, err)
		}
	}
	return nil
}

func cleanMCPKeyPath(pluginID, field string, raw []string) ([]string, error) {
	if len(raw) == 0 {
		return nil, nil
	}
	out := make([]string, 0, len(raw))
	for _, seg := range raw {
		s := strings.TrimSpace(seg)
		if s == "" {
			return nil, fmt.Errorf("插件 %q 的 %s 包含空键名", pluginID, field)
		}
		out = append(out, s)
	}
	return out, nil
}
func validateContentSaveCopy(pluginID string, idx int, sc *ContentSaveCopySpec, providerExts map[string]bool) error {
	allowedExts := providerExts
	if len(sc.Extensions) > 0 {
		clean := make([]string, 0, len(sc.Extensions))
		subset := make(map[string]bool, len(sc.Extensions))
		for _, raw := range sc.Extensions {
			ext := strings.ToLower(strings.TrimSpace(raw))
			if !validContentExtRe.MatchString(ext) || !providerExts[ext] {
				return fmt.Errorf("插件 %q 的 contentProviders[%d].saveCopy.extensions 含未声明或无效扩展名 %q", pluginID, idx, raw)
			}
			if !subset[ext] {
				subset[ext] = true
				clean = append(clean, ext)
			}
		}
		sc.Extensions = clean
		allowedExts = subset
	}
	if len(sc.MimeTypes) > 0 {
		cleanMimes := make(map[string]string, len(sc.MimeTypes))
		for rawExt, rawMime := range sc.MimeTypes {
			ext := strings.ToLower(strings.TrimSpace(rawExt))
			mimeType := strings.ToLower(strings.TrimSpace(rawMime))
			if !validContentExtRe.MatchString(ext) || !allowedExts[ext] {
				return fmt.Errorf("插件 %q 的 contentProviders[%d].saveCopy.mimeTypes 含未允许扩展名 %q", pluginID, idx, rawExt)
			}
			if _, exists := cleanMimes[ext]; exists {
				return fmt.Errorf("插件 %q 的 contentProviders[%d].saveCopy.mimeTypes 含重复扩展名 %q", pluginID, idx, rawExt)
			}
			if !validContentMimeRe.MatchString(mimeType) {
				return fmt.Errorf("插件 %q 的 contentProviders[%d].saveCopy.mimeTypes[%q] MIME 类型无效", pluginID, idx, rawExt)
			}
			cleanMimes[ext] = mimeType
		}
		sc.MimeTypes = cleanMimes
	}
	return nil
}

func validViewPath(rel string) bool {
	return fs.ValidPath(rel) && filepath.IsLocal(rel) && !strings.ContainsAny(rel, "\\:?#") &&
		strings.IndexFunc(rel, func(r rune) bool { return r < 0x20 || r == 0x7f }) < 0 && !strings.HasSuffix(rel, ".") && !strings.HasSuffix(rel, " ") && !strings.Contains(rel, "./") && !strings.Contains(rel, " /")
}

// sanitizeAssetRelPath validates a URL-style relative asset path inside a plugin directory
// using the slash-based `path` package to prevent directory traversal.
func sanitizeAssetRelPath(rel string) (string, error) {
	rel = strings.TrimSpace(strings.ReplaceAll(rel, `\`, "/"))
	if rel == "" {
		return "", errors.New("empty asset path")
	}
	if strings.HasPrefix(rel, "/") || strings.Contains(rel, ":") {
		return "", errors.New("asset path must be relative")
	}
	cleaned := path.Clean(rel)
	if cleaned == "" || cleaned == "." || strings.HasPrefix(cleaned, "..") {
		return "", errors.New("asset path escapes plugin directory")
	}
	// Restrict served static assets to assets/ or top-level image files (never serve hook scripts/manifest).
	ext := strings.ToLower(path.Ext(cleaned))
	switch ext {
	case ".png", ".jpg", ".jpeg", ".webp", ".svg", ".gif", ".ico":
	default:
		return "", fmt.Errorf("unsupported asset extension %q", ext)
	}
	return cleaned, nil
}

// resolveAssetFile maps a validated relative asset URL path to an absolute OS path inside pluginDir.
// Only legacy CLI assets may look up "icon.png" under assets/ first.
func resolveAssetFile(pluginDir, rel string, allowAssetsFallback bool) (string, error) {
	cleaned, err := sanitizeAssetRelPath(rel)
	if err != nil {
		return "", err
	}
	absRoot, err := filepath.Abs(pluginDir)
	if err != nil {
		return "", err
	}
	candidates := []string{cleaned}
	if allowAssetsFallback && !strings.HasPrefix(cleaned, "assets/") {
		candidates = []string{path.Join("assets", cleaned), cleaned}
	}
	for _, cand := range candidates {
		realTarget, err := procutil.ResolveWithinRoot(absRoot, cand, procutil.ResolveRootOptions{RequireExisting: true})
		if err != nil {
			if errors.Is(err, os.ErrNotExist) {
				continue
			}
			if errors.Is(err, procutil.ErrPathOutsideRoot) {
				return "", errors.New("asset symlink escapes plugin directory")
			}
			return "", errors.New("asset path escapes plugin directory")
		}
		if st, err := os.Stat(realTarget); err == nil && !st.IsDir() {
			return realTarget, nil
		}
	}
	return "", os.ErrNotExist
}

// resolveConfigDir expands a ConfigDirSpec to a host OS directory path.
func resolveConfigDir(spec ConfigDirSpec) string {
	if env := strings.TrimSpace(spec.Env); env != "" {
		if v := strings.TrimSpace(os.Getenv(env)); v != "" {
			return v
		}
	}
	raw := spec.Unix
	if goruntime.GOOS == "windows" && strings.TrimSpace(spec.Windows) != "" {
		raw = spec.Windows
	}
	return expandOSPath(raw)
}

func expandOSPath(raw string) string {
	s := strings.TrimSpace(raw)
	if s == "" {
		return ""
	}
	home, _ := os.UserHomeDir()
	if s == "~" {
		return home
	}
	if strings.HasPrefix(s, "~/") || strings.HasPrefix(s, `~\`) {
		if home == "" {
			return ""
		}
		return filepath.Join(home, filepath.FromSlash(s[2:]))
	}
	// Expand Windows-style %VAR% placeholders cross-platform safely.
	if strings.Contains(s, "%") {
		repl := func(token, envName, fallback string) {
			if !strings.Contains(s, token) {
				return
			}
			val := strings.TrimSpace(os.Getenv(envName))
			if val == "" {
				val = fallback
			}
			s = strings.ReplaceAll(s, token, val)
		}
		repl("%APPDATA%", "APPDATA", filepath.Join(home, "AppData", "Roaming"))
		repl("%LOCALAPPDATA%", "LOCALAPPDATA", filepath.Join(home, "AppData", "Local"))
		repl("%ProgramFiles%", "ProgramFiles", `C:\Program Files`)
		repl("%USERPROFILE%", "USERPROFILE", home)
		repl("%HOME%", "HOME", home)
	}
	return filepath.Clean(filepath.FromSlash(s))
}

func (h *HookSpec) SupportsAction(action string) bool {
	if h == nil || len(h.resolveCommand("")) == 0 {
		return false
	}
	want := strings.ToLower(strings.TrimSpace(action))
	if want == "" {
		return false
	}
	for _, a := range h.Actions {
		if strings.ToLower(strings.TrimSpace(a)) == want {
			return true
		}
	}
	return false
}
