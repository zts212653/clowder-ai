package accounts

import (
	"go/ast"
	"go/parser"
	"go/token"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
)

// TestKeychainCommandCallsAreGated enforces at `go test` time that no non-test Go file
// invokes macOS `security` directly outside the two allowKeychain-gated helper functions:
//   - internal/accounts/keyring.go: (*Manager).runDarwinSecurity
//
// This prevents future CLI adapters from bypassing the test guard and polluting or
// prompting the developer's host macOS Keychain during `go test`.
func TestKeychainCommandCallsAreGated(t *testing.T) {
	t.Parallel()
	repoRoot, err := filepath.Abs(filepath.Join("..", ".."))
	if err != nil {
		t.Fatalf("resolve repo root: %v", err)
	}

	allowed := map[string]bool{
		"internal/accounts/keyring.go:runDarwinSecurity":                     true,
		"internal/updater/codesign_darwin.go:listLocalMacCodesignIdentities": true, // read-only find-identity; gated off under testing.Testing()
	}
	allowedGenericSubcmd := map[string]string{
		"find-generic-password": "internal/accounts/keyring.go:readDarwinKeychain",
		"add-generic-password":  "internal/accounts/keyring.go:writeDarwinKeychain",
	}

	fset := token.NewFileSet()
	for _, root := range []string{"internal", "cmd"} {
		start := filepath.Join(repoRoot, root)
		err := filepath.WalkDir(start, func(path string, d os.DirEntry, walkErr error) error {
			if walkErr != nil {
				return walkErr
			}
			if d.IsDir() {
				if d.Name() == "node_modules" || d.Name() == ".git" {
					return filepath.SkipDir
				}
				return nil
			}
			if !strings.HasSuffix(d.Name(), ".go") || strings.HasSuffix(d.Name(), "_test.go") {
				return nil
			}
			rel, err := filepath.Rel(repoRoot, path)
			if err != nil {
				return err
			}
			relSlash := filepath.ToSlash(rel)

			file, err := parser.ParseFile(fset, path, nil, 0)
			if err != nil {
				t.Errorf("parse %s: %v", relSlash, err)
				return nil
			}
			for _, decl := range file.Decls {
				fn, ok := decl.(*ast.FuncDecl)
				if !ok || fn.Body == nil {
					continue
				}
				key := relSlash + ":" + fn.Name.Name
				ast.Inspect(fn.Body, func(n ast.Node) bool {
					var elems []ast.Expr
					switch x := n.(type) {
					case *ast.CallExpr:
						elems = x.Args
					case *ast.CompositeLit:
						elems = x.Elts
					default:
						return true
					}
					for _, arg := range elems {
						lit, ok := arg.(*ast.BasicLit)
						if !ok || lit.Kind != token.STRING {
							continue
						}
						val, err := strconv.Unquote(lit.Value)
						if err != nil {
							continue
						}
						if val == "security" && !allowed[key] {
							pos := fset.Position(lit.Pos())
							t.Errorf("%s:%d: direct macOS \"security\" invocation in %s; route through runDarwinSecurity (or an allowKeychain-gated helper)", relSlash, pos.Line, fn.Name.Name)
						}
						if wantKey, guarded := allowedGenericSubcmd[val]; guarded && key != wantKey {
							pos := fset.Position(lit.Pos())
							t.Errorf("%s:%d: macOS %q in %s bypasses %s", relSlash, pos.Line, val, fn.Name.Name, wantKey)
						}
					}
					return true
				})
			}
			return nil
		})
		if err != nil {
			t.Fatalf("walk %s: %v", root, err)
		}
	}
}
