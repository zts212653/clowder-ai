package procutil

import (
	"go/ast"
	"go/parser"
	"go/token"
	"io/fs"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
)

func repoRootDir(t *testing.T) string {
	t.Helper()
	wd, err := os.Getwd()
	if err != nil {
		t.Fatalf("getwd: %v", err)
	}
	// internal/procutil -> repo root
	root := filepath.Clean(filepath.Join(wd, "..", ".."))
	if _, err := os.Stat(filepath.Join(root, "go.mod")); err != nil {
		t.Fatalf("failed to locate repo root from %s: %v", wd, err)
	}
	return root
}

func isUnixOnlyGoFile(path string) bool {
	base := filepath.Base(path)
	return strings.HasSuffix(base, "_unix.go") ||
		strings.HasSuffix(base, "_darwin.go") ||
		strings.HasSuffix(base, "_linux.go")
}

// nonConsoleOrUnixExecLiterals lists literal binary names that either only execute
// on Unix or are Windows GUI-subsystem binaries that never allocate a console window.
var nonConsoleOrUnixExecLiterals = map[string]bool{
	"open":           true,
	"osascript":      true,
	"xdg-open":       true,
	"zenity":         true,
	"kdialog":        true,
	"gdbus":          true,
	"launchctl":      true,
	"systemctl":      true,
	"pgrep":          true,
	"pkill":          true,
	"/usr/sbin/lsof": true,
	"xattr":          true,
	"codesign":       true,
	"hdiutil":        true,
	"/bin/sh":        true,
	"explorer":       true,
	"explorer.exe":   true,
}

// allowedDynamicExecFuncs lists specific functions whose dynamic exec.Command
// target is a GUI executable (desktop app / OS file opener / Linux browser) rather
// than a background console subprocess on Windows.
var allowedDynamicExecFuncs = map[string]bool{
	"cmd/clowder-desktop/main.go:launchDesktopSuccessor": true,
	"internal/updater/retire.go:LaunchDesktopBeside":     true,
	"internal/updater/desktop.go:launchDesktopAppOS":     true,
	"internal/server/server.go:pickLocalFolderOS":        true, // macOS/Linux branches; Windows uses native IFileOpenDialog COM
}

// TestWindowsCompatSubprocessHideAudit is a structural enforcement guard:
// every background exec.Command / exec.CommandContext call reachable on Windows
// must either use procutil.Command* or pass its bound command variable to
// procutil.HideWindow / configureProcessGroup / configureDetachedServer in the
// same function, so GUI desktop builds never flash console black windows.
func TestWindowsCompatSubprocessHideAudit(t *testing.T) {
	root := repoRootDir(t)
	fset := token.NewFileSet()

	for _, top := range []string{"cmd", "internal"} {
		err := filepath.WalkDir(filepath.Join(root, top), func(path string, d fs.DirEntry, walkErr error) error {
			if walkErr != nil {
				return walkErr
			}
			if d.IsDir() {
				if d.Name() == "webdist" || d.Name() == "node_modules" {
					return filepath.SkipDir
				}
				return nil
			}
			if !strings.HasSuffix(path, ".go") || strings.HasSuffix(path, "_test.go") {
				return nil
			}
			rel := filepath.ToSlash(mustRel(t, root, path))
			if strings.HasPrefix(rel, "internal/procutil/") || isUnixOnlyGoFile(path) {
				return nil
			}

			file, err := parser.ParseFile(fset, path, nil, 0)
			if err != nil {
				t.Errorf("parse %s: %v", rel, err)
				return nil
			}

			for _, decl := range file.Decls {
				fn, ok := decl.(*ast.FuncDecl)
				if !ok || fn.Body == nil {
					continue
				}
				auditFuncExecCalls(t, fset, rel, fn.Name.Name, fn.Body)
			}
			return nil
		})
		if err != nil {
			t.Fatalf("walk %s: %v", top, err)
		}
	}
}

func auditFuncExecCalls(t *testing.T, fset *token.FileSet, rel, funcName string, body *ast.BlockStmt) {
	t.Helper()
	if allowedDynamicExecFuncs[rel+":"+funcName] {
		return
	}
	for _, pos := range findUnhiddenExecCalls(body) {
		p := fset.Position(pos)
		t.Errorf("%s:%d (%s): exec.Command* without procutil.HideWindow / procutil.Command* (will flash a console window on Windows)",
			rel, p.Line, funcName)
	}
}

var execHideVarGuards = map[string]bool{
	"configureProcessGroup":   true,
	"configureDetachedServer": true,
}

func isExecCommandCall(call *ast.CallExpr) bool {
	sel, ok := call.Fun.(*ast.SelectorExpr)
	if !ok {
		return false
	}
	id, ok := sel.X.(*ast.Ident)
	return ok && id.Name == "exec" && (sel.Sel.Name == "Command" || sel.Sel.Name == "CommandContext")
}

func isExemptExecLiteral(call *ast.CallExpr) bool {
	sel, ok := call.Fun.(*ast.SelectorExpr)
	if !ok {
		return false
	}
	nameArgIdx := 0
	if sel.Sel.Name == "CommandContext" {
		nameArgIdx = 1
	}
	if len(call.Args) <= nameArgIdx {
		return false
	}
	lit, ok := call.Args[nameArgIdx].(*ast.BasicLit)
	if !ok || lit.Kind != token.STRING {
		return false
	}
	return nonConsoleOrUnixExecLiterals[strings.Trim(lit.Value, "\"`")]
}

func isExecGuardCall(call *ast.CallExpr) bool {
	if len(call.Args) == 0 {
		return false
	}
	switch fun := call.Fun.(type) {
	case *ast.SelectorExpr:
		id, ok := fun.X.(*ast.Ident)
		return ok && id.Name == "procutil" && fun.Sel.Name == "HideWindow"
	case *ast.Ident:
		return execHideVarGuards[fun.Name]
	}
	return false
}

// findUnhiddenExecCalls returns every non-exempt exec.Command /
// exec.CommandContext call in body that is not guarded by a direct
// procutil.HideWindow / configureProcessGroup / configureDetachedServer
// statement following its binding in the same statement list.
//
// Bindings and guards are tracked per statement list only: a guard inside a
// nested block, closure, defer or go statement cannot vouch for an outer
// variable, and same-name variables in sibling branches, closures or shadowing
// scopes are independent. Calls not bound to a single variable (for example
// chained directly into .Run() or used in an if init) are reported.
func findUnhiddenExecCalls(body *ast.BlockStmt) []token.Pos {
	if body == nil {
		return nil
	}
	var violations []token.Pos
	handled := map[*ast.CallExpr]bool{}

	scanStmtList := func(stmts []ast.Stmt) {
		pending := map[string]token.Pos{}
		for _, stmt := range stmts {
			for {
				label, ok := stmt.(*ast.LabeledStmt)
				if !ok {
					break
				}
				stmt = label.Stmt
			}
			switch s := stmt.(type) {
			case *ast.ExprStmt:
				call, ok := s.X.(*ast.CallExpr)
				if !ok || !isExecGuardCall(call) {
					continue
				}
				if arg, ok := call.Args[0].(*ast.Ident); ok {
					delete(pending, arg.Name)
				}
			case *ast.AssignStmt:
				if len(s.Lhs) != len(s.Rhs) {
					continue
				}
				for i, rhs := range s.Rhs {
					call, ok := rhs.(*ast.CallExpr)
					if !ok || !isExecCommandCall(call) {
						continue
					}
					handled[call] = true
					recordExecBinding(pending, s.Lhs[i], call, &violations)
				}
			case *ast.DeclStmt:
				gen, ok := s.Decl.(*ast.GenDecl)
				if !ok || gen.Tok != token.VAR {
					continue
				}
				for _, spec := range gen.Specs {
					vs, ok := spec.(*ast.ValueSpec)
					if !ok || len(vs.Names) != len(vs.Values) {
						continue
					}
					for i, val := range vs.Values {
						call, ok := val.(*ast.CallExpr)
						if !ok || !isExecCommandCall(call) {
							continue
						}
						handled[call] = true
						recordExecBinding(pending, vs.Names[i], call, &violations)
					}
				}
			}
		}
		for _, pos := range pending {
			violations = append(violations, pos)
		}
	}

	ast.Inspect(body, func(n ast.Node) bool {
		switch x := n.(type) {
		case *ast.BlockStmt:
			scanStmtList(x.List)
		case *ast.CaseClause:
			scanStmtList(x.Body)
		case *ast.CommClause:
			scanStmtList(x.Body)
		}
		return true
	})

	ast.Inspect(body, func(n ast.Node) bool {
		call, ok := n.(*ast.CallExpr)
		if !ok || handled[call] || !isExecCommandCall(call) || isExemptExecLiteral(call) {
			return true
		}
		violations = append(violations, call.Pos())
		return true
	})

	slices.Sort(violations)
	deduped := violations[:0]
	for _, pos := range violations {
		if len(deduped) == 0 || deduped[len(deduped)-1] != pos {
			deduped = append(deduped, pos)
		}
	}
	return deduped
}

// recordExecBinding validates a direct `v := / = exec.Command(...)` or
// `var v = exec.Command(...)` binding in the current statement list.
func recordExecBinding(pending map[string]token.Pos, lhs ast.Expr, call *ast.CallExpr, violations *[]token.Pos) {
	if isExemptExecLiteral(call) {
		return
	}
	id, ok := lhs.(*ast.Ident)
	if !ok || id.Name == "_" {
		*violations = append(*violations, call.Pos())
		return
	}
	if prev, ok := pending[id.Name]; ok {
		*violations = append(*violations, prev)
	}
	pending[id.Name] = call.Pos()
}

func TestFindUnhiddenExecCalls(t *testing.T) {
	cases := []struct {
		name    string
		src     string
		wantBad int
	}{
		{
			name: "hidden command variable passes",
			src: `package sample
import (
	"os/exec"
	"clowder/internal/procutil"
)
func good() {
	cmd := exec.Command("go", "version")
	procutil.HideWindow(cmd)
	_ = cmd
}`,
			wantBad: 0,
		},
		{
			name: "hidden sibling does not mask bare exec.Command",
			src: `package sample
import (
	"os/exec"
	"clowder/internal/procutil"
)
func bad() {
	cmd1 := exec.Command("go", "version")
	procutil.HideWindow(cmd1)
	cmd2 := exec.Command("go", "version")
	_ = cmd2
}`,
			wantBad: 1,
		},
		{
			name: "procutil.Command sibling does not mask bare exec.Command",
			src: `package sample
import (
	"os/exec"
	"clowder/internal/procutil"
)
func bad() {
	_ = procutil.Command("go", "version")
	cmd2 := exec.Command("go", "version")
	_ = cmd2
}`,
			wantBad: 1,
		},
		{
			name: "chained exec.Command without variable flagged",
			src: `package sample
import "os/exec"
func bad() {
	_ = exec.Command("go", "version").Run()
}`,
			wantBad: 1,
		},
		{
			name: "process group guard passes",
			src: `package sample
import "os/exec"
func good() {
	cmd := exec.Command("go", "version")
	configureProcessGroup(cmd)
	_ = cmd
}`,
			wantBad: 0,
		},
		{
			name: "detached server guard passes",
			src: `package sample
import "os/exec"
func good() {
	cmd := exec.Command("go", "version")
	configureDetachedServer(cmd)
	_ = cmd
}`,
			wantBad: 0,
		},
		{
			name: "exempt literal passes",
			src: `package sample
import "os/exec"
func good() {
	_ = exec.Command("launchctl", "list").Run()
}`,
			wantBad: 0,
		},
		{
			name: "var decl then guard passes",
			src: `package sample
import (
	"os/exec"
	"clowder/internal/procutil"
)
func good() {
	var cmd = exec.Command("go", "version")
	procutil.HideWindow(cmd)
	_ = cmd
}`,
			wantBad: 0,
		},
		{
			name: "same-name sibling branch without guard flagged",
			src: `package sample
import (
	"os/exec"
	"clowder/internal/procutil"
)
func bad(flag bool) {
	if flag {
		cmd := exec.Command("go", "version")
		procutil.HideWindow(cmd)
		_ = cmd
	} else {
		cmd := exec.Command("go", "version")
		_ = cmd
	}
}`,
			wantBad: 1,
		},
		{
			name: "same-block reassignment without guard flagged",
			src: `package sample
import (
	"os/exec"
	"clowder/internal/procutil"
)
func bad() {
	cmd := exec.Command("go", "version")
	procutil.HideWindow(cmd)
	_ = cmd.Run()

	cmd = exec.Command("git", "status")
	_ = cmd.Run()
}`,
			wantBad: 1,
		},
		{
			name: "closure same-name binding not masked by outer guard",
			src: `package sample
import (
	"os/exec"
	"clowder/internal/procutil"
)
func bad() {
	cmd := exec.Command("go", "version")
	procutil.HideWindow(cmd)
	_ = cmd
	f := func() {
		cmd := exec.Command("git", "status")
		_ = cmd
	}
	_ = f
}`,
			wantBad: 1,
		},
		{
			name: "switch sibling cases same-name guard does not mask",
			src: `package sample
import (
	"os/exec"
	"clowder/internal/procutil"
)
func bad(goos string) {
	switch goos {
	case "a":
		cmd := exec.Command("go", "version")
		procutil.HideWindow(cmd)
	case "b":
		cmd := exec.Command("go", "version")
		_ = cmd
	}
}`,
			wantBad: 1,
		},
		{
			name: "conditional sub-block guard does not clear outer binding",
			src: `package sample
import (
	"os/exec"
	"clowder/internal/procutil"
)
func bad(cond bool) {
	cmd := exec.Command("git", "status")
	if cond {
		procutil.HideWindow(cmd)
	}
	_ = cmd.Run()
}`,
			wantBad: 1,
		},
		{
			name: "defer guard does not clear outer binding",
			src: `package sample
import (
	"os/exec"
	"clowder/internal/procutil"
)
func bad() {
	cmd := exec.Command("git", "status")
	defer procutil.HideWindow(cmd)
	_ = cmd.Run()
}`,
			wantBad: 1,
		},
		{
			name: "go guard does not clear outer binding",
			src: `package sample
import (
	"os/exec"
	"clowder/internal/procutil"
)
func bad() {
	cmd := exec.Command("git", "status")
	go procutil.HideWindow(cmd)
	_ = cmd.Run()
}`,
			wantBad: 1,
		},
		{
			name: "closure guard does not clear outer binding",
			src: `package sample
import (
	"os/exec"
	"clowder/internal/procutil"
)
func bad() {
	cmd := exec.Command("git", "status")
	func() {
		procutil.HideWindow(cmd)
	}()
	_ = cmd.Run()
}`,
			wantBad: 1,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			fset := token.NewFileSet()
			file, err := parser.ParseFile(fset, "sample.go", tc.src, 0)
			if err != nil {
				t.Fatalf("parse sample: %v", err)
			}
			var body *ast.BlockStmt
			for _, decl := range file.Decls {
				if fn, ok := decl.(*ast.FuncDecl); ok && fn.Body != nil {
					body = fn.Body
					break
				}
			}
			if body == nil {
				t.Fatal("sample function not found")
			}
			if got := len(findUnhiddenExecCalls(body)); got != tc.wantBad {
				t.Fatalf("findUnhiddenExecCalls = %d, want %d", got, tc.wantBad)
			}
		})
	}
}

// TestWindowsCompatNoFilepathOnStaticURLAudit prevents regressing the Windows
// white-screen bug where filepath.Clean converted URL '/' into '\' before fs.Stat.
func TestWindowsCompatNoFilepathOnStaticURLAudit(t *testing.T) {
	root := repoRootDir(t)
	fset := token.NewFileSet()
	serverDir := filepath.Join(root, "internal", "server")

	entries, err := os.ReadDir(serverDir)
	if err != nil {
		t.Fatalf("readdir %s: %v", serverDir, err)
	}
	for _, e := range entries {
		if e.IsDir() || !strings.HasSuffix(e.Name(), ".go") || strings.HasSuffix(e.Name(), "_test.go") {
			continue
		}
		full := filepath.Join(serverDir, e.Name())
		file, err := parser.ParseFile(fset, full, nil, 0)
		if err != nil {
			t.Fatalf("parse %s: %v", e.Name(), err)
		}
		for _, decl := range file.Decls {
			fn, ok := decl.(*ast.FuncDecl)
			if !ok || fn.Body == nil {
				continue
			}
			usesFSStat := false
			usesURLPath := false
			var badFilepathPos []token.Pos
			ast.Inspect(fn.Body, func(n ast.Node) bool {
				sel, ok := n.(*ast.SelectorExpr)
				if !ok {
					return true
				}
				if id, ok := sel.X.(*ast.Ident); ok {
					if id.Name == "fs" && sel.Sel.Name == "Stat" {
						usesFSStat = true
					}
					if id.Name == "filepath" && (sel.Sel.Name == "Clean" || sel.Sel.Name == "Join") {
						badFilepathPos = append(badFilepathPos, sel.Pos())
					}
				}
				if sel.Sel.Name == "Path" {
					if inner, ok := sel.X.(*ast.SelectorExpr); ok && inner.Sel.Name == "URL" {
						usesURLPath = true
					}
				}
				return true
			})
			if usesFSStat && usesURLPath && len(badFilepathPos) > 0 {
				pos := fset.Position(badFilepathPos[0])
				t.Errorf("internal/server/%s:%d (%s): do not use filepath.Clean/Join on r.URL.Path before fs.Stat (use path.Clean so Windows does not turn '/' into '\\')",
					e.Name(), pos.Line, fn.Name.Name)
			}
		}
	}
}

// TestWindowsCompatNoIgnoredSymlinkAudit forbids `_ = os.Symlink(...)` in
// cross-platform code; Windows without Developer Mode fails symlinks and must
// handle the error (e.g. fall back to copy).
func TestWindowsCompatNoIgnoredSymlinkAudit(t *testing.T) {
	root := repoRootDir(t)
	fset := token.NewFileSet()

	for _, top := range []string{"cmd", "internal"} {
		err := filepath.WalkDir(filepath.Join(root, top), func(path string, d fs.DirEntry, walkErr error) error {
			if walkErr != nil {
				return walkErr
			}
			if d.IsDir() {
				if d.Name() == "webdist" || d.Name() == "node_modules" {
					return filepath.SkipDir
				}
				return nil
			}
			if !strings.HasSuffix(path, ".go") || strings.HasSuffix(path, "_test.go") || isUnixOnlyGoFile(path) {
				return nil
			}
			rel := filepath.ToSlash(mustRel(t, root, path))
			file, err := parser.ParseFile(fset, path, nil, 0)
			if err != nil {
				t.Errorf("parse %s: %v", rel, err)
				return nil
			}
			ast.Inspect(file, func(n ast.Node) bool {
				assign, ok := n.(*ast.AssignStmt)
				if !ok || len(assign.Lhs) != 1 || len(assign.Rhs) != 1 {
					return true
				}
				lhs, ok := assign.Lhs[0].(*ast.Ident)
				if !ok || lhs.Name != "_" {
					return true
				}
				call, ok := assign.Rhs[0].(*ast.CallExpr)
				if !ok {
					return true
				}
				sel, ok := call.Fun.(*ast.SelectorExpr)
				if !ok {
					return true
				}
				if id, ok := sel.X.(*ast.Ident); ok && id.Name == "os" && sel.Sel.Name == "Symlink" {
					pos := fset.Position(call.Pos())
					t.Errorf("%s:%d: ignoring os.Symlink error breaks Windows without Developer Mode; check error and fall back to copy", rel, pos.Line)
				}
				return true
			})
			return nil
		})
		if err != nil {
			t.Fatalf("walk %s: %v", top, err)
		}
	}
}

// TestWindowsCompatNoRawSyscallErrnoAudit forbids hardcoded numeric syscall.Errno(...)
// literals (e.g. syscall.Errno(10054)) in non-test Go code; platform-specific error
// numbers must use named constants (syscall.WSAECONNRESET, windows.WSAEADDRINUSE, etc.)
// isolated in *_windows.go / *_unix.go files.
func TestWindowsCompatNoRawSyscallErrnoAudit(t *testing.T) {
	root := repoRootDir(t)
	fset := token.NewFileSet()

	for _, top := range []string{"cmd", "internal"} {
		err := filepath.WalkDir(filepath.Join(root, top), func(path string, d fs.DirEntry, walkErr error) error {
			if walkErr != nil {
				return walkErr
			}
			if d.IsDir() {
				if d.Name() == "webdist" || d.Name() == "node_modules" {
					return filepath.SkipDir
				}
				return nil
			}
			if !strings.HasSuffix(path, ".go") || strings.HasSuffix(path, "_test.go") {
				return nil
			}
			rel := filepath.ToSlash(mustRel(t, root, path))
			file, err := parser.ParseFile(fset, path, nil, 0)
			if err != nil {
				t.Errorf("parse %s: %v", rel, err)
				return nil
			}
			for _, pos := range findRawSyscallErrnoLiterals(file) {
				p := fset.Position(pos)
				t.Errorf("%s:%d: do not hardcode numeric syscall.Errno(...); use named platform constants in *_windows.go / *_unix.go files", rel, p.Line)
			}
			return nil
		})
		if err != nil {
			t.Fatalf("walk %s: %v", top, err)
		}
	}
}

func findRawSyscallErrnoLiterals(file *ast.File) []token.Pos {
	var hits []token.Pos
	ast.Inspect(file, func(n ast.Node) bool {
		call, ok := n.(*ast.CallExpr)
		if !ok || len(call.Args) != 1 {
			return true
		}
		sel, ok := call.Fun.(*ast.SelectorExpr)
		if !ok || sel.Sel.Name != "Errno" {
			return true
		}
		id, ok := sel.X.(*ast.Ident)
		if !ok || id.Name != "syscall" {
			return true
		}
		if lit, ok := call.Args[0].(*ast.BasicLit); ok && lit.Kind == token.INT {
			hits = append(hits, call.Pos())
		}
		return true
	})
	return hits
}

func TestFindRawSyscallErrnoLiteralsDetectsMagicNumbers(t *testing.T) {
	fset := token.NewFileSet()
	src := `package sample
import (
	"errors"
	"syscall"
)
func bad(err error) bool {
	return errors.Is(err, syscall.Errno(10054)) || errors.Is(err, syscall.Errno(0x2746))
}
func good(err error) bool {
	return errors.Is(err, syscall.ECONNRESET)
}
`
	file, err := parser.ParseFile(fset, "sample.go", src, 0)
	if err != nil {
		t.Fatalf("parse sample: %v", err)
	}
	if hits := findRawSyscallErrnoLiterals(file); len(hits) != 2 {
		t.Fatalf("hits = %d, want 2", len(hits))
	}
}

func mustRel(t *testing.T, base, target string) string {
	t.Helper()
	rel, err := filepath.Rel(base, target)
	if err != nil {
		t.Fatalf("rel(%s, %s): %v", base, target, err)
	}
	return rel
}
