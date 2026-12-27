package procutil

import (
	"go/ast"
	"go/parser"
	"go/token"
	"io/fs"
	"path/filepath"
	"strings"
	"sync"
	"testing"
)

type parsedRepoGoFile struct {
	rel      string
	unixOnly bool
	file     *ast.File
}

var (
	repoGoASTOnce   sync.Once
	repoGoASTFset   *token.FileSet
	repoGoASTFiles  []parsedRepoGoFile
	repoGoASTErrs   []string
	repoGoASTWalkEr error
)

func loadRepoGoASTs(t *testing.T) (*token.FileSet, []parsedRepoGoFile) {
	t.Helper()
	root := repoRootDir(t)
	repoGoASTOnce.Do(func() {
		fset := token.NewFileSet()
		var files []parsedRepoGoFile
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
				relPath, relErr := filepath.Rel(root, path)
				if relErr != nil {
					return relErr
				}
				rel := filepath.ToSlash(relPath)
				file, parseErr := parser.ParseFile(fset, path, nil, 0)
				if parseErr != nil {
					repoGoASTErrs = append(repoGoASTErrs, "parse "+rel+": "+parseErr.Error())
					return nil
				}
				files = append(files, parsedRepoGoFile{
					rel:      rel,
					unixOnly: isUnixOnlyGoFile(path),
					file:     file,
				})
				return nil
			})
			if err != nil {
				repoGoASTWalkEr = err
				return
			}
		}
		repoGoASTFset = fset
		repoGoASTFiles = files
	})
	if repoGoASTWalkEr != nil {
		t.Fatalf("walk repo go files: %v", repoGoASTWalkEr)
	}
	for _, msg := range repoGoASTErrs {
		t.Error(msg)
	}
	return repoGoASTFset, repoGoASTFiles
}

func walkCrossPlatformGoFiles(t *testing.T, fn func(rel string, fset *token.FileSet, file *ast.File)) {
	t.Helper()
	fset, files := loadRepoGoASTs(t)
	for _, entry := range files {
		if entry.unixOnly || strings.HasPrefix(entry.rel, "internal/procutil/") {
			continue
		}
		fn(entry.rel, fset, entry.file)
	}
}

func findPkgCallPositions(file *ast.File, importPath, defaultPkgName, funcName string) []token.Pos {
	pkgNames := map[string]bool{}
	for _, imp := range file.Imports {
		if imp.Path == nil || strings.Trim(imp.Path.Value, `"`) != importPath {
			continue
		}
		if imp.Name != nil {
			if imp.Name.Name != "_" && imp.Name.Name != "." {
				pkgNames[imp.Name.Name] = true
			}
		} else {
			pkgNames[defaultPkgName] = true
		}
	}
	if len(pkgNames) == 0 {
		return nil
	}
	var hits []token.Pos
	ast.Inspect(file, func(n ast.Node) bool {
		call, ok := n.(*ast.CallExpr)
		if !ok {
			return true
		}
		sel, ok := call.Fun.(*ast.SelectorExpr)
		if !ok || sel.Sel.Name != funcName {
			return true
		}
		if id, ok := sel.X.(*ast.Ident); ok && pkgNames[id.Name] {
			hits = append(hits, call.Pos())
		}
		return true
	})
	return hits
}

func findOSCallPositions(file *ast.File, funcName string) []token.Pos {
	return findPkgCallPositions(file, "os", "os", funcName)
}

func findFilepathEvalSymlinksPositions(file *ast.File) []token.Pos {
	return findPkgCallPositions(file, "path/filepath", "filepath", "EvalSymlinks")
}

func findRawHomeEnvPositions(file *ast.File) []token.Pos {
	var hits []token.Pos
	ast.Inspect(file, func(n ast.Node) bool {
		call, ok := n.(*ast.CallExpr)
		if !ok || len(call.Args) != 1 {
			return true
		}
		sel, ok := call.Fun.(*ast.SelectorExpr)
		if !ok || (sel.Sel.Name != "Getenv" && sel.Sel.Name != "LookupEnv") {
			return true
		}
		id, ok := sel.X.(*ast.Ident)
		if !ok || id.Name != "os" {
			return true
		}
		lit, ok := call.Args[0].(*ast.BasicLit)
		if !ok || lit.Kind != token.STRING {
			return true
		}
		if strings.Trim(lit.Value, "\"`") == "HOME" {
			hits = append(hits, call.Pos())
		}
		return true
	})
	return hits
}

// TestWindowsCompatRenameWithRetryAudit enforces procutil.RenameWithRetry in all
// Windows-reachable production code so transient antivirus / indexer / reader locks
// never fail atomic file replacement on Windows.
func TestWindowsCompatRenameWithRetryAudit(t *testing.T) {
	t.Parallel()
	walkCrossPlatformGoFiles(t, func(rel string, fset *token.FileSet, file *ast.File) {
		for _, pos := range findOSCallPositions(file, "Rename") {
			p := fset.Position(pos)
			t.Errorf("%s:%d: use procutil.RenameWithRetry instead of raw os.Rename so Windows transient sharing/access locks retry cleanly", rel, p.Line)
		}
	})
}

// TestWindowsCompatReadLinkAudit enforces procutil.ReadLink in all Windows-reachable
// production code so NTFS directory junctions and `\??\` target prefixes are handled uniformly.
func TestWindowsCompatReadLinkAudit(t *testing.T) {
	t.Parallel()
	walkCrossPlatformGoFiles(t, func(rel string, fset *token.FileSet, file *ast.File) {
		for _, pos := range findOSCallPositions(file, "Readlink") {
			p := fset.Position(pos)
			t.Errorf("%s:%d: use procutil.ReadLink instead of raw os.Readlink so Windows NTFS junctions and \\??\\ prefixes normalize cleanly", rel, p.Line)
		}
	})
}

// TestWindowsCompatRemoveAllAudit enforces procutil.RemoveAll in all Windows-reachable
// production code so top-level NTFS junctions are detached safely, read-only trees
// (e.g. .git/objects/*) are cleared, and transient Windows locks retry cleanly.
func TestWindowsCompatRemoveAllAudit(t *testing.T) {
	t.Parallel()
	walkCrossPlatformGoFiles(t, func(rel string, fset *token.FileSet, file *ast.File) {
		for _, pos := range findOSCallPositions(file, "RemoveAll") {
			p := fset.Position(pos)
			t.Errorf("%s:%d: use procutil.RemoveAll instead of raw os.RemoveAll for Windows junction safety, read-only cleanup, and transient lock retries", rel, p.Line)
		}
	})
}

// TestWindowsCompatRemoveAudit enforces procutil.Remove in all Windows-reachable
// production code so read-only files and transient antivirus/indexer locks retry cleanly.
func TestWindowsCompatRemoveAudit(t *testing.T) {
	t.Parallel()
	walkCrossPlatformGoFiles(t, func(rel string, fset *token.FileSet, file *ast.File) {
		for _, pos := range findOSCallPositions(file, "Remove") {
			p := fset.Position(pos)
			t.Errorf("%s:%d: use procutil.Remove instead of raw os.Remove so Windows read-only files and transient sharing locks retry cleanly", rel, p.Line)
		}
	})
}

// TestWindowsCompatNoRawHomeEnvAudit forbids os.Getenv("HOME") / os.LookupEnv("HOME")
// in Windows-reachable production code; Windows sets USERPROFILE rather than HOME.
// Callers must use os.UserHomeDir() or procutil.HostHomeDir().
func TestWindowsCompatNoRawHomeEnvAudit(t *testing.T) {
	t.Parallel()
	walkCrossPlatformGoFiles(t, func(rel string, fset *token.FileSet, file *ast.File) {
		for _, pos := range findRawHomeEnvPositions(file) {
			p := fset.Position(pos)
			t.Errorf("%s:%d: do not read os.Getenv(\"HOME\") directly in cross-platform code; use os.UserHomeDir() or procutil.HostHomeDir()", rel, p.Line)
		}
	})
}

// TestWindowsCompatEvalSymlinksAudit enforces procutil.EvalPath in all
// Windows-reachable production code so NTFS directory junctions, 8.3 short
// names, and UNC/device paths are resolved safely and uniformly across OSes.
func TestWindowsCompatEvalSymlinksAudit(t *testing.T) {
	t.Parallel()
	walkCrossPlatformGoFiles(t, func(rel string, fset *token.FileSet, file *ast.File) {
		for _, pos := range findFilepathEvalSymlinksPositions(file) {
			p := fset.Position(pos)
			t.Errorf("%s:%d: use procutil.EvalPath instead of raw filepath.EvalSymlinks so Windows NTFS directory junctions and UNC/device paths are handled safely", rel, p.Line)
		}
	})
}

func TestWindowsCompatFSAuditDetectors(t *testing.T) {
	t.Parallel()
	src := `package sample
import (
	"os"
	fp "path/filepath"
)
func bad() {
	_ = os.Rename("a", "b")
	_, _ = os.Readlink("c")
	_ = os.Remove("d")
	_ = os.RemoveAll("e")
	_ = os.Getenv("HOME")
	_, _ = os.LookupEnv("HOME")
	_ = os.Getenv("PATH")
	_, _ = fp.EvalSymlinks("f")
}
`
	fset := token.NewFileSet()
	file, err := parser.ParseFile(fset, "sample.go", src, 0)
	if err != nil {
		t.Fatalf("parse sample: %v", err)
	}
	if got := len(findOSCallPositions(file, "Rename")); got != 1 {
		t.Fatalf("Rename hits = %d, want 1", got)
	}
	if got := len(findOSCallPositions(file, "Readlink")); got != 1 {
		t.Fatalf("Readlink hits = %d, want 1", got)
	}
	if got := len(findOSCallPositions(file, "Remove")); got != 1 {
		t.Fatalf("Remove hits = %d, want 1", got)
	}
	if got := len(findOSCallPositions(file, "RemoveAll")); got != 1 {
		t.Fatalf("RemoveAll hits = %d, want 1", got)
	}
	if got := len(findRawHomeEnvPositions(file)); got != 2 {
		t.Fatalf("HOME env hits = %d, want 2", got)
	}
	if got := len(findFilepathEvalSymlinksPositions(file)); got != 1 {
		t.Fatalf("EvalSymlinks hits = %d, want 1", got)
	}
}

// All on-disk writers must inherit the WAL reuse limit, including future stores.
func TestSQLiteOpenAudit(t *testing.T) {
	t.Parallel()
	fset, files := loadRepoGoASTs(t)
	for _, entry := range files {
		if entry.rel == "internal/sqliteutil/open.go" {
			continue
		}
		for _, pos := range findPkgCallPositions(entry.file, "database/sql", "sql", "Open") {
			t.Errorf("%s: use sqliteutil.OpenWAL, OpenMemory or OpenReadOnly", fset.Position(pos))
		}
	}
}
