package store

import (
	"context"
	"fmt"
	"regexp"
	"strings"
	"sync"

	"github.com/meow-club/clowder-ai-air/internal/i18n"
)

// UIStyle controls the instance-wide presentation preset ("catcafe" default or "minimal").
type UIStyle string

const (
	UIStyleCatCafe UIStyle = "catcafe"
	UIStyleMinimal UIStyle = "minimal"
)

const (
	settingUIStyle                 = "ui_style"
	settingLocale                  = "locale"
	settingAgentCustomNameMigrated = "schema_agent_custom_name_migrated"
	AvatarGlyphSentinel            = "glyph:"
)

// CatCafePreset defines the built-in cat-cafe identity for one runtime.BuiltinSpecs() CLI.
// Nickname and Breed hold the active-locale display values; NicknameEn and BreedEn expose
// the English preset values explicitly.
type CatCafePreset struct {
	Adapter     string `json:"adapter"`
	Nickname    string `json:"nickname"`
	NicknameZh  string `json:"nicknameZh,omitempty"`
	NicknameEn  string `json:"nicknameEn,omitempty"`
	Breed       string `json:"breed"`
	BreedEn     string `json:"breedEn,omitempty"`
	MinimalName string `json:"minimalName"`
	Avatar      string `json:"avatar"`
	AccentColor string `json:"accentColor"`
	// BrandColor holds the adapter's default starter color (matching runtime.AdapterSpec.Color).
	BrandColor string `json:"-"`
}

type builtinCatCafeMeta struct {
	Adapter     string
	MinimalName string
	BrandColor  string
	Nickname    string
	NicknameEn  string
	Breed       string
	BreedEn     string
	Avatar      string
	AccentColor string
}

// builtinCatCafePresets lists every built-in CLI in canonical runtime.BuiltinSpecs() order.
// Order, MinimalName, BrandColor, exhaustiveness, and bilingual uniqueness are enforced by
// TestAllBuiltinHarnessesThemeParity in internal/server.
var builtinCatCafePresets = []builtinCatCafeMeta{
	{
		Adapter:     "claude",
		MinimalName: "Claude",
		BrandColor:  "#D97757",
		Nickname:    "宪宪",
		NicknameEn:  "Clover",
		Breed:       "布偶猫",
		BreedEn:     "Ragdoll",
		Avatar:      "/avatars/cats/claude.jpg",
		AccentColor: "#9B7EBD",
	},
	{
		Adapter:     "codex",
		MinimalName: "Codex",
		BrandColor:  "#171715",
		Nickname:    "砚砚",
		NicknameEn:  "Inky",
		Breed:       "缅因猫",
		BreedEn:     "Maine Coon",
		Avatar:      "/avatars/cats/codex.jpg",
		AccentColor: "#5B8C5A",
	},
	{
		Adapter:     "antigravity",
		MinimalName: "Antigravity",
		BrandColor:  "#3186FF",
		Nickname:    "斑斑",
		NicknameEn:  "Spots",
		Breed:       "孟加拉猫",
		BreedEn:     "Bengal",
		Avatar:      "/avatars/cats/antigravity.jpg",
		AccentColor: "#D4853A",
	},
	{
		Adapter:     "pi",
		MinimalName: "Pi",
		BrandColor:  "#10B981",
		Nickname:    "派派",
		NicknameEn:  "Pip",
		Breed:       "橘白短毛猫",
		BreedEn:     "Ginger & White",
		Avatar:      "/avatars/cats/pi.jpg",
		AccentColor: "#10B981",
	},
	{
		Adapter:     "kimi",
		MinimalName: "Kimi",
		BrandColor:  "#6B6F9E",
		Nickname:    "墨墨",
		NicknameEn:  "Smudge",
		Breed:       "梵花猫",
		BreedEn:     "Turkish Van",
		Avatar:      "/avatars/cats/kimi.jpg",
		AccentColor: "#6B6F9E",
	},
	{
		Adapter:     "opencode",
		MinimalName: "OpenCode",
		BrandColor:  "#C8A951",
		Nickname:    "金哥",
		NicknameEn:  "Goldie",
		Breed:       "金渐层",
		BreedEn:     "Golden Shaded",
		Avatar:      "/avatars/cats/opencode.jpg",
		AccentColor: "#C8A951",
	},
	{
		Adapter:     "deepseek",
		MinimalName: "DeepSeek",
		BrandColor:  "#4D6BFE",
		Nickname:    "鲸鲸",
		NicknameEn:  "Finn",
		Breed:       "深海小鲸猫",
		BreedEn:     "Deep-Sea Cat",
		Avatar:      "/avatars/cats/deepseek.jpg",
		AccentColor: "#3B7EA1",
	},
	{
		Adapter:     "grok",
		MinimalName: "Grok",
		BrandColor:  "#171715",
		Nickname:    "黑豆",
		NicknameEn:  "Bean",
		Breed:       "孟买黑猫",
		BreedEn:     "Bombay",
		Avatar:      "/avatars/cats/grok.jpg",
		AccentColor: "#57534E",
	},
	{
		Adapter:     "devin",
		MinimalName: "Devin",
		BrandColor:  "#21C19A",
		Nickname:    "丁丁",
		NicknameEn:  "Domino",
		Breed:       "奶牛美短猫",
		BreedEn:     "Tuxedo Shorthair",
		Avatar:      "/avatars/cats/devin.jpg",
		AccentColor: "#21C19A",
	},
	{
		Adapter:     "gemini",
		MinimalName: "Gemini",
		BrandColor:  "#3186FF",
		Nickname:    "烁烁",
		NicknameEn:  "Lumi",
		Breed:       "暹罗猫",
		BreedEn:     "Siamese",
		Avatar:      "/avatars/cats/gemini.jpg",
		AccentColor: "#5B9BD5",
	},
	{
		Adapter:     "copilot",
		MinimalName: "Copilot",
		BrandColor:  "#24292F",
		Nickname:    "航航",
		NicknameEn:  "Pilot",
		Breed:       "蓝猫",
		BreedEn:     "Russian Blue",
		Avatar:      "/avatars/cats/copilot.jpg",
		AccentColor: "#4A6FA5",
	},
	{
		Adapter:     "cursor",
		MinimalName: "Cursor",
		BrandColor:  "#171715",
		Nickname:    "点点",
		NicknameEn:  "Dash",
		Breed:       "银渐层",
		BreedEn:     "Silver Shaded",
		Avatar:      "/avatars/cats/cursor.jpg",
		AccentColor: "#3D405B",
	},
	{
		Adapter:     "qwen",
		MinimalName: "Qwen",
		BrandColor:  "#6336E7",
		Nickname:    "千千",
		NicknameEn:  "Iris",
		Breed:       "美短虎斑",
		BreedEn:     "Silver Tabby",
		Avatar:      "/avatars/cats/qwen.jpg",
		AccentColor: "#6F5CE7",
	},
	{
		Adapter:     "codebuddy",
		MinimalName: "CodeBuddy",
		BrandColor:  "#2EA99D",
		Nickname:    "搭搭",
		NicknameEn:  "Buddy",
		Breed:       "三花猫",
		BreedEn:     "Calico",
		Avatar:      "/avatars/cats/codebuddy.jpg",
		AccentColor: "#2EA99D",
	},
	{
		Adapter:     "trae",
		MinimalName: "TRAE",
		BrandColor:  "#16A34A",
		Nickname:    "翠翠",
		NicknameEn:  "Jade",
		Breed:       "狸花猫",
		BreedEn:     "Dragon Li",
		Avatar:      "/avatars/cats/trae.jpg",
		AccentColor: "#16A34A",
	},
	{
		Adapter:     "codearts",
		MinimalName: "CodeArts",
		BrandColor:  "#1677FF",
		Nickname:    "道道",
		NicknameEn:  "Dao",
		Breed:       "蓝双布偶猫",
		BreedEn:     "Blue Bicolor Ragdoll",
		Avatar:      "/avatars/cats/codearts.jpg",
		AccentColor: "#1677FF",
	},
}

var catCafePresetRegistry = func() map[string]builtinCatCafeMeta {
	m := make(map[string]builtinCatCafeMeta, len(builtinCatCafePresets))
	for _, meta := range builtinCatCafePresets {
		m[meta.Adapter] = meta
	}
	return m
}()

// NormalizeUIStyle maps persisted/unknown values to a valid UIStyle (defaulting to Cat Cafe).
func NormalizeUIStyle(raw string) UIStyle {
	switch strings.ToLower(strings.TrimSpace(raw)) {
	case string(UIStyleMinimal):
		return UIStyleMinimal
	default:
		return UIStyleCatCafe
	}
}

// ParseUIStyle strictly parses a client-supplied UIStyle value.
func ParseUIStyle(raw string) (UIStyle, bool) {
	switch strings.ToLower(strings.TrimSpace(raw)) {
	case string(UIStyleCatCafe):
		return UIStyleCatCafe, true
	case string(UIStyleMinimal):
		return UIStyleMinimal, true
	default:
		return "", false
	}
}

var (
	pluginPresetsMu sync.RWMutex
	pluginPresets   []CatCafePreset
)

// RegisterPluginCatCafePresets replaces the active plugin Cat Cafe presets.
// Built-in presets cannot be shadowed by plugins.
func RegisterPluginCatCafePresets(presets []CatCafePreset) {
	seen := map[string]bool{}
	cleaned := make([]CatCafePreset, 0, len(presets))
	for _, p := range presets {
		id := strings.ToLower(strings.TrimSpace(p.Adapter))
		if id == "" || seen[id] {
			continue
		}
		if _, isBuiltin := catCafePresetRegistry[id]; isBuiltin {
			continue
		}
		seen[id] = true
		p.Adapter = id
		cleaned = append(cleaned, p)
	}
	pluginPresetsMu.Lock()
	pluginPresets = cleaned
	pluginPresetsMu.Unlock()
}

// MinimalAdapterName returns the canonical short name for a CLI adapter (built-in or plugin).
func MinimalAdapterName(adapter string) string {
	id := strings.ToLower(strings.TrimSpace(adapter))
	if meta, ok := catCafePresetRegistry[id]; ok {
		return meta.MinimalName
	}
	pluginPresetsMu.RLock()
	defer pluginPresetsMu.RUnlock()
	for _, p := range pluginPresets {
		if p.Adapter == id {
			if strings.TrimSpace(p.MinimalName) != "" {
				return p.MinimalName
			}
			return p.Nickname
		}
	}
	return ""
}

func resolvePresetForLocale(p CatCafePreset, loc i18n.Locale) CatCafePreset {
	if i18n.IsEnglish(loc) {
		if strings.TrimSpace(p.NicknameEn) != "" {
			p.Nickname = p.NicknameEn
		}
		if strings.TrimSpace(p.BreedEn) != "" {
			p.Breed = p.BreedEn
		}
	}
	return p
}

// BuiltinCatCafePresets returns all built-in Cat Cafe presets in canonical runtime.BuiltinSpecs() order (zh-CN display).
func BuiltinCatCafePresets() []CatCafePreset {
	return BuiltinCatCafePresetsForLocale(i18n.LocaleZhCN)
}

// BuiltinCatCafePresetsForLocale returns all built-in Cat Cafe presets localized for loc.
func BuiltinCatCafePresetsForLocale(loc i18n.Locale) []CatCafePreset {
	out := make([]CatCafePreset, 0, len(builtinCatCafePresets))
	for _, meta := range builtinCatCafePresets {
		preset := CatCafePreset{
			Adapter:     meta.Adapter,
			Nickname:    meta.Nickname,
			NicknameZh:  meta.Nickname,
			NicknameEn:  meta.NicknameEn,
			Breed:       meta.Breed,
			BreedEn:     meta.BreedEn,
			MinimalName: meta.MinimalName,
			Avatar:      meta.Avatar,
			AccentColor: meta.AccentColor,
			BrandColor:  meta.BrandColor,
		}
		out = append(out, resolvePresetForLocale(preset, loc))
	}
	return out
}

// AllCatCafePresets returns all built-in presets followed by registered plugin presets (zh-CN display).
func AllCatCafePresets() []CatCafePreset {
	return AllCatCafePresetsForLocale(i18n.LocaleZhCN)
}

// AllCatCafePresetsForLocale returns all built-in and plugin presets localized for loc.
func AllCatCafePresetsForLocale(loc i18n.Locale) []CatCafePreset {
	builtins := BuiltinCatCafePresetsForLocale(loc)
	pluginPresetsMu.RLock()
	extra := make([]CatCafePreset, len(pluginPresets))
	copy(extra, pluginPresets)
	pluginPresetsMu.RUnlock()
	if len(extra) == 0 {
		return builtins
	}
	out := make([]CatCafePreset, 0, len(builtins)+len(extra))
	out = append(out, builtins...)
	for _, p := range extra {
		if p.MinimalName == "" {
			if minName := MinimalAdapterName(p.Adapter); minName != "" {
				p.MinimalName = minName
			} else {
				p.MinimalName = p.Adapter
			}
		}
		if p.Nickname == "" {
			p.Nickname = p.MinimalName
		}
		out = append(out, resolvePresetForLocale(p, loc))
	}
	return out
}

// CatCafePresetFor looks up the Cat Cafe preset for an adapter ID across built-in and plugin registries (zh-CN display).
func CatCafePresetFor(adapter string) (CatCafePreset, bool) {
	return CatCafePresetForLocale(adapter, i18n.LocaleZhCN)
}

// CatCafePresetForLocale looks up the localized Cat Cafe preset for an adapter ID.
func CatCafePresetForLocale(adapter string, loc i18n.Locale) (CatCafePreset, bool) {
	id := strings.ToLower(strings.TrimSpace(adapter))
	if meta, ok := catCafePresetRegistry[id]; ok {
		minName := MinimalAdapterName(id)
		if minName == "" {
			return CatCafePreset{}, false
		}
		preset := CatCafePreset{
			Adapter:     id,
			Nickname:    meta.Nickname,
			NicknameZh:  meta.Nickname,
			NicknameEn:  meta.NicknameEn,
			Breed:       meta.Breed,
			BreedEn:     meta.BreedEn,
			MinimalName: minName,
			Avatar:      meta.Avatar,
			AccentColor: meta.AccentColor,
		}
		return resolvePresetForLocale(preset, loc), true
	}
	pluginPresetsMu.RLock()
	defer pluginPresetsMu.RUnlock()
	for _, p := range pluginPresets {
		if p.Adapter == id {
			if p.MinimalName == "" {
				if minName := MinimalAdapterName(id); minName != "" {
					p.MinimalName = minName
				} else {
					p.MinimalName = id
				}
			}
			if p.Nickname == "" {
				p.Nickname = p.MinimalName
			}
			return resolvePresetForLocale(p, loc), true
		}
	}
	return CatCafePreset{}, false
}

// ResolveAgentForStyle returns a copy of a with DisplayName and Name dynamically resolved
// for style (zh-CN locale) whenever the member has not been given a custom name.
func ResolveAgentForStyle(a Agent, style UIStyle) Agent {
	return ResolveAgentForStyleAndLocale(a, style, i18n.LocaleZhCN)
}

var legacyFamilyAvatar = regexp.MustCompile(`^/avatars/family/[a-z0-9-]+\.png$`)

// ResolveAgentForStyleAndLocale returns a copy of a with DisplayName and Name dynamically resolved
// for (style, loc) whenever the member has not been given a custom name.
// Resolve legacy family avatars for mobile hosts that only ship WebP assets.
func ResolveAgentForStyleAndLocale(a Agent, style UIStyle, loc i18n.Locale) Agent {
	if legacyFamilyAvatar.MatchString(a.Avatar) {
		a.Avatar = strings.TrimSuffix(a.Avatar, ".png") + ".webp"
	}
	if a.CustomName {
		return a
	}
	style = NormalizeUIStyle(string(style))
	switch style {
	case UIStyleCatCafe:
		if preset, ok := CatCafePresetForLocale(a.Adapter, loc); ok {
			a.DisplayName = preset.Nickname
			a.Name = preset.Nickname
		}
	case UIStyleMinimal:
		if minName := MinimalAdapterName(a.Adapter); minName != "" {
			a.DisplayName = minName
			a.Name = minName
		}
	}
	return a
}

// ResolveAgentsForStyle applies ResolveAgentForStyle across a slice of agents.
func ResolveAgentsForStyle(agents []Agent, style UIStyle) []Agent {
	return ResolveAgentsForStyleAndLocale(agents, style, i18n.LocaleZhCN)
}

// ResolveAgentsForStyleAndLocale applies ResolveAgentForStyleAndLocale across a slice of agents.
func ResolveAgentsForStyleAndLocale(agents []Agent, style UIStyle, loc i18n.Locale) []Agent {
	out := make([]Agent, len(agents))
	for i, a := range agents {
		out[i] = ResolveAgentForStyleAndLocale(a, style, loc)
	}
	return out
}

// DefaultResolvedNamesForAdapter returns all built-in / plugin default display names
// for an adapter across styles and locales (zh cat name, en cat name, minimal name, adapter ID).
func DefaultResolvedNamesForAdapter(adapter string) []string {
	presetZh, ok := CatCafePresetForLocale(adapter, i18n.LocaleZhCN)
	if !ok {
		if minName := MinimalAdapterName(adapter); minName != "" {
			return []string{minName, strings.ToLower(strings.TrimSpace(adapter))}
		}
		return nil
	}
	raw := []string{presetZh.Nickname, presetZh.NicknameEn, presetZh.MinimalName, presetZh.Adapter}
	seen := map[string]bool{}
	out := make([]string, 0, len(raw))
	for _, item := range raw {
		item = strings.TrimSpace(item)
		if item == "" {
			continue
		}
		low := strings.ToLower(item)
		if seen[low] {
			continue
		}
		seen[low] = true
		out = append(out, item)
	}
	return out
}

// ImplicitMentionAliases returns cross-style and cross-locale @mention handles for a non-customized
// built-in/plugin agent so "@宪宪", "@Clover", "@Claude", and "@claude" all route seamlessly.
// Returns nil when a.CustomName is true (preserving the no-preset-alias convention for renamed agents).
func ImplicitMentionAliases(a Agent) []string {
	if a.CustomName {
		return nil
	}
	return DefaultResolvedNamesForAdapter(a.Adapter)
}

// GetUIStyle reads the persisted instance UI style (defaulting to catcafe).
func (s *Store) GetUIStyle(ctx context.Context) (UIStyle, error) {
	val, err := s.GetSetting(ctx, settingUIStyle)
	if err != nil {
		return UIStyleCatCafe, err
	}
	return NormalizeUIStyle(val), nil
}

// SetUIStyle validates and persists the instance UI style.
func (s *Store) SetUIStyle(ctx context.Context, style UIStyle) error {
	parsed, ok := ParseUIStyle(string(style))
	if !ok {
		return fmt.Errorf("invalid ui style %q", style)
	}
	return s.SetSetting(ctx, settingUIStyle, string(parsed))
}

// GetLocalePref reads the persisted instance locale preference (defaulting to zh-CN).
func (s *Store) GetLocalePref(ctx context.Context) (i18n.LocalePref, error) {
	val, err := s.GetSetting(ctx, settingLocale)
	if err != nil {
		return i18n.PrefZhCN, err
	}
	return i18n.NormalizeLocalePref(val), nil
}

// SetLocalePref validates and persists the instance locale preference.
func (s *Store) SetLocalePref(ctx context.Context, pref i18n.LocalePref) error {
	parsed, ok := i18n.ParseLocalePref(string(pref))
	if !ok {
		return fmt.Errorf("invalid locale %q", pref)
	}
	return s.SetSetting(ctx, settingLocale, string(parsed))
}

// GetResolvedLocale reads the persisted locale preference (defaulting to zh-CN)
// and resolves "auto" via the host locale.
func (s *Store) GetResolvedLocale(ctx context.Context) i18n.Locale {
	pref, err := s.GetLocalePref(ctx)
	if err != nil {
		return i18n.LocaleZhCN
	}
	return i18n.ResolveLocale(pref)
}

// ListResolvedAgents lists all agents resolved for the current instance UI style and locale.
func (s *Store) ListResolvedAgents(ctx context.Context) ([]Agent, error) {
	agents, err := s.ListAgents(ctx)
	if err != nil {
		return nil, err
	}
	style, err := s.GetUIStyle(ctx)
	if err != nil {
		return agents, nil
	}
	loc := s.GetResolvedLocale(ctx)
	return ResolveAgentsForStyleAndLocale(agents, style, loc), nil
}

// GetResolvedAgent fetches a single agent resolved for the current instance UI style and locale.
func (s *Store) GetResolvedAgent(ctx context.Context, id string) (Agent, error) {
	a, err := s.GetAgent(ctx, id)
	if err != nil {
		return Agent{}, err
	}
	style, err := s.GetUIStyle(ctx)
	if err != nil {
		return a, nil
	}
	loc := s.GetResolvedLocale(ctx)
	return ResolveAgentForStyleAndLocale(a, style, loc), nil
}

// ReconcileAgentNamesForStyleAndLocale ensures no default-following agent collides with
// another member's resolved Name or DisplayName under (style, loc). Custom-named members
// keep their names; any colliding default-following member is assigned a unique numbered
// name under (style, loc) and locked with CustomName=true.
func (s *Store) ReconcileAgentNamesForStyleAndLocale(ctx context.Context, style UIStyle, loc i18n.Locale) ([]Agent, error) {
	agents, err := s.ListAgents(ctx)
	if err != nil {
		return nil, err
	}
	if len(agents) < 2 {
		return nil, nil
	}
	occupied := make([]Agent, 0, len(agents))
	for _, a := range agents {
		if a.CustomName {
			occupied = append(occupied, a)
		}
	}
	var conflicts []Agent
	for _, a := range agents {
		if a.CustomName {
			continue
		}
		if _, dup := FindDuplicateAgentName(a, occupied, a.ID, style, loc); dup {
			conflicts = append(conflicts, a)
			continue
		}
		occupied = append(occupied, a)
	}
	if len(conflicts) == 0 {
		return nil, nil
	}
	updated := make([]Agent, 0, len(conflicts))
	for _, a := range conflicts {
		resolved := ResolveAgentForStyleAndLocale(a, style, loc)
		base := strings.TrimSpace(resolved.DisplayName)
		if base == "" {
			base = strings.TrimSpace(resolved.Name)
		}
		displayName, handle, _ := PickUniqueAgentName(base, occupied, style, loc)
		a.DisplayName = displayName
		a.Name = handle
		a.CustomName = true
		saved, err := s.UpdateAgent(ctx, a)
		if err != nil {
			return updated, err
		}
		occupied = append(occupied, saved)
		updated = append(updated, saved)
	}
	return updated, nil
}
