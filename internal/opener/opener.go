// Package opener validates external targets and hands them to the host OS.
package opener

import (
	"errors"
	"fmt"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"unicode"

	"github.com/meow-club/clowder-ai-air/internal/procutil"
)

type URLOptions struct {
	// BrowserID is reserved for a detected browser. Only the system default is supported today.
	BrowserID string
}

// ValidateURL is also used at API boundaries before calling injected handlers.
func ValidateURL(raw string) (string, error) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" || len(trimmed) > 4096 || strings.IndexFunc(raw, unicode.IsControl) >= 0 {
		return "", errors.New("invalid URL")
	}
	u, err := url.Parse(trimmed)
	if err != nil {
		return "", fmt.Errorf("invalid URL: %w", err)
	}
	switch strings.ToLower(u.Scheme) {
	case "http", "https":
		if strings.TrimSpace(u.Hostname()) == "" {
			return "", errors.New("URL host is required")
		}
	case "mailto", "tel":
		if strings.TrimSpace(u.Opaque) == "" && strings.TrimSpace(u.Path) == "" {
			return "", errors.New("URL target is required")
		}
	default:
		return "", fmt.Errorf("unsupported URL scheme %q", u.Scheme)
	}

	normalized := u.String()
	if len(normalized) > 4096 {
		return "", errors.New("URL too long")
	}
	return normalized, nil
}

func OpenURL(rawURL string, opts URLOptions) error {
	target, err := ValidateURL(rawURL)
	if err != nil {
		return err
	}
	if opts.BrowserID != "" && opts.BrowserID != "system" {
		return fmt.Errorf("browser selection: %w", errors.ErrUnsupported)
	}
	return openURL(target)
}

// blockedDefaultOpenExts prevents accidental execution of scripts, binaries, shortcuts,
// installers, macro documents, and shell launchers when opening files in the OS default
// application (especially via Windows ShellExecuteW and macOS open).
var blockedDefaultOpenExts = map[string]bool{
	// Windows executables, installers, control panel applets, system binaries
	".exe": true,
	".com": true,
	".scr": true,
	".pif": true,
	".cpl": true,
	".msc": true,
	".msi": true,
	".msp": true,
	".mst": true,
	".msu": true,
	".dll": true,
	".ocx": true,
	".sys": true,
	".drv": true,
	".efi": true,

	// Windows batch, HTA, WSH, JScript, VBScript, PowerShell, registry/setup scripts
	".bat":      true,
	".cmd":      true,
	".btm":      true,
	".hta":      true,
	".js":       true,
	".jse":      true,
	".mjs":      true,
	".cjs":      true,
	".vbs":      true,
	".vbe":      true,
	".vb":       true,
	".vbscript": true,
	".ws":       true,
	".wsf":      true,
	".wsh":      true,
	".wsc":      true,
	".sct":      true,
	".ps1":      true,
	".ps1xml":   true,
	".ps2":      true,
	".ps2xml":   true,
	".psc1":     true,
	".psc2":     true,
	".psm1":     true,
	".psd1":     true,
	".cdxml":    true,
	".msh":      true,
	".msh1":     true,
	".msh2":     true,
	".mshxml":   true,
	".msh1xml":  true,
	".msh2xml":  true,
	".inf":      true,
	".ins":      true,
	".isp":      true,
	".reg":      true,
	".rgs":      true,

	// Windows shortcuts, ClickOnce, Shell search/library/settings, help, gadgets, disk images, remote sessions
	".lnk":                true,
	".url":                true,
	".scf":                true,
	".website":            true,
	".application":        true,
	".appref-ms":          true,
	".appx":               true,
	".appxbundle":         true,
	".msix":               true,
	".msixbundle":         true,
	".appinstaller":       true,
	".library-ms":         true,
	".search-ms":          true,
	".searchconnector-ms": true,
	".settingcontent-ms":  true,
	".diagcab":            true,
	".gadget":             true,
	".chm":                true,
	".hlp":                true,
	".iso":                true,
	".img":                true,
	".vhd":                true,
	".vhdx":               true,
	".rdp":                true,
	".ica":                true,
	".ade":                true,
	".adp":                true,
	".mad":                true,
	".maf":                true,
	".mag":                true,
	".mam":                true,
	".maq":                true,
	".mar":                true,
	".mas":                true,
	".mat":                true,
	".mau":                true,
	".mav":                true,
	".maw":                true,
	".mda":                true,
	".mdb":                true,
	".mde":                true,
	".mdt":                true,
	".mdw":                true,
	".mdz":                true,
	".ops":                true,
	".prf":                true,
	".prg":                true,
	".shb":                true,
	".shs":                true,
	".vsmacros":           true,
	".vss":                true,
	".vst":                true,
	".vsw":                true,
	".xnk":                true,

	// Macro-enabled Office documents (standard .docx/.xlsx/.pptx remain allowed)
	".docm": true,
	".dotm": true,
	".xlsm": true,
	".xltm": true,
	".xlam": true,
	".xlsb": true,
	".pptm": true,
	".potm": true,
	".ppam": true,
	".ppsm": true,
	".sldm": true,

	// Cross-platform Java and Python executables/scripts
	".jar":   true,
	".jnlp":  true,
	".war":   true,
	".ear":   true,
	".class": true,
	".py":    true,
	".pyw":   true,
	".pyc":   true,
	".pyo":   true,
	".pyz":   true,
	".pyzw":  true,

	// macOS apps, bundles, installers, scripts, and internet/file location shortcuts
	".app":          true,
	".command":      true,
	".action":       true,
	".workflow":     true,
	".scpt":         true,
	".scptd":        true,
	".applescript":  true,
	".osascript":    true,
	".pkg":          true,
	".mpkg":         true,
	".dmg":          true,
	".terminal":     true,
	".inetloc":      true,
	".webloc":       true,
	".fileloc":      true,
	".mobileconfig": true,
	".prefpane":     true,
	".qlgenerator":  true,
	".kext":         true,
	".dylib":        true,
	".bundle":       true,
	".tool":         true,
	".osx":          true,

	// Unix/Linux shell scripts, packages, desktop entries, and native binaries
	".sh":         true,
	".bash":       true,
	".zsh":        true,
	".csh":        true,
	".tcsh":       true,
	".ksh":        true,
	".fish":       true,
	".dash":       true,
	".run":        true,
	".bin":        true,
	".elf":        true,
	".appimage":   true,
	".desktop":    true,
	".deb":        true,
	".rpm":        true,
	".flatpakref": true,
	".snap":       true,
	".so":         true,
	".out":        true,
}

// blockedDefaultOpenDirExts lists directory bundle extensions (primarily on macOS)
// that the OS launches as executable applications or workflows instead of browsing.
var blockedDefaultOpenDirExts = map[string]bool{
	".app":         true,
	".action":      true,
	".workflow":    true,
	".scptd":       true,
	".mpkg":        true,
	".prefpane":    true,
	".qlgenerator": true,
	".kext":        true,
	".bundle":      true,
}

func isASCIIAlpha(b byte) bool {
	return (b >= 'A' && b <= 'Z') || (b >= 'a' && b <= 'z')
}

// stripWindowsDrivePrefix strips a leading Windows drive prefix (e.g. "C:" or "\\?\C:").
func stripWindowsDrivePrefix(p string) string {
	if len(p) >= 6 &&
		(p[0] == '\\' || p[0] == '/') &&
		(p[1] == '\\' || p[1] == '/') &&
		(p[2] == '?' || p[2] == '.') &&
		(p[3] == '\\' || p[3] == '/') &&
		isASCIIAlpha(p[4]) && p[5] == ':' {
		return p[6:]
	}
	if len(p) >= 2 && isASCIIAlpha(p[0]) && p[1] == ':' {
		return p[2:]
	}
	return p
}

// HasNTFSADS reports whether path contains a colon outside a leading Windows drive prefix,
// which on Windows addresses an NTFS Alternate Data Stream (e.g. "foo.txt:evil.hta" or "probe.hta:stream").
func HasNTFSADS(path string) bool {
	return strings.ContainsRune(stripWindowsDrivePrefix(path), ':')
}

// crossPlatformBase returns the final path segment splitting on both '/' and '\'.
func crossPlatformBase(p string) string {
	rest := stripWindowsDrivePrefix(p)
	rest = strings.TrimRight(rest, `/\`)
	if idx := strings.LastIndexAny(rest, `/\`); idx >= 0 {
		return rest[idx+1:]
	}
	return rest
}

// normalizedDefaultOpenExt extracts the lower-case extension from the final path segment
// after stripping trailing dots, whitespace, and control characters ignored by Windows Win32.
func normalizedDefaultOpenExt(path string) string {
	base := crossPlatformBase(path)
	trimmed := strings.TrimRightFunc(base, func(r rune) bool {
		return r == '.' || unicode.IsSpace(r) || unicode.IsControl(r)
	})
	if trimmed == "" {
		return ""
	}
	return strings.ToLower(filepath.Ext(trimmed))
}

// IsBlockedDefaultOpenExt lets HTTP handlers reject executable/script files and
// NTFS Alternate Data Stream paths before dispatch.
func IsBlockedDefaultOpenExt(path string) bool {
	if HasNTFSADS(path) {
		return true
	}
	return blockedDefaultOpenExts[normalizedDefaultOpenExt(path)]
}

// IsBlockedDefaultOpenDir reports whether a directory path is an executable bundle
// (such as a macOS .app/.workflow/.action/.scptd) or contains an NTFS ADS suffix.
func IsBlockedDefaultOpenDir(path string) bool {
	if HasNTFSADS(path) {
		return true
	}
	return blockedDefaultOpenDirExts[normalizedDefaultOpenExt(path)]
}

func isBlockedPathForType(path string, isDir bool) bool {
	if isDir {
		return IsBlockedDefaultOpenDir(path)
	}
	return IsBlockedDefaultOpenExt(path)
}

func existingPath(absPath string) (string, bool, error) {
	if strings.ContainsRune(absPath, 0) {
		return "", false, errors.New("expected an absolute path without NUL")
	}
	if procutil.IsUNCOrDevicePath(absPath) {
		return "", false, fmt.Errorf("%w: %w", procutil.ErrPathUNCOrDevice, os.ErrPermission)
	}
	if !filepath.IsAbs(absPath) {
		return "", false, errors.New("expected an absolute path without NUL")
	}
	if HasNTFSADS(absPath) {
		return "", false, fmt.Errorf("cannot access alternate data stream path: %w", os.ErrPermission)
	}
	clean := filepath.Clean(absPath)
	if procutil.IsUNCOrDevicePath(clean) {
		return "", false, fmt.Errorf("%w: %w", procutil.ErrPathUNCOrDevice, os.ErrPermission)
	}
	info, err := os.Stat(clean)
	if err != nil {
		return "", false, err
	}
	return clean, info.IsDir(), nil
}

// ValidateDefaultOpenPath verifies absPath and its symlink-resolved real target exist
// and are safe to launch with the OS default application.
func ValidateDefaultOpenPath(absPath string) (string, error) {
	clean, dir, err := existingPath(absPath)
	if err != nil {
		return "", err
	}
	if isBlockedPathForType(clean, dir) {
		return "", fmt.Errorf("cannot open executable file: %w", os.ErrPermission)
	}
	realPath, err := procutil.EvalPath(clean)
	if err != nil {
		return "", err
	}
	if procutil.IsUNCOrDevicePath(realPath) {
		return "", fmt.Errorf("%w: %w", procutil.ErrPathUNCOrDevice, os.ErrPermission)
	}
	realInfo, err := os.Stat(realPath)
	if err != nil {
		return "", err
	}
	if isBlockedPathForType(realPath, realInfo.IsDir()) {
		return "", fmt.Errorf("cannot open executable file: %w", os.ErrPermission)
	}
	return realPath, nil
}

func OpenFile(absPath string) error {
	target, err := ValidateDefaultOpenPath(absPath)
	if err != nil {
		return err
	}
	return openOS(target)
}

func RevealPath(absPath string) error {
	clean, dir, err := existingPath(absPath)
	if err != nil {
		return err
	}
	return revealOS(clean, dir)
}

var ErrBrowserProfileInUse = errors.New("browser profile in use")
var ErrBrowserLaunchFailed = errors.New("browser launch failed")

type LaunchError struct {
	ExitCode uint32
	Err      error
}

func (e *LaunchError) Error() string { return fmt.Sprintf("%v (exit code %d)", e.Err, e.ExitCode) }
func (e *LaunchError) Unwrap() error { return e.Err }

func ErrorCode(err error) string {
	if err == nil {
		return ""
	}
	if errors.Is(err, ErrBrowserProfileInUse) {
		return "browser_profile_in_use"
	}
	return "browser_launch_failed"
}
