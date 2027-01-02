package server

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"os/exec"
	"path/filepath"
	goruntime "runtime"
	"strings"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/procutil"
)

const (
	clipboardPathsReadTimeout = 3 * time.Second
	maxLocalPathsPerOp        = 32
)

var (
	errLocalPickerCanceled    = errors.New("local file picker canceled")
	errLocalPickerUnsupported = errors.New("native local file picker unsupported")
)

// LocalPathItem describes an existing local file or directory path resolved directly
// from the host OS clipboard, native picker, or desktop drag-and-drop without copying bytes.
type LocalPathItem struct {
	Path  string `json:"path"`
	Name  string `json:"name"`
	IsDir bool   `json:"isDir"`
	Size  int64  `json:"size,omitempty"`
}

func (s *Server) handleReadClipboardPaths(w http.ResponseWriter, r *http.Request) {
	if !isLoopbackRequest(r) {
		writeJSON(w, http.StatusOK, map[string]any{
			"paths":       []LocalPathItem{},
			"unsupported": true,
		})
		return
	}

	reader := s.osHooks.readClipboardPaths
	if reader == nil {
		reader = readClipboardPathsOS
	}
	rawPaths, err := reader(r.Context())
	if err != nil {
		if errors.Is(err, errLocalPickerUnsupported) {
			writeJSON(w, http.StatusOK, map[string]any{
				"paths":       []LocalPathItem{},
				"unsupported": true,
			})
			return
		}
		// Degrade gracefully on transient OS clipboard lock/busy errors so paste still falls back.
		writeJSON(w, http.StatusOK, map[string]any{
			"paths": []LocalPathItem{},
		})
		return
	}

	writeJSON(w, http.StatusOK, map[string]any{
		"paths": inspectLocalPaths(rawPaths),
	})
}

func (s *Server) handlePickFiles(w http.ResponseWriter, r *http.Request) {
	if !isLoopbackRequest(r) {
		writeJSON(w, http.StatusOK, map[string]any{
			"paths":       []LocalPathItem{},
			"unsupported": true,
		})
		return
	}

	picker := s.osHooks.pickFiles
	if picker == nil {
		picker = pickLocalFilesOS
	}
	rawPaths, err := picker(r.Context())
	if err != nil {
		switch {
		case errors.Is(err, errLocalPickerCanceled):
			writeJSON(w, http.StatusOK, map[string]any{"canceled": true})
			return
		case errors.Is(err, errLocalPickerUnsupported):
			writeJSON(w, http.StatusOK, map[string]any{"unsupported": true})
			return
		default:
			writeErr(w, http.StatusInternalServerError, err)
			return
		}
	}

	items := inspectLocalPaths(rawPaths)
	if len(items) == 0 {
		writeJSON(w, http.StatusOK, map[string]any{"canceled": true})
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"paths": items,
	})
}

func inspectLocalPaths(rawPaths []string) []LocalPathItem {
	inspected := procutil.InspectLocalPaths(rawPaths, maxLocalPathsPerOp)
	items := make([]LocalPathItem, 0, len(inspected))
	for _, info := range inspected {
		items = append(items, LocalPathItem{
			Path:  info.Path,
			Name:  info.Name,
			IsDir: info.IsDir,
			Size:  info.Size,
		})
	}
	return items
}

const macClipboardPathsJXA = `
ObjC.import("AppKit");
const pb = $.NSPasteboard.generalPasteboard;
const classes = $.NSArray.arrayWithObject($.NSURL.class);
const opts = $.NSDictionary.dictionaryWithObjectForKey($(true), $.NSPasteboardURLReadingFileURLsOnlyKey);
const urls = pb.readObjectsForClassesOptions(classes, opts);
const out = [];
if (urls && urls.count) {
  for (let i = 0; i < urls.count; i++) {
    const u = urls.objectAtIndex(i);
    if (u && u.isFileURL) {
      const p = ObjC.unwrap(u.path);
      if (p) out.push(p);
    }
  }
}
JSON.stringify(out);
`

func windowsClipboardPathsScript() string {
	return `[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; ` +
		`Add-Type -AssemblyName System.Windows.Forms; ` +
		`$list = [System.Windows.Forms.Clipboard]::GetFileDropList(); ` +
		`if ($list -ne $null) { foreach ($p in $list) { [Console]::Out.WriteLine($p) } }`
}

func windowsFilePickerScript() string {
	return `[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; ` +
		`Add-Type -AssemblyName System.Windows.Forms; ` +
		`$owner = New-Object System.Windows.Forms.Form; ` +
		`$owner.TopMost = $true; ` +
		`$owner.StartPosition = 'CenterScreen'; ` +
		`$f = New-Object System.Windows.Forms.OpenFileDialog; ` +
		`$f.Title = '选择本地文件'; ` +
		`$f.Multiselect = $true; ` +
		`if ($f.ShowDialog($owner) -eq [System.Windows.Forms.DialogResult]::OK) { ` +
		`foreach ($p in $f.FileNames) { [Console]::Out.WriteLine($p) } }; ` +
		`$owner.Dispose()`
}

const macFilePickerAppleScript = `
set chosen to choose file with prompt "选择本地文件" with multiple selections allowed
set out to ""
repeat with f in chosen
  set out to out & (POSIX path of f) & linefeed
end repeat
return out
`

func readClipboardPathsOS(ctx context.Context) ([]string, error) {
	ctx, cancel := context.WithTimeout(ctx, clipboardPathsReadTimeout)
	defer cancel()

	switch goruntime.GOOS {
	case "darwin":
		cmd := procutil.CommandContext(ctx, "osascript", "-l", "JavaScript", "-e", macClipboardPathsJXA)
		out, err := cmd.Output()
		if err != nil {
			return nil, fmt.Errorf("read macOS clipboard paths: %w", err)
		}
		var paths []string
		if err := json.Unmarshal(bytesTrimSpace(out), &paths); err != nil {
			return nil, fmt.Errorf("parse macOS clipboard paths: %w", err)
		}
		return paths, nil

	case "windows":
		cmd := procutil.CommandContext(ctx, "powershell", "-NoProfile", "-STA", "-Command", windowsClipboardPathsScript())
		out, err := cmd.Output()
		if err != nil {
			return nil, fmt.Errorf("read Windows clipboard paths: %w", err)
		}
		return splitNonEmptyLines(string(out)), nil

	case "linux":
		if bin, err := exec.LookPath("wl-paste"); err == nil {
			out, err := procutil.CommandContext(ctx, bin, "--no-newline", "--type", "text/uri-list").Output()
			if err == nil {
				return parseFileURIList(string(out)), nil
			}
		}
		if bin, err := exec.LookPath("xclip"); err == nil {
			out, err := procutil.CommandContext(ctx, bin, "-o", "-selection", "clipboard", "-t", "text/uri-list").Output()
			if err == nil {
				return parseFileURIList(string(out)), nil
			}
			// xclip exits non-zero when clipboard does not offer text/uri-list (e.g. plain text or image).
			return nil, nil
		}
		return nil, errLocalPickerUnsupported

	default:
		return nil, errLocalPickerUnsupported
	}
}

func pickLocalFilesOS(ctx context.Context) ([]string, error) {
	switch goruntime.GOOS {
	case "darwin":
		cmd := procutil.CommandContext(ctx, "osascript", "-e", macFilePickerAppleScript)
		out, err := cmd.CombinedOutput()
		if err != nil {
			msg := strings.TrimSpace(string(out))
			if strings.Contains(msg, "-128") || strings.Contains(strings.ToLower(msg), "user canceled") {
				return nil, errLocalPickerCanceled
			}
			return nil, fmt.Errorf("open Finder file picker: %s", msg)
		}
		paths := splitNonEmptyLines(string(out))
		if len(paths) == 0 {
			return nil, errLocalPickerCanceled
		}
		return paths, nil

	case "windows":
		cmd := procutil.CommandContext(ctx, "powershell", "-NoProfile", "-STA", "-Command", windowsFilePickerScript())
		out, err := cmd.CombinedOutput()
		if err != nil {
			return nil, fmt.Errorf("open Windows file picker: %s", strings.TrimSpace(string(out)))
		}
		paths := splitNonEmptyLines(string(out))
		if len(paths) == 0 {
			return nil, errLocalPickerCanceled
		}
		return paths, nil

	case "linux":
		if bin, err := exec.LookPath("zenity"); err == nil {
			out, err := procutil.CommandContext(ctx, bin, "--file-selection", "--multiple", "--separator=\n", "--title=选择本地文件").Output()
			if err != nil {
				var exitErr *exec.ExitError
				if errors.As(err, &exitErr) && exitErr.ExitCode() == 1 {
					return nil, errLocalPickerCanceled
				}
				return nil, fmt.Errorf("open zenity file picker: %w", err)
			}
			paths := splitNonEmptyLines(string(out))
			if len(paths) == 0 {
				return nil, errLocalPickerCanceled
			}
			return paths, nil
		}
		if bin, err := exec.LookPath("kdialog"); err == nil {
			out, err := procutil.CommandContext(ctx, bin, "--getopenfilename", "--multiple", "--separate-output").Output()
			if err != nil {
				var exitErr *exec.ExitError
				if errors.As(err, &exitErr) && exitErr.ExitCode() == 1 {
					return nil, errLocalPickerCanceled
				}
				return nil, fmt.Errorf("open kdialog file picker: %w", err)
			}
			paths := splitNonEmptyLines(string(out))
			if len(paths) == 0 {
				return nil, errLocalPickerCanceled
			}
			return paths, nil
		}
		return nil, errLocalPickerUnsupported

	default:
		return nil, errLocalPickerUnsupported
	}
}

func pickLocalFolderOS(ctx context.Context) (string, error) {
	switch goruntime.GOOS {
	case "darwin":
		cmd := procutil.CommandContext(
			ctx,
			"osascript",
			"-e",
			`POSIX path of (choose folder with prompt "选择本地文件夹")`,
		)
		out, err := cmd.CombinedOutput()
		if err != nil {
			msg := strings.TrimSpace(string(out))
			if strings.Contains(msg, "-128") || strings.Contains(strings.ToLower(msg), "user canceled") {
				return "", errFolderPickerCanceled
			}
			return "", fmt.Errorf("open Finder folder picker: %s", msg)
		}
		picked := strings.TrimSpace(string(out))
		if picked == "" {
			return "", errFolderPickerCanceled
		}
		return filepath.Clean(picked), nil

	case "windows":
		return pickLocalFolderWindows(ctx)

	case "linux":
		if path, err := exec.LookPath("zenity"); err == nil {
			out, err := procutil.CommandContext(ctx, path, "--file-selection", "--directory", "--title=选择本地文件夹").Output()
			if err != nil {
				var exitErr *exec.ExitError
				if errors.As(err, &exitErr) && exitErr.ExitCode() == 1 {
					return "", errFolderPickerCanceled
				}
				return "", fmt.Errorf("open zenity folder picker: %w", err)
			}
			picked := strings.TrimSpace(string(out))
			if picked == "" {
				return "", errFolderPickerCanceled
			}
			return filepath.Clean(picked), nil
		}
		if path, err := exec.LookPath("kdialog"); err == nil {
			out, err := procutil.CommandContext(ctx, path, "--getexistingdirectory").Output()
			if err != nil {
				var exitErr *exec.ExitError
				if errors.As(err, &exitErr) && exitErr.ExitCode() == 1 {
					return "", errFolderPickerCanceled
				}
				return "", fmt.Errorf("open kdialog folder picker: %w", err)
			}
			picked := strings.TrimSpace(string(out))
			if picked == "" {
				return "", errFolderPickerCanceled
			}
			return filepath.Clean(picked), nil
		}
		return "", errFolderPickerUnsupported

	default:
		return "", errFolderPickerUnsupported
	}
}

func bytesTrimSpace(b []byte) []byte {
	return []byte(strings.TrimSpace(string(b)))
}

func splitNonEmptyLines(raw string) []string {
	var out []string
	for _, line := range strings.Split(strings.ReplaceAll(raw, "\r\n", "\n"), "\n") {
		if trimmed := strings.TrimSpace(line); trimmed != "" {
			out = append(out, trimmed)
		}
	}
	return out
}

// parseFileURIList parses RFC 2483 text/uri-list payloads (used by Wayland/X11 file clipboards)
// into local file system paths.
func parseFileURIList(raw string) []string {
	var out []string
	for _, line := range splitNonEmptyLines(raw) {
		if strings.HasPrefix(line, "#") {
			continue
		}
		p, _, ok := procutil.ParseLocalFileURI(line)
		if !ok {
			continue
		}
		out = append(out, p)
	}
	return out
}
