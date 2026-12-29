package runtime

import (
	"context"
	"strings"
	"sync"
)

type SystemPromptMode string

const (
	SystemPromptNativeMutable  SystemPromptMode = "native_mutable"
	SystemPromptNativeSnapshot SystemPromptMode = "native_snapshot"
	SystemPromptUserPrepend    SystemPromptMode = "user_prepend"
)

// AdapterSpec is the single source of truth for a CLI harness (built-in or plugin):
// runtime Runner registration, local availability detection, live model probing,
// starter agent seeding, and frontend harness metadata all derive from it.
type AdapterSpec struct {
	SystemPromptMode    SystemPromptMode
	ID                  string
	Label               string
	Binary              string
	Color               string
	IconURL             string
	Source              string // "" | "builtin" | "plugin"
	PluginID            string
	PluginVersion       string
	SupportsSteer       bool
	SkipVersionProbe    bool
	FallbackModels      []string
	DefaultEffortLevels []string
	DefaultEffort       string

	// ResolveBinary overrides default exec.LookPath(Binary) discovery when a CLI
	// has non-standard installation locations (e.g. npx cache for DeepSeek DSH).
	ResolveBinary func() (path string, ok bool)

	// ProbeModels optionally queries live available models and reasoning efforts.
	ProbeModels func(ctx context.Context, binPath string) (probedModelsResult, bool)

	// Auth optionally defines local sign-in status checking and interactive CLI login methods.
	Auth *AuthSpec

	// NewRunner constructs the Runner registered in NewDefaultRegistry.
	NewRunner func() Runner
}

var (
	pluginSpecsMu sync.RWMutex
	pluginSpecs   []AdapterSpec
)

// RegisterPluginSpecs replaces the active set of externally loaded plugin CLI harness specs.
// Any plugin ID colliding with a built-in spec ID is ignored so built-ins cannot be shadowed.
func RegisterPluginSpecs(specs []AdapterSpec) {
	builtins := map[string]bool{}
	for _, b := range BuiltinSpecs() {
		builtins[strings.ToLower(strings.TrimSpace(b.ID))] = true
	}
	seen := map[string]bool{}
	cleaned := make([]AdapterSpec, 0, len(specs))
	for _, sp := range specs {
		id := strings.ToLower(strings.TrimSpace(sp.ID))
		if id == "" || builtins[id] || seen[id] {
			continue
		}
		seen[id] = true
		sp.ID = id
		if sp.Source == "" {
			sp.Source = "plugin"
		}
		if sp.PluginID == "" {
			sp.PluginID = id
		}
		cleaned = append(cleaned, sp)
	}
	pluginSpecsMu.Lock()
	pluginSpecs = cleaned
	pluginSpecsMu.Unlock()
}

// PluginSpecs returns a snapshot of currently registered external plugin CLI harness specs.
func PluginSpecs() []AdapterSpec {
	pluginSpecsMu.RLock()
	defer pluginSpecsMu.RUnlock()
	if len(pluginSpecs) == 0 {
		return nil
	}
	out := make([]AdapterSpec, len(pluginSpecs))
	copy(out, pluginSpecs)
	return out
}

// AllSpecs returns all built-in CLI harness specs followed by active plugin harness specs.
func AllSpecs() []AdapterSpec {
	builtins := BuiltinSpecs()
	plugins := PluginSpecs()
	if len(plugins) == 0 {
		return builtins
	}
	out := make([]AdapterSpec, 0, len(builtins)+len(plugins))
	out = append(out, builtins...)
	out = append(out, plugins...)
	return out
}

// FindSpec looks up a CLI harness spec by ID across both built-in and plugin registries.
func FindSpec(id string) (AdapterSpec, bool) {
	want := strings.ToLower(strings.TrimSpace(id))
	if want == "" {
		return AdapterSpec{}, false
	}
	for _, sp := range AllSpecs() {
		if sp.ID == want {
			return sp, true
		}
	}
	return AdapterSpec{}, false
}

// AdapterSupportsSteer reports whether a CLI adapter (built-in or plugin) supports native
// mid-turn Steer() injection without interrupting the active turn.
func AdapterSupportsSteer(adapterID string) bool {
	if spec, ok := FindSpec(adapterID); ok {
		return spec.SupportsSteer
	}
	return false
}

// BuiltinSpecs returns all supported built-in CLI harness specs in display order.
func BuiltinSpecs() []AdapterSpec {
	specs := make([]AdapterSpec, 0, 10)
	specs = append(specs, builtinPrimaryAdapterSpecs()...)
	specs = append(specs, builtinSecondaryAdapterSpecs()...)
	specs = append(specs, builtinAdditionalAdapterSpecs()...)
	return specs
}

func builtinPrimaryAdapterSpecs() []AdapterSpec {
	return []AdapterSpec{
		{
			ID:                  "claude",
			SystemPromptMode:    SystemPromptNativeSnapshot,
			Label:               "Claude Code",
			Binary:              "claude",
			Color:               "#D97757",
			SupportsSteer:       true,
			FallbackModels:      []string{"claude-opus-4-6", "claude-sonnet-4-6", "claude-haiku-4-5"},
			DefaultEffortLevels: []string{"low", "medium", "high", "xhigh", "max"},
			ProbeModels:         probeClaudeModels,
			Auth: &AuthSpec{
				Methods: []AuthMethodSpec{
					{ID: "oauth", Label: "浏览器登录", Args: []string{"auth", "login"}},
				},
				CheckAuth: checkClaudeAuth,
			},
			NewRunner: func() Runner { return &ClaudeRunner{} },
		},
		{
			ID:                  "codex",
			SystemPromptMode:    SystemPromptNativeMutable,
			Label:               "Codex",
			Binary:              "codex",
			Color:               "#171715",
			SupportsSteer:       true,
			FallbackModels:      []string{"gpt-5.3-codex", "o3-pro", "o4-mini"},
			DefaultEffortLevels: []string{"low", "medium", "high", "xhigh"},
			ResolveBinary:       resolveCodexBinaryPath,
			ProbeModels:         probeCodexModels,
			Auth: &AuthSpec{
				Methods: []AuthMethodSpec{
					{ID: "oauth", Label: "浏览器登录", Args: []string{"login"}},
					{ID: "device", Label: "设备码登录", Args: []string{"login", "--device-auth"}},
				},
				CheckAuth: checkCodexAuth,
			},
			NewRunner: func() Runner { return &CodexRunner{} },
		},
		{
			ID:                  "antigravity",
			SystemPromptMode:    SystemPromptNativeSnapshot,
			SupportsSteer:       true,
			Label:               "Antigravity",
			Binary:              "agy",
			Color:               "#3186FF",
			FallbackModels:      []string{"gemini-2.5-pro", "claude-opus-4-6"},
			DefaultEffortLevels: []string{"none", "low", "medium", "high", "xhigh", "max"},
			ProbeModels:         probeAntigravityModels,
			Auth: &AuthSpec{
				Methods: []AuthMethodSpec{
					{ID: "oauth", Label: "浏览器登录", Args: []string{"login"}},
					{ID: "manual", Label: "手动授权码", Args: []string{"login", "--no-browser"}},
				},
				CheckAuth: checkAntigravityAuth,
			},
			NewRunner: func() Runner { return &AntigravityRunner{} },
		},
	}
}

func builtinSecondaryAdapterSpecs() []AdapterSpec {
	return []AdapterSpec{
		{
			ID:                  "pi",
			SystemPromptMode:    SystemPromptNativeMutable,
			Label:               "Pi",
			Binary:              "pi",
			Color:               "#10B981",
			SupportsSteer:       true,
			FallbackModels:      []string{},
			DefaultEffortLevels: []string{"off", "minimal", "low", "medium", "high", "xhigh", "max"},
			ProbeModels:         probePiModels,
			Auth: &AuthSpec{
				ManualHint: "请在终端运行 pi auth login <provider> 登录对应模型提供商",
				CheckAuth:  checkPiAuth,
			},
			NewRunner: func() Runner { return &PiRunner{} },
		},
		{
			ID:               "kimi",
			SystemPromptMode: SystemPromptUserPrepend,
			Label:            "Kimi Code",
			Binary:           "kimi",
			Color:            "#6B6F9E",
			FallbackModels:   []string{"kimi-k2-thinking", "kimi-k2-0905-preview"},
			ProbeModels:      probeKimiModels,
			Auth: &AuthSpec{
				Methods: []AuthMethodSpec{
					{ID: "mainland-cn", Label: "国内区 (kimi.com)", Args: []string{"login", "--region", "mainland-cn"}},
					{ID: "global", Label: "国际区 (kimi.ai)", Args: []string{"login", "--region", "global"}},
				},
				CheckAuth: checkKimiAuth,
			},
			NewRunner: func() Runner { return &KimiRunner{} },
		},
		{
			ID:               "opencode",
			SystemPromptMode: SystemPromptUserPrepend,
			SupportsSteer:    true,
			Label:            "OpenCode",
			Binary:           "opencode",
			Color:            "#C8A951",
			SkipVersionProbe: true, // LL-055: some opencode builds boot full agent on --version and ignore SIGTERM
			FallbackModels:   []string{"anthropic/claude-sonnet-4-6", "openai/gpt-5.3-codex"},
			ProbeModels:      probeOpenCodeModels,
			Auth: &AuthSpec{
				Methods: []AuthMethodSpec{
					{ID: "oauth", Label: "浏览器登录", Args: []string{"auth", "login"}},
				},
				CheckAuth: checkOpenCodeAuth,
			},
			NewRunner: func() Runner { return &OpenCodeRunner{} },
		},
		{
			ID:               "deepseek",
			SystemPromptMode: SystemPromptUserPrepend,
			SupportsSteer:    true,
			Label:            "DeepSeek (DSH)",
			Binary:           "dsh",
			Color:            "#4D6BFE",
			FallbackModels:   []string{"deepseek-reasoner", "deepseek-chat"},
			ResolveBinary:    resolveDSHBinaryPath,
			ProbeModels:      probeDSHModels,
			Auth: &AuthSpec{
				ManualHint: "可使用本机模型、API 服务商或 DeepSeek 桌面账号",
				CheckAuth:  checkDeepSeekAuth,
			},
			NewRunner: func() Runner { return &DeepSeekRunner{} },
		},
	}
}

func builtinAdditionalAdapterSpecs() []AdapterSpec {
	return []AdapterSpec{
		{
			ID:                  "grok",
			SystemPromptMode:    SystemPromptUserPrepend,
			Label:               "Grok",
			Binary:              "grok",
			Color:               "#171715",
			FallbackModels:      []string{"grok-4.6", "grok-4.5"},
			DefaultEffortLevels: []string{"low", "medium", "high", "xhigh"},
			DefaultEffort:       "high",
			ProbeModels:         probeGrokModels,
			Auth: &AuthSpec{
				Methods: []AuthMethodSpec{
					{ID: "oauth", Label: "浏览器登录", Args: []string{"login", "--oauth"}},
					{ID: "device", Label: "设备码登录", Args: []string{"login", "--device-code"}},
				},
				CheckAuth: checkGrokAuth,
			},
			NewRunner: func() Runner { return &GrokRunner{} },
		},
		{
			ID:               "devin",
			SystemPromptMode: SystemPromptUserPrepend,
			Label:            "Devin",
			Binary:           "devin",
			Color:            "#21C19A",
			SupportsSteer:    true,
			FallbackModels:   []string{"adaptive", "swe-2.1", "swe-2"},
			ProbeModels:      probeDevinModels,
			Auth: &AuthSpec{
				Methods: []AuthMethodSpec{
					{
						ID:            "oauth",
						Label:         "浏览器登录",
						Command:       "devin auth login",
						Args:          []string{"acp", "--agent-type", "lister", "--process-model", "in-process"},
						ACPAuthMethod: "devin-browser",
					},
				},
				CheckAuth: checkDevinAuth,
			},
			NewRunner: func() Runner { return &DevinRunner{} },
		},
		{
			ID:               "gemini",
			SystemPromptMode: SystemPromptUserPrepend,
			Label:            "Gemini CLI",
			Binary:           "gemini",
			Color:            "#3186FF",
			FallbackModels:   []string{"auto", "gemini-2.5-pro", "gemini-2.5-flash", "gemini-2.5-flash-lite"},
			ProbeModels:      probeGeminiModels,
			Auth: &AuthSpec{
				Methods: []AuthMethodSpec{
					{
						ID:            "oauth",
						Label:         "Google 浏览器登录",
						Command:       "gemini",
						Args:          []string{"--acp"},
						ACPAuthMethod: "oauth-personal",
					},
				},
				ManualHint: "也可在终端运行 gemini 完成 Google 账号登录，或配置 GEMINI_API_KEY",
				CheckAuth:  checkGeminiAuth,
			},
			NewRunner: func() Runner { return &GeminiRunner{} },
		},
		{
			ID:                  "copilot",
			SystemPromptMode:    SystemPromptUserPrepend,
			SupportsSteer:       true,
			Label:               "Copilot",
			Binary:              "copilot",
			Color:               "#24292F",
			FallbackModels:      []string{"claude-sonnet-4.6", "gpt-5.3-codex", "gemini-2.5-pro"},
			DefaultEffortLevels: []string{"none", "minimal", "low", "medium", "high", "xhigh", "max"},
			ProbeModels:         probeCopilotModels,
			Auth: &AuthSpec{
				Methods: []AuthMethodSpec{
					{ID: "oauth", Label: "浏览器登录", Args: []string{"login", "--web-flow"}},
					{ID: "device", Label: "设备码登录", Args: []string{"login", "--device-code"}},
				},
				CheckAuth: checkCopilotAuth,
			},
			NewRunner: func() Runner { return &CopilotRunner{} },
		},
		{
			ID:               "cursor",
			SystemPromptMode: SystemPromptUserPrepend,
			Label:            "Cursor",
			Binary:           "cursor-agent",
			Color:            "#171715",
			FallbackModels:   []string{"auto", "claude-4.5-sonnet", "gpt-5.3-codex"},
			ResolveBinary:    resolveCursorBinaryPath,
			ProbeModels:      probeCursorModels,
			Auth: &AuthSpec{
				Methods: []AuthMethodSpec{
					{ID: "oauth", Label: "浏览器登录", Args: []string{"login"}},
				},
				CheckAuth: checkCursorAuth,
			},
			NewRunner: func() Runner { return &CursorRunner{} },
		},
		{
			ID:               "qwen",
			SystemPromptMode: SystemPromptUserPrepend,
			Label:            "Qwen Code",
			Binary:           "qwen",
			Color:            "#6336E7",
			FallbackModels:   []string{"qwen3-coder-plus", "qwen3-max"},
			ProbeModels:      probeQwenModels,
			Auth: &AuthSpec{
				ManualHint: "请在终端运行 qwen 后执行 /auth 登录，或在「设置 → 账号」添加 DashScope / OpenAI API Key",
				CheckAuth:  checkQwenAuth,
			},
			NewRunner: func() Runner { return &QwenRunner{} },
		},
		{
			ID:                  "codebuddy",
			SystemPromptMode:    SystemPromptUserPrepend,
			Label:               "CodeBuddy",
			Binary:              "codebuddy",
			Color:               "#2EA99D",
			FallbackModels:      []string{"default-model", "deep-model", "balanced-model"},
			DefaultEffortLevels: []string{"minimal", "low", "medium", "high", "xhigh", "max"},
			ProbeModels:         probeCodeBuddyModels,
			Auth: &AuthSpec{
				Methods: []AuthMethodSpec{
					{
						ID:            "internal",
						Label:         "微信登录 (国内版)",
						Command:       "codebuddy",
						Args:          []string{"--acp"},
						ACPAuthMethod: "internal",
					},
					{
						ID:            "external",
						Label:         "Google / GitHub 登录 (国际版)",
						Command:       "codebuddy",
						Args:          []string{"--acp"},
						ACPAuthMethod: "external",
					},
				},
				CheckAuth: checkCodeBuddyAuth,
			},
			NewRunner: func() Runner { return &CodeBuddyRunner{} },
		},
		{
			ID:                  "trae",
			SystemPromptMode:    SystemPromptUserPrepend,
			SupportsSteer:       true,
			Label:               "TRAE CLI",
			Binary:              "traecli",
			Color:               "#16A34A",
			FallbackModels:      []string{"glm-5.4", "gpt-5.4", "claude-sonnet-4-6"},
			DefaultEffortLevels: []string{"low", "medium", "high", "xhigh"},
			ResolveBinary:       resolveTraeBinaryPath,
			ProbeModels:         probeTraeModels,
			Auth: &AuthSpec{
				Methods: []AuthMethodSpec{
					{ID: "personal", Label: "个人账号登录", Args: []string{"login", "--personal"}},
					{ID: "enterprise", Label: "企业 SSO 登录", Args: []string{"login", "--enterprise"}},
					{ID: "from-app", Label: "复用 TRAE 客户端登录", Args: []string{"login", "--from-app"}},
				},
				CheckAuth: checkTraeAuth,
			},
			NewRunner: func() Runner { return &TraeRunner{} },
		},
		{
			ID:                  "codearts",
			SystemPromptMode:    SystemPromptUserPrepend,
			Label:               "CodeArts",
			Binary:              "codearts",
			Color:               "#1677FF",
			IconURL:             "/avatars/brands/codearts.png",
			FallbackModels:      []string{"huaweicloud-maas/GLM-5.2", "huaweicloud-maas/deepseek-v4.1-flash", "huaweicloud-maas/kimi-k3"},
			DefaultEffortLevels: []string{"low", "medium", "high", "max"},
			ResolveBinary:       resolveCodeArtsBinaryPath,
			ProbeModels:         probeCodeArtsModels,
			Auth: &AuthSpec{
				Methods: []AuthMethodSpec{
					{ID: "oauth", Label: "华为云浏览器登录", Args: []string{"auth", "login"}},
				},
				ManualHint: "运行 codearts auth login 登录华为云，或在「API 服务商」勾选同步外部模型到 CodeArts。",
				CheckAuth:  checkCodeArtsAuth,
			},
			NewRunner: func() Runner { return &CodeArtsRunner{} },
		},
	}
}
