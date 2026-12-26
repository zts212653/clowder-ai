package runtime

import (
	"context"
	"regexp"
	goruntime "runtime"
	"strings"
	"sync"
	"time"
)

// DetectedHarness describes a locally probeable CLI harness, its runtime availability,
// and its live (or fallback) model & reasoning effort catalog.
type DetectedHarness struct {
	ID                  string           `json:"id"`
	Label               string           `json:"label"`
	Binary              string           `json:"binary"`
	Color               string           `json:"color,omitempty"`
	IconURL             string           `json:"iconUrl,omitempty"`
	Source              string           `json:"source,omitempty"` // "builtin" | "plugin"
	PluginID            string           `json:"pluginId,omitempty"`
	PluginVersion       string           `json:"pluginVersion,omitempty"`
	SupportsSteer       bool             `json:"supportsSteer,omitempty"`
	Installed           bool             `json:"installed"`
	Path                string           `json:"path,omitempty"`
	Version             string           `json:"version,omitempty"`
	Models              []string         `json:"models"`
	ModelOptions        []ModelOption    `json:"modelOptions,omitempty"`
	ModelsSource        string           `json:"modelsSource,omitempty"` // "live" | "fallback"
	DefaultModel        string           `json:"defaultModel,omitempty"`
	DefaultModelLabel   string           `json:"defaultModelLabel,omitempty"`
	DefaultEffortLevels []string         `json:"defaultEffortLevels,omitempty"`
	DefaultEffort       string           `json:"defaultEffort,omitempty"`
	AuthStatus          string           `json:"authStatus,omitempty"` // "logged_in" | "logged_out" | "unknown"
	AuthAccount         string           `json:"authAccount,omitempty"`
	AuthProvider        string           `json:"authProvider,omitempty"`
	AuthDetail          string           `json:"authDetail,omitempty"`
	CanLogin            bool             `json:"canLogin,omitempty"`
	LoginMethods        []AuthMethodSpec `json:"loginMethods,omitempty"`
	LoginManualHint     string           `json:"loginManualHint,omitempty"`
}

var semverRe = regexp.MustCompile(`v?\d+\.\d+(?:\.\d+)?(?:-[0-9A-Za-z.-]+)?`)

// PathIncludesSystemDirs guards host-wide registry/login-shell/system fallbacks so real
// LaunchAgent/systemd/Explorer processes discover user CLIs while synthetic isolated test
// PATHs (e.g. t.Setenv("PATH", tempBinDir)) never leak host binaries or system apps.
func PathIncludesSystemDirs(pathEnv string) bool {
	return pathIncludesSystemDirs(pathEnv)
}

// ResolveSpecBinary locates the executable for an AdapterSpec using the single shared
// resolution rule across CLI tools detection, multi-account drivers, and Library targets.
func ResolveSpecBinary(sp AdapterSpec) (string, bool) {
	if sp.ResolveBinary != nil {
		return sp.ResolveBinary()
	}
	if sp.Binary != "" {
		return ResolveCLIBinary(sp.Binary)
	}
	return "", false
}

// IsAdapterInstalled reports whether the built-in or plugin CLI harness identified by
// specID currently resolves to a real local executable or bundled runtime.
func IsAdapterInstalled(specID string) bool {
	sp, ok := FindSpec(specID)
	if !ok {
		return false
	}
	p, ok := ResolveSpecBinary(sp)
	return ok && p != ""
}

// DetectInstalledAdapters quickly scans local executables (no subprocess probes)
// and returns installed built-in adapter IDs in canonical BuiltinSpecs() order.
func DetectInstalledAdapters() []string {
	specs := AllSpecs()
	installed := make([]string, 0, len(specs))
	for _, sp := range specs {
		if p, ok := ResolveSpecBinary(sp); ok && p != "" {
			installed = append(installed, sp.ID)
		}
	}
	return installed
}

// DetectReadyAdapters probes installed built-in CLI harnesses concurrently for auth readiness,
// returning (ready, installed, unauthenticated) adapter IDs.
// `ready` puts explicitly `logged_in` adapters before `unknown` adapters while preserving
// canonical BuiltinSpecs() order within each group. Adapters whose auth state is explicitly
// logged_out are excluded from `ready`.
func DetectReadyAdapters(ctx context.Context) (ready []string, installed []string, unauth []string) {
	specs := AllSpecs()
	type probeResult struct {
		installed bool
		authState string
	}
	results := make([]probeResult, len(specs))
	var wg sync.WaitGroup
	for i, sp := range specs {
		p, ok := ResolveSpecBinary(sp)
		if !ok || p == "" {
			continue
		}
		results[i].installed = true
		results[i].authState = AuthStateUnknown
		if sp.Auth == nil || sp.Auth.CheckAuth == nil {
			continue
		}
		wg.Add(1)
		go func(idx int, spec AdapterSpec, binPath string) {
			defer wg.Done()
			tctx, cancel := context.WithTimeout(ctx, authStatusCheckTimout)
			defer cancel()
			st := spec.Auth.CheckAuth(tctx, binPath)
			results[idx].authState = st.State
		}(i, sp, p)
	}
	wg.Wait()

	loggedIn := make([]string, 0, len(specs))
	unknown := make([]string, 0, len(specs))
	installed = make([]string, 0, len(specs))
	unauth = make([]string, 0, len(specs))
	for i, sp := range specs {
		if !results[i].installed {
			continue
		}
		installed = append(installed, sp.ID)
		switch results[i].authState {
		case AuthStateLoggedOut:
			unauth = append(unauth, sp.ID)
		case AuthStateLoggedIn:
			loggedIn = append(loggedIn, sp.ID)
		default:
			unknown = append(unknown, sp.ID)
		}
	}
	ready = append(loggedIn, unknown...)
	return ready, installed, unauth
}

// BuildLocalHarnessSkeletons quickly scans local executables without spawning
// slow subprocess probes, returning an immediate snapshot with accurate
// Installed/Path metadata and fallback model catalogs for all known specs.
func BuildLocalHarnessSkeletons() []DetectedHarness {
	specs := AllSpecs()
	out := make([]DetectedHarness, len(specs))
	for i, spec := range specs {
		out[i] = buildHarnessSkeleton(spec)
		if p, ok := ResolveSpecBinary(spec); ok && p != "" {
			out[i].Installed = true
			out[i].Path = p
		}
	}
	return out
}

// BuildHarnessSkeleton returns a fresh fallback skeleton for one registered adapter ID.
func BuildHarnessSkeleton(id string) (DetectedHarness, bool) {
	sp, ok := FindSpec(id)
	if !ok {
		return DetectedHarness{}, false
	}
	return buildHarnessSkeleton(sp), true
}

func buildHarnessSkeleton(spec AdapterSpec) DetectedHarness {
	src := spec.Source
	if src == "" {
		src = "builtin"
	}
	h := DetectedHarness{
		ID:                  spec.ID,
		Label:               spec.Label,
		Binary:              spec.Binary,
		Color:               spec.Color,
		IconURL:             spec.IconURL,
		Source:              src,
		PluginID:            spec.PluginID,
		PluginVersion:       spec.PluginVersion,
		SupportsSteer:       spec.SupportsSteer,
		Models:              append([]string{}, spec.FallbackModels...),
		ModelOptions:        fallbackModelOptions(spec.FallbackModels, spec.DefaultEffortLevels),
		ModelsSource:        "fallback",
		DefaultEffortLevels: append([]string{}, spec.DefaultEffortLevels...),
		DefaultEffort:       spec.DefaultEffort,
	}
	if spec.Auth != nil {
		h.CanLogin = len(spec.Auth.Methods) > 0
		h.LoginMethods = append([]AuthMethodSpec{}, spec.Auth.Methods...)
		h.LoginManualHint = spec.Auth.ManualHint
	}
	return h
}

// DetectLocalHarnesses probes locally installed CLI harnesses concurrently,
// collecting their versions and live available models & reasoning effort levels
// from the single BuiltinSpecs() source of truth.
func DetectLocalHarnesses(ctx context.Context) []DetectedHarness {
	specs := AllSpecs()
	out := make([]DetectedHarness, len(specs))
	var wg sync.WaitGroup
	for i, spec := range specs {
		out[i] = buildHarnessSkeleton(spec)
		wg.Add(1)
		go func(idx int, sp AdapterSpec) {
			defer wg.Done()
			probeSingleLocalHarness(ctx, sp, &out[idx])
		}(i, spec)
	}
	wg.Wait()
	return out
}

func probeSingleLocalHarness(ctx context.Context, sp AdapterSpec, dst *DetectedHarness) {
	p, ok := ResolveSpecBinary(sp)
	if !ok || p == "" {
		return
	}
	dst.Installed = true
	dst.Path = p

	var verWG sync.WaitGroup
	if !sp.SkipVersionProbe {
		verWG.Add(1)
		go func() {
			defer verWG.Done()
			dst.Version = probeBinaryVersion(ctx, p)
		}()
	}
	probeHarnessAuthAndModels(ctx, sp, p, dst)
	verWG.Wait()
}

// ProbeHarnessWithEnv re-probes auth status and live models for an already-located
// harness using isolated environment overrides (such as a managed vault account).
func ProbeHarnessWithEnv(ctx context.Context, dst *DetectedHarness, env ProbeEnvOverrides) bool {
	if dst == nil || !dst.Installed || strings.TrimSpace(dst.Path) == "" {
		return false
	}
	sp, ok := FindSpec(dst.ID)
	if !ok {
		return false
	}
	probeHarnessAuthAndModels(withProbeEnv(ctx, env), sp, dst.Path, dst)
	return true
}

func probeHarnessAuthAndModels(ctx context.Context, sp AdapterSpec, binPath string, dst *DetectedHarness) {
	var innerWG sync.WaitGroup
	if sp.ProbeModels != nil {
		innerWG.Add(1)
		go func() {
			defer innerWG.Done()
			if probed, ok := sp.ProbeModels(ctx, binPath); ok {
				dst.ModelOptions = probed.Options
				dst.Models = modelIDsFromOptions(probed.Options)
				dst.ModelsSource = "live"
				if probed.DefaultModel != "" {
					dst.DefaultModel = probed.DefaultModel
				}
				if probed.DefaultModelLabel != "" {
					dst.DefaultModelLabel = probed.DefaultModelLabel
				}
				if len(probed.DefaultEffortLevels) > 0 {
					dst.DefaultEffortLevels = probed.DefaultEffortLevels
				}
				if probed.DefaultEffort != "" {
					dst.DefaultEffort = probed.DefaultEffort
				}
			}
		}()
	}
	if sp.Auth != nil && sp.Auth.CheckAuth != nil {
		innerWG.Add(1)
		go func() {
			defer innerWG.Done()
			st := sp.Auth.CheckAuth(ctx, binPath)
			dst.AuthStatus = st.State
			dst.AuthAccount = st.Account
			dst.AuthDetail = st.Detail
			dst.AuthProvider = st.Provider
		}()
	}
	innerWG.Wait()
}

func probeBinaryVersion(ctx context.Context, binPath string) string {
	if v := ReadDSHDesktopVersion(binPath); v != "" {
		return v
	}
	// Windows npm .cmd shims spawn cmd.exe -> node.exe and routinely exceed 1.5s
	// under concurrent startup warmup; give them a wider timeout window.
	timeout := 1500 * time.Millisecond
	if goruntime.GOOS == "windows" {
		timeout = 5 * time.Second
	}
	tctx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	raw, ok := runProbeCombinedOutput(tctx, binPath, "--version")
	if !ok && len(raw) == 0 {
		return ""
	}
	return parseVersionToken(string(raw))
}

func parseVersionToken(raw string) string {
	s := strings.TrimSpace(raw)
	if s == "" {
		return ""
	}
	if m := semverRe.FindString(s); m != "" {
		if !strings.HasPrefix(m, "v") {
			return "v" + m
		}
		return m
	}
	line := strings.Split(s, "\n")[0]
	if len(line) > 24 {
		line = line[:24]
	}
	return strings.TrimSpace(line)
}
