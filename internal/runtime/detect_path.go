package runtime

import (
	"os"
	"os/exec"
	"path/filepath"
	goruntime "runtime"
	"sort"
	"strconv"
	"strings"
	"sync"

	"github.com/meow-club/clowder-ai-air/internal/procutil"
)

var hydratePATHMu sync.Mutex

// HydrateProcessPATH merges OS-level user PATH directories (Windows registry User/Machine Path,
// macOS/Linux login shell PATH, plus detected ~/.npmrc prefix / nvm / fnm / mise directories)
// into the current process PATH so both CLI discovery and spawned child shims (e.g. `codex.cmd`
// invoking `node`) work reliably from GUI apps and stale Explorer/LaunchAgent sessions.
// Guarded by pathIncludesSystemDirs so isolated unit tests with synthetic PATHs are never touched.
func HydrateProcessPATH(refresh bool) {
	hydratePATHMu.Lock()
	defer hydratePATHMu.Unlock()

	cur := os.Getenv("PATH")
	if !pathIncludesSystemDirs(cur) {
		return
	}
	if refresh {
		resetPlatformPATHCache()
	}

	home, _ := os.UserHomeDir()
	var extras []string
	extras = append(extras, platformExtraPATHDirs()...)
	extras = append(extras, collectFallbackBinDirs(home)...)
	if len(extras) == 0 {
		return
	}

	existing := filepath.SplitList(cur)
	seen := make(map[string]bool, len(existing))
	merged := make([]string, 0, len(existing)+len(extras))
	for _, seg := range existing {
		seg = strings.TrimSpace(seg)
		if seg == "" {
			continue
		}
		key := procutil.PathKey(filepath.Clean(seg))
		if seen[key] {
			continue
		}
		seen[key] = true
		merged = append(merged, seg)
	}

	added := false
	for _, dir := range extras {
		dir = strings.TrimSpace(dir)
		if dir == "" {
			continue
		}
		clean := filepath.Clean(dir)
		key := procutil.PathKey(clean)
		if seen[key] {
			continue
		}
		if st, err := os.Stat(clean); err != nil || !st.IsDir() {
			continue
		}
		seen[key] = true
		merged = append(merged, clean)
		added = true
	}
	if added {
		_ = os.Setenv("PATH", strings.Join(merged, string(os.PathListSeparator)))
	}
}

// ResolveCLIBinary locates a CLI executable across explicit preferred directories,
// PATH, live OS registry / login-shell PATH, and common package/version-manager locations
// (so GUI apps and background daemons with a minimal LaunchAgent/systemd/Windows PATH still
// discover user-installed CLIs).
func ResolveCLIBinary(name string, extraDirs ...string) (string, bool) {
	name = strings.TrimSpace(name)
	if name == "" {
		return "", false
	}
	if filepath.IsAbs(name) || strings.ContainsAny(name, `/\`) {
		if isExecutableFile(name) {
			return name, true
		}
		return "", false
	}

	home, _ := os.UserHomeDir()
	var preferred []string
	preferred = append(preferred, extraDirs...)
	switch strings.ToLower(name) {
	case "grok":
		if d := strings.TrimSpace(os.Getenv("GROK_BIN_DIR")); d != "" {
			preferred = append(preferred, d)
		}
		if ghome := strings.TrimSpace(os.Getenv("GROK_HOME")); ghome != "" {
			preferred = append(preferred, filepath.Join(ghome, "bin"))
		}
		if home != "" {
			preferred = append(preferred, filepath.Join(home, ".grok", "bin"))
		}
	case "claude":
		if home != "" {
			preferred = append(preferred, filepath.Join(home, ".claude", "local"))
		}
	case "opencode":
		if home != "" {
			preferred = append(preferred, filepath.Join(home, ".opencode", "bin"))
		}
	case "kimi":
		preferred = append(preferred, kimiNativeInstallBinDirs(home)...)
		if home != "" {
			preferred = append(preferred, filepath.Join(home, ".kimi", "bin"))
		}
	case "agy":
		if local := os.Getenv("LOCALAPPDATA"); goruntime.GOOS == "windows" && local != "" {
			preferred = append(preferred, filepath.Join(local, "agy", "bin"))
		} else if home != "" {
			preferred = append(preferred, filepath.Join(home, ".local", "bin"))
		}
	case "cursor-agent":
		if goruntime.GOOS == "windows" {
			if localAppData := strings.TrimSpace(os.Getenv("LOCALAPPDATA")); localAppData != "" {
				preferred = append(preferred, filepath.Join(localAppData, "cursor-agent"))
			}
		} else if home != "" {
			preferred = append(preferred, filepath.Join(home, ".local", "bin"))
		}
	case "traecli", "traex", "trae-cli":
		if goruntime.GOOS == "windows" {
			if localAppData := strings.TrimSpace(os.Getenv("LOCALAPPDATA")); localAppData != "" {
				preferred = append(preferred,
					filepath.Join(localAppData, "Programs", "TraeCLI", "bin"),
					filepath.Join(localAppData, "TraeCLI", "current"),
				)
			}
		}
		if home != "" {
			preferred = append(preferred,
				filepath.Join(home, ".local", "bin"),
				filepath.Join(home, ".local", "share", "traecli", "current"),
			)
		}
	case "devin":
		if home != "" {
			preferred = append(preferred, filepath.Join(home, ".local", "share", "devin", "cli", "bin"))
		}
		if goruntime.GOOS == "windows" {
			if localAppData := strings.TrimSpace(os.Getenv("LOCALAPPDATA")); localAppData != "" {
				preferred = append(preferred, filepath.Join(localAppData, "devin", "cli", "bin"))
			}
		}
	case "codearts":
		if cfg := strings.TrimSpace(os.Getenv("KERNEL_CONFIG_DIR")); cfg != "" {
			preferred = append(preferred,
				filepath.Join(cfg, "installers", "bin"),
				filepath.Join(cfg, "installers"),
			)
		}
		if home != "" {
			preferred = append(preferred,
				filepath.Join(home, ".codeartsdoer", "installers", "bin"),
				filepath.Join(home, ".codeartsdoer", "installers"),
			)
			if goruntime.GOOS != "windows" {
				preferred = append(preferred, filepath.Join(home, ".local", "bin"))
			}
		}
	}

	checked := make(map[string]bool, len(preferred)+16)
	// 1. Official / preferred installer directories first (e.g. ~/.grok/bin beats stray npm grok.cmd).
	if p, ok := findBinaryInDirsSeen(name, preferred, checked); ok {
		return p, true
	}

	// 2. Standard PATH lookup.
	if p, err := exec.LookPath(name); err == nil && p != "" {
		return p, true
	}
	for _, dir := range filepath.SplitList(os.Getenv("PATH")) {
		if dir = strings.TrimSpace(dir); dir != "" {
			checked[procutil.PathKey(filepath.Clean(dir))] = true
		}
	}

	// 3. Live OS user/machine PATH (Windows registry Path or Unix login-shell PATH).
	if regOrShellDirs := platformExtraPATHDirs(); len(regOrShellDirs) > 0 {
		if p, ok := findBinaryInDirsSeen(name, regOrShellDirs, checked); ok {
			return p, true
		}
	}

	// 4. Common user / package-manager / version-manager bin directories omitted in minimal daemon or GUI app PATH.
	return findBinaryInDirsSeen(name, collectFallbackBinDirs(home), checked)
}

// kimiNativeInstallBinDirs returns the official Kimi Code installer bin directories
// (custom KIMI_INSTALL_DIR and default ~/.kimi-code) in priority order.
func kimiNativeInstallBinDirs(home string) []string {
	var dirs []string
	if custom := strings.TrimSpace(os.Getenv("KIMI_INSTALL_DIR")); custom != "" {
		dirs = append(dirs, filepath.Join(custom, "bin"))
	}
	if home != "" {
		dirs = append(dirs, filepath.Join(home, ".kimi-code", "bin"))
	}
	return dirs
}

// IsKimiNativeInstallPath reports whether path is inside an official Kimi Code
// native install directory (KIMI_INSTALL_DIR/bin or ~/.kimi-code/bin).
func IsKimiNativeInstallPath(path string) bool {
	home, _ := os.UserHomeDir()
	parentInfo, err := os.Stat(filepath.Dir(filepath.FromSlash(path)))
	if err != nil || !parentInfo.IsDir() {
		return false
	}
	for _, dir := range kimiNativeInstallBinDirs(home) {
		dirInfo, err := os.Stat(dir)
		if err != nil || !dirInfo.IsDir() {
			continue
		}
		if os.SameFile(parentInfo, dirInfo) {
			return true
		}
	}
	return false
}

func collectFallbackBinDirs(home string) []string {
	var fallbackDirs []string
	if home != "" {
		fallbackDirs = append(fallbackDirs,
			filepath.Join(home, ".local", "bin"),
			filepath.Join(home, ".local", "share", "mise", "shims"),
			filepath.Join(home, ".asdf", "shims"),
			filepath.Join(home, ".volta", "bin"),
			filepath.Join(home, ".fnm", "aliases", "default", "bin"),
			filepath.Join(home, ".local", "share", "fnm", "aliases", "default", "bin"),
			filepath.Join(home, ".bun", "bin"),
			filepath.Join(home, ".npm-global", "bin"),
			filepath.Join(home, ".npm-packages", "bin"),
			filepath.Join(home, ".yarn", "bin"),
			filepath.Join(home, ".config", "yarn", "global", "node_modules", ".bin"),
			filepath.Join(home, ".cargo", "bin"),
			filepath.Join(home, "bin"),
		)
		switch goruntime.GOOS {
		case "darwin":
			fallbackDirs = append(fallbackDirs,
				filepath.Join(home, "Library", "Application Support", "fnm", "aliases", "default", "bin"),
				filepath.Join(home, "Library", "pnpm"),
			)
		case "windows":
			if appData := strings.TrimSpace(os.Getenv("APPDATA")); appData != "" {
				fallbackDirs = append(fallbackDirs,
					filepath.Join(appData, "npm"),
					filepath.Join(appData, "fnm", "aliases", "default"),
				)
			}
			if localAppData := strings.TrimSpace(os.Getenv("LOCALAPPDATA")); localAppData != "" {
				fallbackDirs = append(fallbackDirs,
					filepath.Join(localAppData, "agy", "bin"),
					filepath.Join(localAppData, "Programs", "OpenAI", "Codex", "bin"),
					filepath.Join(localAppData, "pnpm"),
					filepath.Join(localAppData, "Volta", "bin"),
					filepath.Join(localAppData, "Yarn", "bin"),
					filepath.Join(localAppData, "mise", "shims"),
					filepath.Join(localAppData, "fnm", "aliases", "default"),
					filepath.Join(localAppData, "Programs", "claude"),
					filepath.Join(localAppData, "Microsoft", "WinGet", "Links"),
				)
			}
			if pnpmHome := strings.TrimSpace(os.Getenv("PNPM_HOME")); pnpmHome != "" {
				fallbackDirs = append(fallbackDirs, pnpmHome)
			}
			fallbackDirs = append(fallbackDirs, filepath.Join(home, "scoop", "shims"))
		default:
			fallbackDirs = append(fallbackDirs, filepath.Join(home, ".local", "share", "pnpm"))
		}
		fallbackDirs = append(fallbackDirs, npmrcPrefixBinDirs(home)...)
		fallbackDirs = append(fallbackDirs, nvmNodeBinDirs(home)...)
		fallbackDirs = append(fallbackDirs, fnmNodeBinDirs(home)...)
		fallbackDirs = append(fallbackDirs, miseNodeBinDirs(home)...)
	}
	if pathIncludesSystemDirs(os.Getenv("PATH")) {
		if goruntime.GOOS == "windows" {
			if progFiles := strings.TrimSpace(os.Getenv("ProgramFiles")); progFiles != "" {
				fallbackDirs = append(fallbackDirs, filepath.Join(progFiles, "nodejs"))
			}
			if progData := strings.TrimSpace(os.Getenv("ProgramData")); progData != "" {
				fallbackDirs = append(fallbackDirs, filepath.Join(progData, "chocolatey", "bin"))
			}
			fallbackDirs = append(fallbackDirs, `C:\nvm4w\nodejs`)
		} else {
			fallbackDirs = append(fallbackDirs, "/opt/homebrew/bin", "/usr/local/bin")
		}
	}
	return fallbackDirs
}

// npmrcPrefixBinDirs inspects NPM_CONFIG_PREFIX and ~/.npmrc for custom global npm prefix paths
// (very common on Windows where users configure e.g. `prefix=D:\nodejs\node_global`).
func npmrcPrefixBinDirs(home string) []string {
	var prefixes []string
	addPrefix := func(p string) {
		p = strings.Trim(strings.TrimSpace(p), `"'`)
		if p == "" {
			return
		}
		if strings.HasPrefix(p, "~/") || strings.HasPrefix(p, `~\`) {
			if home != "" {
				p = filepath.Join(home, p[2:])
			}
		} else if p == "~" && home != "" {
			p = home
		}
		prefixes = append(prefixes, p)
	}
	if envPrefix := strings.TrimSpace(os.Getenv("NPM_CONFIG_PREFIX")); envPrefix != "" {
		addPrefix(envPrefix)
	}
	if home != "" {
		if p := parseNpmrcPrefixFile(filepath.Join(home, ".npmrc")); p != "" {
			addPrefix(p)
		}
	}
	if goruntime.GOOS == "windows" {
		if appData := strings.TrimSpace(os.Getenv("APPDATA")); appData != "" {
			if p := parseNpmrcPrefixFile(filepath.Join(appData, "npm", "etc", "npmrc")); p != "" {
				addPrefix(p)
			}
		}
	}
	var out []string
	seen := map[string]bool{}
	for _, p := range prefixes {
		cands := []string{filepath.Join(p, "bin")}
		if goruntime.GOOS == "windows" {
			// On Windows npm installs global shims directly inside <prefix> (not <prefix>\bin).
			cands = []string{p, filepath.Join(p, "bin")}
		}
		for _, c := range cands {
			clean := filepath.Clean(c)
			key := procutil.PathKey(clean)
			if !seen[key] {
				seen[key] = true
				out = append(out, clean)
			}
		}
	}
	return out
}

func parseNpmrcPrefixFile(path string) string {
	raw, err := os.ReadFile(path)
	if err != nil {
		return ""
	}
	for _, ln := range strings.Split(string(raw), "\n") {
		ln = strings.TrimSpace(ln)
		if ln == "" || strings.HasPrefix(ln, "#") || strings.HasPrefix(ln, ";") {
			continue
		}
		k, v, ok := strings.Cut(ln, "=")
		if ok && strings.EqualFold(strings.TrimSpace(k), "prefix") {
			if val := strings.Trim(strings.TrimSpace(v), `"'`); val != "" {
				return val
			}
		}
	}
	return ""
}

// scanVersionSubdirs lists versioned child directories under root (sorted newest-first),
// appending optional relative subPath (e.g. "bin" or "installation/bin").
func scanVersionSubdirs(root, subPath string) []string {
	entries, err := os.ReadDir(root)
	if err != nil || len(entries) == 0 {
		return nil
	}
	names := make([]string, 0, len(entries))
	for _, e := range entries {
		if e.IsDir() {
			names = append(names, e.Name())
		}
	}
	sort.Slice(names, func(i, j int) bool {
		return compareVersionDesc(names[i], names[j])
	})
	out := make([]string, 0, len(names))
	for _, n := range names {
		dir := filepath.Join(root, n)
		if subPath != "" {
			dir = filepath.Join(dir, subPath)
		}
		out = append(out, dir)
	}
	return out
}

// nvmNodeBinDirs returns installed nvm / nvm-windows Node version bin directories sorted newest-first.
func nvmNodeBinDirs(home string) []string {
	var out []string
	seen := map[string]bool{}
	add := func(dir string) {
		dir = strings.TrimSpace(dir)
		if dir == "" {
			return
		}
		clean := filepath.Clean(dir)
		key := procutil.PathKey(clean)
		if !seen[key] {
			seen[key] = true
			out = append(out, clean)
		}
	}

	if goruntime.GOOS == "windows" {
		if sym := strings.TrimSpace(os.Getenv("NVM_SYMLINK")); sym != "" {
			add(sym)
		}
		var winRoots []string
		if nvmHome := strings.TrimSpace(os.Getenv("NVM_HOME")); nvmHome != "" {
			winRoots = append(winRoots, nvmHome)
		}
		if appData := strings.TrimSpace(os.Getenv("APPDATA")); appData != "" {
			winRoots = append(winRoots, filepath.Join(appData, "nvm"))
		}
		if localAppData := strings.TrimSpace(os.Getenv("LOCALAPPDATA")); localAppData != "" {
			winRoots = append(winRoots, filepath.Join(localAppData, "nvm"))
		}
		for _, r := range winRoots {
			for _, d := range scanVersionSubdirs(r, "") {
				add(d)
			}
		}
	}

	var roots []string
	if home != "" {
		roots = append(roots, filepath.Join(home, ".nvm"))
	}
	if nvmDir := strings.TrimSpace(os.Getenv("NVM_DIR")); nvmDir != "" && pathIncludesSystemDirs(os.Getenv("PATH")) {
		roots = append(roots, nvmDir)
	}
	for _, nvmDir := range roots {
		for _, d := range scanVersionSubdirs(filepath.Join(nvmDir, "versions", "node"), "bin") {
			add(d)
		}
	}
	return out
}

// fnmNodeBinDirs discovers versioned Node installations managed by fnm (including when no default alias exists).
func fnmNodeBinDirs(home string) []string {
	var roots []string
	sub := filepath.Join("installation", "bin")
	if goruntime.GOOS == "windows" {
		sub = "installation"
		if fnmDir := strings.TrimSpace(os.Getenv("FNM_DIR")); fnmDir != "" {
			roots = append(roots, filepath.Join(fnmDir, "node-versions"))
		}
		if appData := strings.TrimSpace(os.Getenv("APPDATA")); appData != "" {
			roots = append(roots, filepath.Join(appData, "fnm", "node-versions"))
		}
		if localAppData := strings.TrimSpace(os.Getenv("LOCALAPPDATA")); localAppData != "" {
			roots = append(roots, filepath.Join(localAppData, "fnm", "node-versions"))
		}
	} else {
		if fnmDir := strings.TrimSpace(os.Getenv("FNM_DIR")); fnmDir != "" && pathIncludesSystemDirs(os.Getenv("PATH")) {
			roots = append(roots, filepath.Join(fnmDir, "node-versions"))
		}
		if home != "" {
			roots = append(roots,
				filepath.Join(home, ".fnm", "node-versions"),
				filepath.Join(home, ".local", "share", "fnm", "node-versions"),
			)
			if goruntime.GOOS == "darwin" {
				roots = append(roots, filepath.Join(home, "Library", "Application Support", "fnm", "node-versions"))
			}
		}
	}
	var out []string
	seen := map[string]bool{}
	for _, r := range roots {
		for _, d := range scanVersionSubdirs(r, sub) {
			key := procutil.PathKey(d)
			if !seen[key] {
				seen[key] = true
				out = append(out, d)
			}
		}
	}
	return out
}

// miseNodeBinDirs discovers mise-managed Node installations (even when shims are not used).
func miseNodeBinDirs(home string) []string {
	var out []string
	seen := map[string]bool{}
	add := func(d string) {
		key := procutil.PathKey(d)
		if !seen[key] {
			seen[key] = true
			out = append(out, d)
		}
	}
	if goruntime.GOOS == "windows" {
		if localAppData := strings.TrimSpace(os.Getenv("LOCALAPPDATA")); localAppData != "" {
			for _, d := range scanVersionSubdirs(filepath.Join(localAppData, "mise", "installs", "node"), "") {
				add(d)
			}
		}
		if home != "" {
			for _, d := range scanVersionSubdirs(filepath.Join(home, ".local", "share", "mise", "installs", "node"), "") {
				add(d)
			}
		}
		return out
	}
	if home != "" {
		for _, d := range scanVersionSubdirs(filepath.Join(home, ".local", "share", "mise", "installs", "node"), "bin") {
			add(d)
		}
	}
	return out
}

func compareVersionDesc(a, b string) bool {
	pa := parseNumericVersion(a)
	pb := parseNumericVersion(b)
	for i := 0; i < len(pa) && i < len(pb); i++ {
		if pa[i] != pb[i] {
			return pa[i] > pb[i]
		}
	}
	return a > b
}

func parseNumericVersion(s string) [3]int {
	s = strings.TrimPrefix(strings.TrimSpace(s), "v")
	if idx := strings.IndexAny(s, "-+"); idx >= 0 {
		s = s[:idx]
	}
	parts := strings.Split(s, ".")
	var out [3]int
	for i := 0; i < len(parts) && i < 3; i++ {
		out[i], _ = strconv.Atoi(parts[i])
	}
	return out
}

// pathIncludesSystemDirs guards host-wide registry/login-shell/system fallbacks so real
// LaunchAgent/systemd/Explorer processes discover user CLIs while synthetic isolated test
// PATHs (e.g. t.Setenv("PATH", tempBinDir)) never leak host binaries.
func pathIncludesSystemDirs(pathEnv string) bool {
	for _, seg := range filepath.SplitList(pathEnv) {
		trimmed := strings.TrimSpace(seg)
		if trimmed == "" {
			continue
		}
		if goruntime.GOOS == "windows" {
			low := strings.ToLower(strings.TrimRight(strings.ReplaceAll(trimmed, "/", `\`), `\`))
			if strings.HasSuffix(low, `\system32`) || strings.HasSuffix(low, `\windows`) {
				return true
			}
			continue
		}
		switch filepath.Clean(trimmed) {
		case "/usr/bin", "/bin":
			return true
		}
	}
	return false
}

func findBinaryInDirs(name string, dirs []string) (string, bool) {
	return findBinaryInDirsSeen(name, dirs, nil)
}

func findBinaryInDirsSeen(name string, dirs []string, seen map[string]bool) (string, bool) {
	candidates := []string{name}
	if goruntime.GOOS == "windows" && filepath.Ext(name) == "" {
		candidates = []string{name + ".exe", name + ".cmd", name + ".bat", name}
	}
	if seen == nil {
		seen = make(map[string]bool, len(dirs))
	}
	for _, dir := range dirs {
		dir = strings.TrimSpace(dir)
		if dir == "" {
			continue
		}
		clean := filepath.Clean(dir)
		key := procutil.PathKey(clean)
		if seen[key] {
			continue
		}
		seen[key] = true
		if len(candidates) > 1 {
			if st, err := os.Stat(clean); err != nil || !st.IsDir() {
				continue
			}
		}
		for _, cand := range candidates {
			p := filepath.Join(clean, cand)
			if isExecutableFile(p) {
				return p, true
			}
		}
	}
	return "", false
}

// ResolveProbeCommand returns the executable and argument vector for invoking binPath
// with args in a non-interactive probe. On Windows, Node.js scripts (.cjs/.mjs/.js) cannot
// be executed directly via CreateProcess (no shebang support), so they are launched via node.
func ResolveProbeCommand(binPath string, args ...string) (string, []string) {
	if goruntime.GOOS == "windows" {
		switch strings.ToLower(filepath.Ext(strings.TrimSpace(binPath))) {
		case ".cjs", ".mjs", ".js":
			if nodeBin, ok := ResolveCLIBinary("node"); ok && nodeBin != "" {
				out := make([]string, 0, len(args)+1)
				out = append(out, binPath)
				out = append(out, args...)
				return nodeBin, out
			}
		}
	}
	return binPath, args
}

func isExecutableFile(p string) bool {
	st, err := os.Stat(p)
	if err != nil || st.IsDir() {
		return false
	}
	if goruntime.GOOS == "windows" {
		return true
	}
	return st.Mode().Perm()&0o111 != 0
}
