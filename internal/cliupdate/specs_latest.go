package cliupdate

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	goruntime "runtime"
	"slices"
	"strings"
	"time"
	"unicode/utf16"

	"github.com/meow-club/clowder-ai-air/internal/procutil"
)

// ---- Registry latest-version fetchers ----

var (
	grokReleaseBases = []string{
		"https://x.ai/cli/",
		"https://storage.googleapis.com/grok-build-public-artifacts/cli/",
	}
	npmDefaultRegistry      = "https://registry.npmjs.org"
	pypiBaseURL             = "https://pypi.org/pypi"
	kimiLatestURL           = "https://code.kimi.com/kimi-code/latest"
	antigravityManifestBase = "https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests"
	acpRegistryURL          = "https://cdn.agentclientprotocol.com/registry/v1/latest/registry.json"
	traeLatestURL           = "https://lf-cdn.trae.com.cn/obj/trae-com-cn/trae-cli/v2/public/stable/latest.json"
	codeartsVersionInfoURLs = []string{
		"https://cnnorth4-cloudide-marketplace.obs.cn-north-4.myhuaweicloud.com/codearts/cli_tui/install_script/codearts_cli_versioninfo_v1.0.json",
		"https://apsoutheast1-cloudide-marketplace.obs.ap-southeast-1.myhuaweicloud.com/codearts/cli_tui/install_script/codearts_cli_versioninfo_v1.0.json",
	}
)

func fetchNPMLatest(ctx context.Context, client *http.Client, pkg string) (string, error) {
	registry := strings.TrimRight(resolveNPMRegistry(), "/")
	escaped := url.PathEscape(pkg)
	escaped = strings.ReplaceAll(escaped, "%40", "@")
	escaped = strings.ReplaceAll(escaped, "%2F", "/")
	endpoint := fmt.Sprintf("%s/%s/latest", registry, escaped)

	req, err := http.NewRequestWithContext(ctx, http.MethodGet, endpoint, nil)
	if err != nil {
		return "", err
	}
	req.Header.Set("Accept", "application/json")
	req.Header.Set("User-Agent", "clowder-ai")

	resp, err := client.Do(req)
	if err != nil {
		return "", err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return "", fmt.Errorf("npm registry returned %s", resp.Status)
	}
	body, err := io.ReadAll(io.LimitReader(resp.Body, 256<<10))
	if err != nil {
		return "", err
	}
	var payload struct {
		Version string `json:"version"`
	}
	if err := json.Unmarshal(body, &payload); err != nil {
		return "", err
	}
	v := ParseVersion(" " + payload.Version)
	if v == "" {
		return "", errors.New("npm registry response missing version")
	}
	return v, nil
}

func resolveNPMRegistry() string {
	for _, key := range []string{"NPM_CONFIG_REGISTRY", "npm_config_registry"} {
		if v := strings.TrimSpace(os.Getenv(key)); v != "" {
			return v
		}
	}
	home, err := os.UserHomeDir()
	if err == nil && home != "" {
		if raw, err := os.ReadFile(filepath.Join(home, ".npmrc")); err == nil {
			for _, line := range strings.Split(string(raw), "\n") {
				line = strings.TrimSpace(line)
				if line == "" || strings.HasPrefix(line, "#") || strings.HasPrefix(line, ";") {
					continue
				}
				k, v, ok := strings.Cut(line, "=")
				if ok && strings.EqualFold(strings.TrimSpace(k), "registry") {
					v = strings.Trim(strings.TrimSpace(v), `"'`)
					if strings.HasPrefix(v, "http://") || strings.HasPrefix(v, "https://") {
						return v
					}
				}
			}
		}
	}
	return npmDefaultRegistry
}

func fetchBrewLatest(ctx context.Context, brewBin, pkg string, cask bool) (string, error) {
	args := []string{"info", "--json=v2", pkg}
	if cask {
		args = []string{"info", "--json=v2", "--cask", pkg}
	}
	cmd := procutil.CommandContextTree(ctx, brewBin, args...)
	cmd.Env = procutil.WithNonInteractiveProbeEnv(append(os.Environ(), "HOMEBREW_NO_AUTO_UPDATE=1", "HOMEBREW_NO_ENV_HINTS=1"))
	out, err := cmd.Output()
	if err != nil {
		return "", err
	}
	var res struct {
		Formulae []struct {
			Versions struct {
				Stable string `json:"stable"`
			} `json:"versions"`
		} `json:"formulae"`
		Casks []struct {
			Version string `json:"version"`
		} `json:"casks"`
	}
	if err := json.Unmarshal(out, &res); err != nil {
		return "", err
	}
	raw := ""
	if len(res.Formulae) > 0 {
		raw = res.Formulae[0].Versions.Stable
	} else if len(res.Casks) > 0 {
		raw, _, _ = strings.Cut(res.Casks[0].Version, ",")
	}
	v := ParseVersion(" " + raw)
	if v == "" {
		return "", errors.New("brew info missing version")
	}
	return v, nil
}

func fetchWinGetLatest(ctx context.Context, wingetBin, pkgID string) (string, error) {
	cmd := procutil.CommandContextTree(ctx, wingetBin, "list", "--id", pkgID, "--exact", "--accept-source-agreements", "--disable-interactivity")
	cmd.Env = procutil.WithNonInteractiveProbeEnv(nil)
	out, err := cmd.Output()
	if err != nil {
		return "", err
	}
	return parseWinGetListLatest(string(out), pkgID)
}

func parseWinGetListLatest(out, pkgID string) (string, error) {
	clean := ansiRe.ReplaceAllString(out, " ")
	for _, line := range strings.Split(clean, "\n") {
		fields := strings.Fields(strings.TrimSpace(line))
		for i, f := range fields {
			if !strings.EqualFold(f, pkgID) {
				continue
			}
			rest := fields[i+1:]
			if len(rest) == 0 {
				continue
			}
			installed := ParseVersion(" " + rest[0])
			if len(rest) >= 2 {
				if avail := ParseVersion(" " + rest[1]); avail != "" {
					return avail, nil
				}
			}
			if installed != "" {
				return installed, nil
			}
		}
	}
	return "", errors.New("winget list missing package version")
}

func fetchPyPILatest(ctx context.Context, client *http.Client, pkg string) (string, error) {
	endpoint := fmt.Sprintf("%s/%s/json", strings.TrimRight(pypiBaseURL, "/"), url.PathEscape(pkg))
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, endpoint, nil)
	if err != nil {
		return "", err
	}
	req.Header.Set("Accept", "application/json")
	req.Header.Set("User-Agent", "clowder-ai")

	resp, err := client.Do(req)
	if err != nil {
		return "", err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return "", fmt.Errorf("pypi returned %s", resp.Status)
	}
	body, err := io.ReadAll(io.LimitReader(resp.Body, 512<<10))
	if err != nil {
		return "", err
	}
	var payload struct {
		Info struct {
			Version string `json:"version"`
		} `json:"info"`
	}
	if err := json.Unmarshal(body, &payload); err != nil {
		return "", err
	}
	v := ParseVersion(" " + payload.Info.Version)
	if v == "" {
		return "", errors.New("pypi response missing version")
	}
	return v, nil
}

func fetchGrokLatest(ctx context.Context, client *http.Client) (string, error) {
	channel := readGrokChannel()
	var lastErr error
	for _, base := range grokReleaseBases {
		req, err := http.NewRequestWithContext(ctx, http.MethodGet, base+channel, nil)
		if err != nil {
			lastErr = err
			continue
		}
		req.Header.Set("User-Agent", "clowder-ai")
		resp, err := client.Do(req)
		if err != nil {
			lastErr = err
			continue
		}
		body, readErr := io.ReadAll(io.LimitReader(resp.Body, 256))
		resp.Body.Close()
		if resp.StatusCode != http.StatusOK {
			lastErr = fmt.Errorf("grok release channel returned %s", resp.Status)
			continue
		}
		if readErr != nil {
			lastErr = readErr
			continue
		}
		raw := strings.TrimSpace(string(body))
		v := ParseVersion(" " + raw)
		if v != "" {
			return v, nil
		}
		lastErr = fmt.Errorf("grok release channel returned non-version %q", raw)
	}
	if lastErr == nil {
		lastErr = errors.New("grok release channel unavailable")
	}
	return "", lastErr
}

func fetchKimiLatest(ctx context.Context, client *http.Client) (string, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, kimiLatestURL, nil)
	if err != nil {
		return "", err
	}
	req.Header.Set("User-Agent", "clowder-ai")
	resp, err := client.Do(req)
	if err != nil {
		return "", err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return "", fmt.Errorf("kimi release channel returned %s", resp.Status)
	}
	body, err := io.ReadAll(io.LimitReader(resp.Body, 256))
	if err != nil {
		return "", err
	}
	raw := strings.TrimSpace(string(body))
	v := ParseVersion(" " + raw)
	if v == "" || v != raw {
		return "", fmt.Errorf("kimi release channel returned non-version %q", raw)
	}
	return v, nil
}

func antigravityManifestPlatform(goos, goarch string, musl bool) (string, error) {
	if goarch != "amd64" && goarch != "arm64" {
		return "", fmt.Errorf("antigravity unsupported arch %s", goarch)
	}
	switch goos {
	case "windows", "darwin":
		return goos + "_" + goarch, nil
	case "linux":
		if musl {
			return "linux_" + goarch + "_musl", nil
		}
		return "linux_" + goarch, nil
	default:
		return "", fmt.Errorf("antigravity unsupported os %s", goos)
	}
}

func fetchAntigravityLatest(ctx context.Context, client *http.Client) (string, error) {
	platform, err := antigravityManifestPlatform(goruntime.GOOS, goruntime.GOARCH, isLinuxMusl())
	if err != nil {
		return "", err
	}
	endpoint := fmt.Sprintf("%s/%s.json", strings.TrimRight(antigravityManifestBase, "/"), platform)
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, endpoint, nil)
	if err != nil {
		return "", err
	}
	req.Header.Set("Accept", "application/json")
	req.Header.Set("User-Agent", "clowder-ai")
	resp, err := client.Do(req)
	if err != nil {
		return "", err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return "", fmt.Errorf("antigravity manifest returned %s", resp.Status)
	}
	body, err := io.ReadAll(io.LimitReader(resp.Body, 64<<10))
	if err != nil {
		return "", err
	}
	var payload struct {
		Version string `json:"version"`
	}
	if err := json.Unmarshal(body, &payload); err != nil {
		return "", err
	}
	raw := strings.TrimSpace(payload.Version)
	v := ParseVersion(" " + raw)
	if v == "" {
		return "", errors.New("antigravity manifest missing version")
	}
	return v, nil
}

func fetchCursorLatest(ctx context.Context, client *http.Client) (string, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, acpRegistryURL, nil)
	if err != nil {
		return "", err
	}
	req.Header.Set("Accept", "application/json")
	req.Header.Set("User-Agent", "clowder-ai")
	resp, err := client.Do(req)
	if err != nil {
		return "", err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return "", fmt.Errorf("acp registry returned %s", resp.Status)
	}
	body, err := io.ReadAll(io.LimitReader(resp.Body, 512<<10))
	if err != nil {
		return "", err
	}
	var payload struct {
		Agents []struct {
			ID      string `json:"id"`
			Version string `json:"version"`
		} `json:"agents"`
	}
	if err := json.Unmarshal(body, &payload); err != nil {
		return "", err
	}
	for _, a := range payload.Agents {
		if a.ID == "cursor" {
			if v := ParseVersion(" " + strings.TrimSpace(a.Version)); v != "" {
				return v, nil
			}
			return "", errors.New("cursor entry in acp registry missing version")
		}
	}
	return "", errors.New("cursor entry missing from acp registry")
}

func fetchTraeLatest(ctx context.Context, client *http.Client) (string, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, traeLatestURL, nil)
	if err != nil {
		return "", err
	}
	req.Header.Set("Accept", "application/json")
	req.Header.Set("User-Agent", "clowder-ai")
	resp, err := client.Do(req)
	if err != nil {
		return "", err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return "", fmt.Errorf("trae manifest returned %s", resp.Status)
	}
	body, err := io.ReadAll(io.LimitReader(resp.Body, 128<<10))
	if err != nil {
		return "", err
	}
	var payload struct {
		Version string `json:"version"`
	}
	if err := json.Unmarshal(body, &payload); err != nil {
		return "", err
	}
	v := ParseVersion(" " + strings.TrimSpace(payload.Version))
	if v == "" {
		return "", errors.New("trae manifest missing version")
	}
	return v, nil
}

func readGrokChannel() string {
	dir := strings.TrimSpace(os.Getenv("GROK_HOME"))
	if dir == "" {
		if home, err := os.UserHomeDir(); err == nil && home != "" {
			dir = filepath.Join(home, ".grok")
		}
	}
	if dir == "" {
		return "stable"
	}
	raw, err := os.ReadFile(filepath.Join(dir, "config.toml"))
	if err != nil {
		return "stable"
	}
	inCLI := false
	for _, line := range strings.Split(string(raw), "\n") {
		line = strings.TrimSpace(line)
		if strings.HasPrefix(line, "[") {
			inCLI = strings.EqualFold(line, "[cli]")
			continue
		}
		if !inCLI {
			continue
		}
		k, v, ok := strings.Cut(line, "=")
		if ok && strings.EqualFold(strings.TrimSpace(k), "channel") {
			v = strings.Trim(strings.TrimSpace(v), `"'`)
			if v == "alpha" || v == "enterprise" || v == "stable" {
				return v
			}
		}
	}
	return "stable"
}

// ---- helpers ----

func containsString(list []string, target string) bool {
	for _, item := range list {
		if item == target {
			return true
		}
	}
	return false
}

func exeName(name string) string {
	if goruntime.GOOS == "windows" {
		return name + ".exe"
	}
	return name
}

func fileExists(p string) bool {
	st, err := os.Stat(p)
	return err == nil && !st.IsDir()
}

func dirExists(p string) bool {
	st, err := os.Stat(p)
	return err == nil && st.IsDir()
}

func isDirWritable(dir string) bool {
	f, err := os.CreateTemp(dir, ".clowder-write-check-*")
	if err != nil {
		return false
	}
	name := f.Name()
	_ = f.Close()
	_ = procutil.Remove(name)
	return true
}

func stripShimExt(name string) string {
	ext := strings.ToLower(filepath.Ext(name))
	switch ext {
	case ".exe", ".cmd", ".bat":
		return strings.TrimSuffix(name, filepath.Ext(name))
	default:
		return name
	}
}

func findNodeModulesForShim(shimPath, pkg string) string {
	if strings.TrimSpace(shimPath) == "" {
		return ""
	}
	matched := shimNamesPackage(shimPath, pkg)
	if !matched && filepath.Ext(shimPath) == "" {
		matched = shimNamesPackage(shimPath+".cmd", pkg)
	}
	if !matched {
		return ""
	}
	dir := filepath.Dir(shimPath)
	candidates := []string{
		filepath.Join(dir, "node_modules"),
		filepath.Join(filepath.Dir(dir), "lib", "node_modules"),
	}
	for _, cand := range candidates {
		if dirExists(filepath.Join(cand, filepath.FromSlash(pkg))) {
			return filepath.ToSlash(cand)
		}
	}
	return ""
}

func shimNamesPackage(bin, pkg string) bool {
	st, err := os.Stat(bin)
	if err != nil || st.IsDir() || st.Size() > 64<<10 {
		return false
	}
	b, err := os.ReadFile(bin)
	if err != nil {
		return false
	}
	return strings.Contains(strings.ReplaceAll(string(b), `\`, "/"), "node_modules/"+pkg+"/")
}

func bunxNamesPackage(bin, pkg string) bool {
	if !strings.EqualFold(filepath.Ext(bin), ".exe") {
		return false
	}
	b, err := os.ReadFile(strings.TrimSuffix(bin, filepath.Ext(bin)) + ".bunx")
	if err != nil || len(b) > 64<<10 {
		return false
	}
	u := make([]uint16, 0, len(b)/2)
	for i := 0; i+1 < len(b); i += 2 {
		u = append(u, uint16(b[i])|uint16(b[i+1])<<8)
	}
	named := strings.ReplaceAll(string(utf16.Decode(u)), `\`, "/")
	return strings.Contains(named, "node_modules/"+pkg+"/")
}

func scriptHasMarker(bin, marker string) bool {
	st, err := os.Stat(bin)
	if err != nil || st.IsDir() || st.Size() > 64<<10 {
		return false
	}
	b, err := os.ReadFile(bin)
	if err != nil {
		return false
	}
	return strings.Contains(string(b), marker)
}

func runShortOutput(ctx context.Context, bin string, args ...string) (string, error) {
	cctx, cancel := context.WithTimeout(ctx, 4*time.Second)
	defer cancel()
	cmd := procutil.CommandContextTree(cctx, bin, args...)
	cmd.Env = procutil.WithNonInteractiveProbeEnv(nil)
	out, err := cmd.Output()
	return string(out), err
}

func prependPathEnv(env []string, dir string) []string {
	if dir == "" {
		return env
	}
	out := make([]string, len(env))
	copy(out, env)
	replaced := false
	for i, kv := range out {
		if k, v, ok := strings.Cut(kv, "="); ok && strings.EqualFold(k, "PATH") {
			out[i] = k + "=" + dir + string(os.PathListSeparator) + v
			replaced = true
			break
		}
	}
	if !replaced {
		out = append(out, "PATH="+dir)
	}
	return out
}

func lastNonEmptyLines(out string, n int) string {
	clean := ansiRe.ReplaceAllString(out, "")
	lines := strings.Split(clean, "\n")
	var keep []string
	for i := len(lines) - 1; i >= 0 && len(keep) < n; i-- {
		if l := strings.TrimSpace(lines[i]); l != "" {
			keep = append([]string{l}, keep...)
		}
	}
	return strings.Join(keep, "\n")
}

// failureOutputMaxLines fits the longest complete explanations seen from brew (8) and npm (23).
const failureOutputMaxLines = 24

// errorLineRe matches the line where a package manager starts explaining a failure:
// "Error: …" (brew), "error: …" (uv), "npm error …" / "npm ERR! …", "[ERR_PNPM_…]".
var errorLineRe = regexp.MustCompile(`(?i)^(?:npm err(?:or|!)|error(?::|\s|$)|\[?err_)`)

// failureOutput returns command output from its first error line to the end. When no error
// line is close enough to the end, it returns the last n lines; it never returns fewer.
func failureOutput(out string, n int) string {
	lines := strings.Split(lastNonEmptyLines(out, failureOutputMaxLines), "\n")
	start := max(0, len(lines)-n)
	if i := slices.IndexFunc(lines, errorLineRe.MatchString); i >= 0 {
		start = min(start, i)
	}
	return strings.Join(lines[start:], "\n")
}

func fetchCodeArtsLatest(ctx context.Context, client *http.Client) (string, error) {
	osName := goruntime.GOOS
	if osName == "windows" {
		osName = "win32"
	}
	archCandidates := []string{"x64", "x64-baseline"}
	if goruntime.GOARCH == "arm64" {
		archCandidates = []string{"arm64"}
	}
	var lastErr error
	for _, endpoint := range codeartsVersionInfoURLs {
		req, err := http.NewRequestWithContext(ctx, http.MethodGet, endpoint, nil)
		if err != nil {
			lastErr = err
			continue
		}
		req.Header.Set("Accept", "application/json")
		req.Header.Set("User-Agent", "clowder-ai")
		resp, err := client.Do(req)
		if err != nil {
			lastErr = err
			continue
		}
		body, readErr := io.ReadAll(io.LimitReader(resp.Body, 512<<10))
		resp.Body.Close()
		if readErr != nil {
			lastErr = readErr
			continue
		}
		if resp.StatusCode != http.StatusOK {
			lastErr = fmt.Errorf("codearts manifest returned %s", resp.Status)
			continue
		}
		if v, ok := parseCodeArtsManifestVersion(body, osName, archCandidates); ok {
			return v, nil
		}
		lastErr = fmt.Errorf("codearts manifest missing entry for %s/%s", osName, archCandidates[0])
	}
	if lastErr == nil {
		lastErr = errors.New("codearts version manifest unavailable")
	}
	return "", lastErr
}

var codeartsURLVersionRe = regexp.MustCompile(`(?i)codearts-install-([0-9]+(?:\.[0-9]+)+)`)
var codeartsFallbackVerRe = regexp.MustCompile(`(\d+\.\d+\.\d+(?:\.\d+)?)`)

func parseCodeArtsManifestVersion(body []byte, osName string, archCandidates []string) (string, bool) {
	var entries []struct {
		OS   string `json:"os"`
		Arch string `json:"arch"`
		URL  string `json:"url"`
	}
	if json.Unmarshal(body, &entries) != nil {
		return "", false
	}
	for _, targetArch := range archCandidates {
		for _, item := range entries {
			if !strings.EqualFold(strings.TrimSpace(item.OS), osName) {
				continue
			}
			if !strings.EqualFold(strings.TrimSpace(item.Arch), targetArch) {
				continue
			}
			if m := codeartsURLVersionRe.FindStringSubmatch(item.URL); len(m) >= 2 {
				return normalizeCodeArtsVersion(m[1]), true
			}
			if m := codeartsFallbackVerRe.FindStringSubmatch(item.URL); len(m) >= 2 {
				return normalizeCodeArtsVersion(m[1]), true
			}
		}
	}
	return "", false
}

// normalizeCodeArtsVersion mirrors CodeArts CLI's own formatVersion():
// `codearts --version` strips the 4th build segment (`26.12.8.5` -> `26.12.8`).
func normalizeCodeArtsVersion(v string) string {
	parts := strings.Split(strings.TrimSpace(v), ".")
	if len(parts) == 4 {
		return strings.Join(parts[:3], ".")
	}
	return strings.TrimSpace(v)
}
