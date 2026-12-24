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

func cloneDetectedHarnesses(src []DetectedHarness) []DetectedHarness {
	out := make([]DetectedHarness, len(src))
	copy(out, src)
	return out
}

// DetectLocalHarnesses probes locally installed CLI harnesses concurrently,
// collecting their versions and live available models & reasoning effort levels
// from the single BuiltinSpecs() source of truth.
func DetectLocalHarnesses(ctx context.Context) []DetectedHarness {
	return DetectLocalHarnessesProgressive(ctx, nil)
}

// DetectLocalHarnessesProgressive probes locally installed CLI harnesses concurrently
// and invokes onUpdate with an immutable snapshot after fast binary discovery and
// whenever any individual version, auth, or model probe completes.
func DetectLocalHarnessesProgressive(ctx context.Context, onUpdate func([]DetectedHarness)) []DetectedHarness {
	specs := AllSpecs()
	out := make([]DetectedHarness, len(specs))
	var resolveWG sync.WaitGroup
	for i, spec := range specs {
		out[i] = buildHarnessSkeleton(spec)
		resolveWG.Add(1)
		go func(idx int, sp AdapterSpec) {
			defer resolveWG.Done()
			if p, ok := ResolveSpecBinary(sp); ok && p != "" {
				out[idx].Installed = true
				out[idx].Path = p
			}
		}(i, spec)
	}
	resolveWG.Wait()

	var mu sync.Mutex
	var publishMu sync.Mutex
	publish := func() {
		if onUpdate == nil {
			return
		}
		publishMu.Lock()
		defer publishMu.Unlock()
		mu.Lock()
		snap := cloneDetectedHarnesses(out)
		mu.Unlock()
		onUpdate(snap)
	}
	publish()

	var probeWG sync.WaitGroup
	for i, spec := range specs {
		if !out[i].Installed {
			continue
		}
		binPath := out[i].Path
		if !spec.SkipVersionProbe {
			probeWG.Add(1)
			go func(idx int, p string) {
				defer probeWG.Done()
				v := probeBinaryVersion(ctx, p)
				if v == "" {
					return
				}
				mu.Lock()
				out[idx].Version = v
				mu.Unlock()
				publish()
			}(i, binPath)
		}
		if spec.ProbeModels != nil {
			probeWG.Add(1)
			go func(idx int, sp AdapterSpec, p string) {
				defer probeWG.Done()
				probed, ok := sp.ProbeModels(ctx, p)
				if !ok {
					return
				}
				mu.Lock()
				out[idx].ModelOptions = probed.Options
				out[idx].Models = modelIDsFromOptions(probed.Options)
				out[idx].ModelsSource = "live"
				if probed.DefaultModel != "" {
					out[idx].DefaultModel = probed.DefaultModel
				}
				if probed.DefaultModelLabel != "" {
					out[idx].DefaultModelLabel = probed.DefaultModelLabel
				}
				if len(probed.DefaultEffortLevels) > 0 {
					out[idx].DefaultEffortLevels = probed.DefaultEffortLevels
				}
				if probed.DefaultEffort != "" {
					out[idx].DefaultEffort = probed.DefaultEffort
				}
				mu.Unlock()
				publish()
			}(i, spec, binPath)
		}
		if spec.Auth != nil && spec.Auth.CheckAuth != nil {
			probeWG.Add(1)
			go func(idx int, sp AdapterSpec, p string) {
				defer probeWG.Done()
				st := sp.Auth.CheckAuth(ctx, p)
				mu.Lock()
				out[idx].AuthStatus = st.State
				out[idx].AuthAccount = st.Account
				out[idx].AuthDetail = st.Detail
				out[idx].AuthProvider = st.Provider
				mu.Unlock()
				publish()
			}(i, spec, binPath)
		}
	}
	probeWG.Wait()

	mu.Lock()
	finalSnap := cloneDetectedHarnesses(out)
	mu.Unlock()
	return finalSnap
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
