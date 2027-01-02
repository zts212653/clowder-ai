package procutil

import (
	"go/ast"
	"go/parser"
	"go/token"
	"io/fs"
	"os"
	"path/filepath"
	"strconv"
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

func parseRepoGoFiles(root string, wantTests bool, mode parser.Mode) (*token.FileSet, []parsedRepoGoFile, []string, error) {
	type target struct{ rel, abs string }
	var targets []target
	for _, top := range []string{"cmd", "internal"} {
		err := filepath.WalkDir(filepath.Join(root, top), func(p string, d fs.DirEntry, walkErr error) error {
			if walkErr != nil {
				return walkErr
			}
			if d.IsDir() {
				if d.Name() == "webdist" || d.Name() == "node_modules" {
					return filepath.SkipDir
				}
				return nil
			}
			if !strings.HasSuffix(p, ".go") || strings.HasSuffix(p, "_test.go") != wantTests {
				return nil
			}
			relPath, relErr := filepath.Rel(root, p)
			if relErr != nil {
				return relErr
			}
			targets = append(targets, target{filepath.ToSlash(relPath), p})
			return nil
		})
		if err != nil {
			return nil, nil, nil, err
		}
	}
	fset := token.NewFileSet()
	var mu sync.Mutex
	var files []parsedRepoGoFile
	var errs []string
	var wg sync.WaitGroup
	for w := range 4 {
		wg.Go(func() {
			for i := w; i < len(targets); i += 4 {
				tg := targets[i]
				file, err := parser.ParseFile(fset, tg.abs, nil, mode)
				mu.Lock()
				if err != nil {
					errs = append(errs, "parse "+tg.rel+": "+err.Error())
				} else {
					files = append(files, parsedRepoGoFile{rel: tg.rel, unixOnly: isUnixOnlyGoFile(tg.abs), file: file})
				}
				mu.Unlock()
			}
		})
	}
	wg.Wait()
	return fset, files, errs, nil
}

func loadRepoGoASTs(t *testing.T) (*token.FileSet, []parsedRepoGoFile) {
	t.Helper()
	root := repoRootDir(t)
	repoGoASTOnce.Do(func() {
		repoGoASTFset, repoGoASTFiles, repoGoASTErrs, repoGoASTWalkEr = parseRepoGoFiles(root, false, 0)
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

// TestGoTestsParallelAudit prevents both serial-test regressions and unsafe parallel
// tests across cmd/ and internal/:
//   - every top-level func TestXxx(t *testing.T) that does not mutate process/package
//     global state must call t.Parallel() directly in its top-level body (or carry an
//     explicit `// serial: <reason>` doc comment);
//   - conversely, no test (or parallel subtest) that mutates process/package global
//     state — directly, via same-package helpers, or via repo global mutators — may
//     call t.Parallel();
//   - non-TestMain tests must use t.Setenv/t.Chdir rather than bare os.Setenv/os.Chdir.
func TestGoTestsParallelAudit(t *testing.T) {
	t.Parallel()
	_, prodFiles := loadRepoGoASTs(t)
	prodByDir := map[string][]*ast.File{}
	for _, entry := range prodFiles {
		dir := filepath.ToSlash(filepath.Dir(entry.rel))
		prodByDir[dir] = append(prodByDir[dir], entry.file)
	}
	modPath := repoModulePath(t)
	pkgMutators, exportedMutators := collectRepoGlobalMutators(modPath, prodByDir)

	testFset, testFiles, parseErrs, err := parseRepoGoFiles(repoRootDir(t), true, parser.ParseComments)
	if err != nil {
		t.Fatalf("walk test files: %v", err)
	}
	for _, msg := range parseErrs {
		t.Error(msg)
	}
	testByDir := map[string][]parsedRepoGoFile{}
	for _, tf := range testFiles {
		dir := filepath.ToSlash(filepath.Dir(tf.rel))
		testByDir[dir] = append(testByDir[dir], tf)
	}
	for dir, tfs := range testByDir {
		for _, msg := range auditPackageTestParallelism(testFset, prodByDir[dir], tfs, pkgMutators[dir], exportedMutators) {
			t.Error(msg)
		}
	}
}

func repoModulePath(t *testing.T) string {
	t.Helper()
	raw, err := os.ReadFile(filepath.Join(repoRootDir(t), "go.mod"))
	if err != nil {
		t.Fatalf("read go.mod: %v", err)
	}
	for _, line := range strings.Split(string(raw), "\n") {
		if rest, ok := strings.CutPrefix(strings.TrimSpace(line), "module "); ok {
			return strings.TrimSpace(rest)
		}
	}
	t.Fatal("go.mod missing module directive")
	return ""
}

var (
	osEnvMutators        = map[string]bool{"Setenv": true, "Unsetenv": true, "Chdir": true, "Clearenv": true}
	osExitOnly           = map[string]bool{"Exit": true}
	serialQualifiedCalls = map[string]bool{
		"os.Setenv": true, "os.Unsetenv": true, "os.Chdir": true, "os.Clearenv": true,
		"log.SetOutput": true, "log.SetFlags": true, "log.SetPrefix": true,
		"procutil.IsolateTestHomeWith": true,
	}
	globalMutatorNamePrefixes = []string{
		"set", "reset", "register", "unregister", "clear", "restore",
		"attach", "install", "uninstall", "override", "swap", "init", "isolate",
	}
)

type parallelAuditCtx struct {
	pkgVars          map[string]bool
	prodPkgName      string
	prodMutators     map[string]string
	exportedMutators map[string]string
}

func isGlobalMutatorFuncName(name string) bool {
	if name == "init" || name == "" {
		return false
	}
	low := strings.ToLower(name)
	if strings.HasPrefix(low, "add") {
		return false
	}
	if strings.HasSuffix(name, "ForTest") || strings.HasSuffix(name, "Override") {
		return true
	}
	for _, p := range globalMutatorNamePrefixes {
		if strings.HasPrefix(low, p) && (len(name) == len(p) || name[len(p)] >= 'A' && name[len(p)] <= 'Z') {
			return true
		}
	}
	return false
}

func fileImportAliases(file *ast.File) map[string]string {
	aliases := make(map[string]string, len(file.Imports))
	for _, imp := range file.Imports {
		importPath, err := strconv.Unquote(imp.Path.Value)
		if err != nil {
			continue
		}
		alias := importPath[strings.LastIndex(importPath, "/")+1:]
		if imp.Name != nil {
			alias = imp.Name.Name
		}
		if alias != "" && alias != "_" && alias != "." {
			aliases[alias] = importPath
		}
	}
	return aliases
}

func addPackageVars(dst map[string]bool, files ...*ast.File) {
	for _, file := range files {
		for _, d := range file.Decls {
			if g, ok := d.(*ast.GenDecl); ok && g.Tok == token.VAR {
				for _, s := range g.Specs {
					for _, id := range s.(*ast.ValueSpec).Names {
						if id.Name != "_" {
							dst[id.Name] = true
						}
					}
				}
			}
		}
	}
}

func firstOSCall(body *ast.BlockStmt, imports map[string]string, names map[string]bool) string {
	found := ""
	ast.Inspect(body, func(n ast.Node) bool {
		if found != "" {
			return false
		}
		if c, ok := n.(*ast.CallExpr); ok {
			if sel, ok := c.Fun.(*ast.SelectorExpr); ok && names[sel.Sel.Name] {
				if id, ok := sel.X.(*ast.Ident); ok && imports[id.Name] == "os" {
					found = "os." + sel.Sel.Name
				}
			}
		}
		return found == ""
	})
	return found
}

// collectRepoGlobalMutators inspects all production packages once to find top-level
// functions that intentionally mutate process or package-global state (setters,
// resets, plugin registries, global log/locale hooks). Read-through caches and
// normal entrypoints without mutator names are excluded to avoid false positives.
func collectRepoGlobalMutators(modPath string, prodByDir map[string][]*ast.File) (map[string]map[string]string, map[string]string) {
	pkgMutators := make(map[string]map[string]string, len(prodByDir))
	exportedMutators := map[string]string{}
	type fnEntry struct {
		dir, name string
		fn        *ast.FuncDecl
		imports   map[string]string
		pkgVars   map[string]bool
	}
	var allFns []fnEntry
	for dir, files := range prodByDir {
		pkgVars := map[string]bool{}
		addPackageVars(pkgVars, files...)
		pkgMutators[dir] = map[string]string{}
		for _, f := range files {
			imports := fileImportAliases(f)
			for _, d := range f.Decls {
				if fn, ok := d.(*ast.FuncDecl); ok && fn.Recv == nil && fn.Body != nil && isGlobalMutatorFuncName(fn.Name.Name) {
					allFns = append(allFns, fnEntry{dir: dir, name: fn.Name.Name, fn: fn, imports: imports, pkgVars: pkgVars})
				}
			}
		}
	}
	for changed := true; changed; {
		changed = false
		for _, fe := range allFns {
			if pkgMutators[fe.dir][fe.name] != "" {
				continue
			}
			ctx := parallelAuditCtx{pkgVars: fe.pkgVars, prodMutators: pkgMutators[fe.dir], exportedMutators: exportedMutators}
			if reason := ctx.mutationReason(fe.fn.Type.Params, fe.fn.Body, fe.imports, nil); reason != "" {
				pkgMutators[fe.dir][fe.name] = reason
				if token.IsExported(fe.name) {
					exportedMutators[modPath+"/"+fe.dir+"."+fe.name] = reason
				}
				changed = true
			}
		}
	}
	return pkgMutators, exportedMutators
}

func auditPackageTestParallelism(
	fset *token.FileSet,
	prodFiles []*ast.File,
	testFiles []parsedRepoGoFile,
	prodMutators map[string]string,
	exportedMutators map[string]string,
) []string {
	ctx := parallelAuditCtx{
		pkgVars:          map[string]bool{},
		prodMutators:     prodMutators,
		exportedMutators: exportedMutators,
	}
	addPackageVars(ctx.pkgVars, prodFiles...)
	for _, f := range prodFiles {
		if f.Name != nil {
			ctx.prodPkgName = f.Name.Name
			break
		}
	}
	for _, tf := range testFiles {
		addPackageVars(ctx.pkgVars, tf.file)
	}
	type testEntry struct {
		rel, tParam string
		fn          *ast.FuncDecl
		imports     map[string]string
	}
	calls, serialReason, bareEnvCall := map[string][]string{}, map[string]string{}, map[string]string{}
	subprocessHelper := map[string]bool{}
	var tests []testEntry

	for _, tf := range testFiles {
		imports := fileImportAliases(tf.file)
		for _, d := range tf.file.Decls {
			fn, ok := d.(*ast.FuncDecl)
			if !ok || fn.Recv != nil || fn.Body == nil {
				continue
			}
			name := fn.Name.Name
			if reason := ctx.mutationReason(fn.Type.Params, fn.Body, imports, nil); reason != "" && serialReason[name] == "" {
				serialReason[name] = reason
			}
			if firstOSCall(fn.Body, imports, osExitOnly) != "" {
				subprocessHelper[name] = true
			}
			if name != "TestMain" {
				if envCall := firstOSCall(fn.Body, imports, osEnvMutators); envCall != "" {
					bareEnvCall[name] = envCall
				}
			}
			ast.Inspect(fn.Body, func(n ast.Node) bool {
				if c, ok := n.(*ast.CallExpr); ok {
					if id, ok := c.Fun.(*ast.Ident); ok {
						calls[name] = append(calls[name], id.Name)
					}
				}
				return true
			})
			if tp := testingTParamName(fn); tp != "" {
				tests = append(tests, testEntry{tf.rel, tp, fn, imports})
			}
		}
	}
	for changed := true; changed; {
		changed = false
		for name, callees := range calls {
			for _, c := range callees {
				if serialReason[name] == "" && serialReason[c] != "" {
					serialReason[name], changed = c+" -> "+serialReason[c], true
				}
				if !subprocessHelper[name] && subprocessHelper[c] {
					subprocessHelper[name], changed = true, true
				}
				if name != "TestMain" && bareEnvCall[name] == "" && bareEnvCall[c] != "" {
					bareEnvCall[name], changed = c+" -> "+bareEnvCall[c], true
				}
			}
		}
	}
	var violations []string
	for _, te := range tests {
		loc := te.rel + ":" + strconv.Itoa(fset.Position(te.fn.Pos()).Line) + " (" + te.fn.Name.Name + ")"
		hasPar := hasTopLevelParallel(te.fn.Body, te.tParam)
		reason := serialReason[te.fn.Name.Name]
		if envCall := bareEnvCall[te.fn.Name.Name]; envCall != "" {
			violations = append(violations, loc+": uses bare "+envCall+" in test (use t.Setenv/t.Chdir instead)")
		}
		if hasSerial, docReason := parseSerialComment(te.fn.Doc); hasSerial {
			if docReason == "" {
				violations = append(violations, loc+": // serial: comment must state why this test cannot run in parallel")
			}
			if hasPar {
				violations = append(violations, loc+": has both // serial: comment and t.Parallel()")
			}
		} else if hasPar && reason != "" {
			violations = append(violations, loc+": calls t.Parallel() while mutating global state ("+reason+")")
		} else if !hasPar && reason == "" && !subprocessHelper[te.fn.Name.Name] {
			violations = append(violations, loc+": missing t.Parallel() (add t.Parallel() or document `// serial: <reason>` if it shares global state)")
		}
		ast.Inspect(te.fn.Body, func(n ast.Node) bool {
			c, ok := n.(*ast.CallExpr)
			if !ok || len(c.Args) < 2 {
				return true
			}
			if sel, ok := c.Fun.(*ast.SelectorExpr); !ok || sel.Sel.Name != "Run" {
				return true
			}
			lit, ok := c.Args[1].(*ast.FuncLit)
			if !ok || lit.Type == nil || lit.Type.Params == nil || len(lit.Type.Params.List) != 1 || len(lit.Type.Params.List[0].Names) != 1 {
				return true
			}
			if hasTopLevelParallel(lit.Body, lit.Type.Params.List[0].Names[0].Name) {
				if subReason := ctx.mutationReason(lit.Type.Params, lit.Body, te.imports, serialReason); subReason != "" {
					subLoc := te.rel + ":" + strconv.Itoa(fset.Position(lit.Pos()).Line) + " (" + te.fn.Name.Name + " subtest)"
					violations = append(violations, subLoc+": subtest calls t.Parallel() while mutating global state ("+subReason+")")
				}
			}
			return true
		})
	}
	return violations
}

func testingTParamName(fn *ast.FuncDecl) string {
	if !strings.HasPrefix(fn.Name.Name, "Test") || fn.Name.Name == "TestMain" ||
		fn.Type.Params == nil || len(fn.Type.Params.List) != 1 || len(fn.Type.Params.List[0].Names) != 1 {
		return ""
	}
	if star, ok := fn.Type.Params.List[0].Type.(*ast.StarExpr); ok {
		if sel, ok := star.X.(*ast.SelectorExpr); ok && sel.Sel.Name == "T" {
			if id, ok := sel.X.(*ast.Ident); ok && id.Name == "testing" {
				return fn.Type.Params.List[0].Names[0].Name
			}
		}
	}
	return ""
}

func hasTopLevelParallel(body *ast.BlockStmt, tParam string) bool {
	found := false
	ast.Inspect(body, func(n ast.Node) bool {
		if found {
			return false
		}
		if _, isLit := n.(*ast.FuncLit); isLit {
			return false // ignore subtest closures
		}
		if c, ok := n.(*ast.CallExpr); ok {
			if sel, ok := c.Fun.(*ast.SelectorExpr); ok && sel.Sel.Name == "Parallel" {
				if id, ok := sel.X.(*ast.Ident); ok && id.Name == tParam {
					found = true
				}
			}
		}
		return !found
	})
	return found
}

func parseSerialComment(doc *ast.CommentGroup) (bool, string) {
	if doc == nil {
		return false, ""
	}
	for _, c := range doc.List {
		txt := strings.TrimSpace(strings.TrimSuffix(strings.TrimPrefix(strings.TrimPrefix(c.Text, "//"), "/*"), "*/"))
		if low := strings.ToLower(txt); strings.HasPrefix(low, "serial:") {
			return true, strings.TrimSpace(txt[len("serial:"):])
		} else if low == "serial" {
			return true, ""
		}
	}
	return false, ""
}

func (ctx parallelAuditCtx) mutationReason(params *ast.FieldList, body *ast.BlockStmt, imports, extraMutators map[string]string) string {
	locals := map[string]bool{}
	mark := func(exprs ...ast.Expr) {
		for _, e := range exprs {
			if id, ok := e.(*ast.Ident); ok {
				locals[id.Name] = true
			}
		}
	}
	if params != nil {
		for _, f := range params.List {
			for _, id := range f.Names {
				locals[id.Name] = true
			}
		}
	}
	ast.Inspect(body, func(n ast.Node) bool {
		switch s := n.(type) {
		case *ast.AssignStmt:
			if s.Tok == token.DEFINE {
				mark(s.Lhs...)
			}
		case *ast.ValueSpec:
			for _, id := range s.Names {
				locals[id.Name] = true
			}
		case *ast.RangeStmt:
			if s.Tok == token.DEFINE {
				mark(s.Key, s.Value)
			}
		}
		return true
	})
	pkgVarName := func(e ast.Expr) string {
		for {
			switch x := e.(type) {
			case *ast.Ident:
				if ctx.pkgVars[x.Name] && !locals[x.Name] {
					return x.Name
				}
				return ""
			case *ast.SelectorExpr:
				if id, ok := x.X.(*ast.Ident); ok && ctx.prodPkgName != "" && id.Name == ctx.prodPkgName && ctx.pkgVars[x.Sel.Name] {
					return id.Name + "." + x.Sel.Name
				}
				e = x.X
			case *ast.IndexExpr:
				e = x.X
			case *ast.StarExpr:
				e = x.X
			case *ast.ParenExpr:
				e = x.X
			default:
				return ""
			}
		}
	}
	reason := ""
	ast.Inspect(body, func(n ast.Node) bool {
		if reason != "" {
			return false
		}
		if c, ok := n.(*ast.CallExpr); ok {
			if sel, ok := c.Fun.(*ast.SelectorExpr); ok && sel.Sel.Name == "Do" && strings.Contains(strings.ToLower(pkgVarName(sel.X)), "once") {
				return false
			}
		}
		switch x := n.(type) {
		case *ast.AssignStmt:
			if x.Tok != token.DEFINE {
				for _, lhs := range x.Lhs {
					if v := pkgVarName(lhs); v != "" {
						reason = "writes " + v
						return false
					}
				}
			}
		case *ast.IncDecStmt:
			if v := pkgVarName(x.X); v != "" {
				reason = "mutates " + v
				return false
			}
		case *ast.CallExpr:
			switch fun := x.Fun.(type) {
			case *ast.SelectorExpr:
				id, _ := fun.X.(*ast.Ident)
				sel := fun.Sel.Name
				if sel == "Setenv" || sel == "Chdir" {
					reason = "calls " + sel
				} else if id != nil && !locals[id.Name] {
					if impPath := imports[id.Name]; impPath != "" {
						if r := ctx.exportedMutators[impPath+"."+sel]; r != "" {
							reason = id.Name + "." + sel + " -> " + r
						} else if serialQualifiedCalls[id.Name+"."+sel] {
							reason = "calls " + id.Name + "." + sel
						} else if impPath == "sync/atomic" && (strings.HasPrefix(sel, "Store") || strings.HasPrefix(sel, "Swap") || strings.HasPrefix(sel, "CompareAndSwap") || strings.HasPrefix(sel, "Add")) && len(x.Args) > 0 {
							if u, ok := x.Args[0].(*ast.UnaryExpr); ok && u.Op == token.AND {
								if v := pkgVarName(u.X); v != "" {
									reason = "atomic." + sel + "(&" + v + ")"
								}
							}
						}
					} else if ctx.prodPkgName != "" && id.Name == ctx.prodPkgName {
						if r := ctx.prodMutators[sel]; r != "" {
							reason = id.Name + "." + sel + " -> " + r
						}
					}
				}
				if reason == "" && (sel == "Store" || sel == "Swap" || sel == "CompareAndSwap" || sel == "Reset") {
					if v := pkgVarName(fun.X); v != "" {
						reason = "mutates " + v + "." + sel
					}
				}
			case *ast.Ident:
				if r := ctx.prodMutators[fun.Name]; r != "" {
					reason = fun.Name + " -> " + r
				} else if r := extraMutators[fun.Name]; r != "" {
					reason = fun.Name + " -> " + r
				} else if (fun.Name == "clear" || fun.Name == "delete") && len(x.Args) > 0 {
					if v := pkgVarName(x.Args[0]); v != "" {
						reason = fun.Name + "(" + v + ")"
					}
				}
			}
		}
		return reason == ""
	})
	return reason
}

func TestAuditPackageTestParallelismDetector(t *testing.T) {
	t.Parallel()
	fset := token.NewFileSet()
	prodFile, err := parser.ParseFile(fset, "s.go", `package s
var hook = 0
var cache = map[string]int{}
func SetHook(v int) { hook = v }`, 0)
	if err != nil {
		t.Fatal(err)
	}
	otherProdFile, err := parser.ParseFile(fset, "other.go", `package other
var globalVal = 0
func SetGlobal(v int) { globalVal = v }`, 0)
	if err != nil {
		t.Fatal(err)
	}
	pkgMutators, exportedMutators := collectRepoGlobalMutators("example.com/repo", map[string][]*ast.File{
		"s":     {prodFile},
		"other": {otherProdFile},
	})
	const src = `package s
import ("os"; "sync"; "testing"; "example.com/repo/other")
var once sync.Once
var cached int
type localObj struct{}
func (localObj) SetGlobalForTest(int) {}
func initOnce() { once.Do(func() { cached = 1 }) }
func setEnv(t *testing.T) { t.Setenv("A", "1") }
func setHook() { hook = 1 }
func clearCache() { clear(cache) }
func TestOKPar(t *testing.T) { t.Parallel(); initOnce(); var o localObj; o.SetGlobalForTest(1) }
func TestOKEnv(t *testing.T) { setEnv(t) }
func TestOKVar(t *testing.T) { setHook() }
func TestOKProdSetter(t *testing.T) { SetHook(2) }
func TestOKCrossPkgSetter(t *testing.T) { other.SetGlobal(2) }
func TestOKClear(t *testing.T) { clearCache() }
func TestOKHelper(t *testing.T) { if os.Getenv("H") == "1" { os.Exit(0) } }
func TestOKHelperPar(t *testing.T) { t.Parallel(); if os.Getenv("H") == "1" { os.Exit(0) } }
// serial: shared port
func TestOKSerial(t *testing.T) {}
func TestBadMissing(t *testing.T) {}
func TestBadSubOnly(t *testing.T) { t.Run("x", func(t *testing.T) { t.Parallel() }) }
func TestBadParWithGlobal(t *testing.T) { t.Parallel(); SetHook(3) }
func TestBadParWithCrossPkgGlobal(t *testing.T) { t.Parallel(); other.SetGlobal(3) }
func TestBadBareOSEnv(t *testing.T) { _ = os.Setenv("X", "1") }
func TestBadSubtestParWithGlobal(t *testing.T) {
	t.Run("sub", func(t *testing.T) { t.Parallel(); SetHook(4) })
}
// serial:
func TestBadEmptyReason(t *testing.T) {}
// serial: nope
func TestBadBoth(t *testing.T) { t.Parallel() }`
	testFile, err := parser.ParseFile(fset, "s_test.go", src, parser.ParseComments)
	if err != nil {
		t.Fatal(err)
	}
	got := auditPackageTestParallelism(fset, []*ast.File{prodFile}, []parsedRepoGoFile{{rel: "s_test.go", file: testFile}}, pkgMutators["s"], exportedMutators)
	if len(got) != 8 {
		t.Fatalf("got %d violations, want 8:\n%s", len(got), strings.Join(got, "\n"))
	}
}
