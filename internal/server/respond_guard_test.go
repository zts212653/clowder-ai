package server

import (
	"fmt"
	"go/ast"
	"go/parser"
	"go/token"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
)

var known5xxStatusNames = map[string]bool{
	"StatusInternalServerError":           true,
	"StatusNotImplemented":                true,
	"StatusBadGateway":                    true,
	"StatusServiceUnavailable":            true,
	"StatusGatewayTimeout":                true,
	"StatusHTTPVersionNotSupported":       true,
	"StatusVariantAlsoNegotiates":         true,
	"StatusInsufficientStorage":           true,
	"StatusLoopDetected":                  true,
	"StatusNotExtended":                   true,
	"StatusNetworkAuthenticationRequired": true,
}

var knownNon5xxStatusNames = map[string]bool{
	"StatusOK":                    true,
	"StatusCreated":               true,
	"StatusAccepted":              true,
	"StatusNoContent":             true,
	"StatusPartialContent":        true,
	"StatusMovedPermanently":      true,
	"StatusFound":                 true,
	"StatusSeeOther":              true,
	"StatusNotModified":           true,
	"StatusTemporaryRedirect":     true,
	"StatusPermanentRedirect":     true,
	"StatusBadRequest":            true,
	"StatusUnauthorized":          true,
	"StatusForbidden":             true,
	"StatusNotFound":              true,
	"StatusMethodNotAllowed":      true,
	"StatusRequestTimeout":        true,
	"StatusConflict":              true,
	"StatusGone":                  true,
	"StatusRequestEntityTooLarge": true,
	"StatusUnsupportedMediaType":  true,
	"StatusUnprocessableEntity":   true,
	"StatusLocked":                true,
	"StatusTooManyRequests":       true,
	"statusClientClosedRequest":   true,
}

type statusClass int

const (
	statusClassUnknown statusClass = iota
	statusClassNon5xx
	statusClass5xx
)

type fileImportAliases struct {
	httpPkgs map[string]bool
	fmtPkgs  map[string]bool
}

func collectFileImportAliases(file *ast.File) fileImportAliases {
	aliases := fileImportAliases{
		httpPkgs: map[string]bool{},
		fmtPkgs:  map[string]bool{},
	}
	for _, imp := range file.Imports {
		importPath, err := strconv.Unquote(imp.Path.Value)
		if err != nil {
			continue
		}
		localName := ""
		if imp.Name != nil {
			localName = imp.Name.Name
		}
		switch importPath {
		case "net/http":
			if localName == "" {
				aliases.httpPkgs["http"] = true
			} else if localName != "_" {
				aliases.httpPkgs[localName] = true
			}
		case "fmt":
			if localName == "" {
				aliases.fmtPkgs["fmt"] = true
			} else if localName != "_" {
				aliases.fmtPkgs[localName] = true
			}
		}
	}
	return aliases
}

func classifyHTTPStatusExpr(expr ast.Expr, aliases fileImportAliases) statusClass {
	switch v := expr.(type) {
	case *ast.BasicLit:
		if v.Kind == token.INT {
			n, err := strconv.Atoi(v.Value)
			if err == nil {
				if n >= 500 && n <= 599 {
					return statusClass5xx
				}
				return statusClassNon5xx
			}
		}
	case *ast.Ident:
		if known5xxStatusNames[v.Name] {
			return statusClass5xx
		}
		if knownNon5xxStatusNames[v.Name] {
			return statusClassNon5xx
		}
	case *ast.SelectorExpr:
		if pkg, ok := v.X.(*ast.Ident); ok && aliases.httpPkgs[pkg.Name] {
			if known5xxStatusNames[v.Sel.Name] {
				return statusClass5xx
			}
			if knownNon5xxStatusNames[v.Sel.Name] {
				return statusClassNon5xx
			}
		}
	}
	return statusClassUnknown
}

func exprContainsDotErrorCall(node ast.Node) bool {
	found := false
	ast.Inspect(node, func(n ast.Node) bool {
		if found {
			return false
		}
		call, ok := n.(*ast.CallExpr)
		if !ok || len(call.Args) != 0 {
			return true
		}
		if sel, ok := call.Fun.(*ast.SelectorExpr); ok && sel.Sel.Name == "Error" {
			found = true
			return false
		}
		return true
	})
	return found
}

func exprContainsFmtFormatCall(node ast.Node, aliases fileImportAliases) bool {
	found := false
	ast.Inspect(node, func(n ast.Node) bool {
		if found {
			return false
		}
		call, ok := n.(*ast.CallExpr)
		if !ok {
			return true
		}
		if sel, ok := call.Fun.(*ast.SelectorExpr); ok {
			if pkg, ok := sel.X.(*ast.Ident); ok && aliases.fmtPkgs[pkg.Name] {
				if sel.Sel.Name == "Sprintf" || sel.Sel.Name == "Errorf" || sel.Sel.Name == "Sprint" {
					found = true
					return false
				}
			}
		}
		if id, ok := call.Fun.(*ast.Ident); ok && aliases.fmtPkgs["."] {
			if id.Name == "Sprintf" || id.Name == "Errorf" || id.Name == "Sprint" {
				found = true
				return false
			}
		}
		return true
	})
	return found
}

func exprUsesTaintedIdent(node ast.Node, tainted map[string]bool) bool {
	if len(tainted) == 0 {
		return false
	}
	found := false
	ast.Inspect(node, func(n ast.Node) bool {
		if found {
			return false
		}
		if id, ok := n.(*ast.Ident); ok && tainted[id.Name] {
			found = true
			return false
		}
		return true
	})
	return found
}

func isRawErrorExpr(node ast.Node, aliases fileImportAliases, tainted map[string]bool) bool {
	return exprContainsDotErrorCall(node) || exprContainsFmtFormatCall(node, aliases) || exprUsesTaintedIdent(node, tainted)
}

func checkRespondBypassInBlock(fset *token.FileSet, block ast.Node, filename string, aliases fileImportAliases) []string {
	var violations []string
	tainted := map[string]bool{}

	ast.Inspect(block, func(n ast.Node) bool {
		switch stmt := n.(type) {
		case *ast.AssignStmt:
			for i, rhs := range stmt.Rhs {
				if i < len(stmt.Lhs) && isRawErrorExpr(rhs, aliases, tainted) {
					if id, ok := stmt.Lhs[i].(*ast.Ident); ok && id.Name != "_" {
						tainted[id.Name] = true
					}
				}
			}
		case *ast.ValueSpec:
			for i, val := range stmt.Values {
				if i < len(stmt.Names) && isRawErrorExpr(val, aliases, tainted) {
					if stmt.Names[i].Name != "_" {
						tainted[stmt.Names[i].Name] = true
					}
				}
			}
		case *ast.CallExpr:
			// 1. Disallow http.Error(..., 5xx/dynamic), including aliased/dot net/http imports.
			isHTTPError := false
			if sel, ok := stmt.Fun.(*ast.SelectorExpr); ok {
				if pkg, ok := sel.X.(*ast.Ident); ok && aliases.httpPkgs[pkg.Name] && sel.Sel.Name == "Error" {
					isHTTPError = true
				}
			} else if id, ok := stmt.Fun.(*ast.Ident); ok && aliases.httpPkgs["."] && id.Name == "Error" {
				isHTTPError = true
			}
			if isHTTPError && len(stmt.Args) == 3 {
				sc := classifyHTTPStatusExpr(stmt.Args[2], aliases)
				if sc == statusClass5xx || sc == statusClassUnknown {
					pos := fset.Position(stmt.Pos())
					violations = append(violations, fmt.Sprintf("%s:%d: http.Error bypasses writeErr for 5xx/dynamic status", filename, pos.Line))
				}
			}

			// 2. Disallow writeJSON(w, 5xx/dynamic, body) outputting raw err.Error(), fmt formatting, or tainted error vars.
			if id, ok := stmt.Fun.(*ast.Ident); ok && id.Name == "writeJSON" && len(stmt.Args) == 3 {
				sc := classifyHTTPStatusExpr(stmt.Args[1], aliases)
				body := stmt.Args[2]
				rawErr := isRawErrorExpr(body, aliases, tainted)
				if sc == statusClass5xx && rawErr {
					pos := fset.Position(stmt.Pos())
					violations = append(violations, fmt.Sprintf("%s:%d: writeJSON(5xx) must route error payloads through writeErr/writeErrWithFields instead of raw err.Error()/fmt formatting", filename, pos.Line))
				} else if sc == statusClassUnknown && rawErr {
					pos := fset.Position(stmt.Pos())
					violations = append(violations, fmt.Sprintf("%s:%d: writeJSON(dynamic status) must not emit raw err.Error()/fmt formatting; use writeErr/writeErrWithFields", filename, pos.Line))
				}
			}
		}
		return true
	})
	return violations
}

func checkRespondBypassInFile(fset *token.FileSet, file *ast.File, filename string) []string {
	aliases := collectFileImportAliases(file)
	var violations []string
	for _, decl := range file.Decls {
		if fn, ok := decl.(*ast.FuncDecl); ok && fn.Body != nil {
			violations = append(violations, checkRespondBypassInBlock(fset, fn.Body, filename, aliases)...)
		}
	}
	return violations
}

// TestRespondErrorExitGuard enforces that production code in internal/server
// does not bypass writeErr / writeErrWithFields when emitting 5xx error responses,
// ensuring 499/504 status mapping and 5xx sensitive-detail redaction stay universal.
func TestRespondErrorExitGuard(t *testing.T) {
	t.Parallel()
	entries, err := os.ReadDir(".")
	if err != nil {
		t.Fatalf("readdir: %v", err)
	}
	fset := token.NewFileSet()
	var violations []string
	parsedCount := 0
	for _, entry := range entries {
		name := entry.Name()
		if entry.IsDir() || !strings.HasSuffix(name, ".go") || strings.HasSuffix(name, "_test.go") || name == "respond.go" {
			continue
		}
		file, err := parser.ParseFile(fset, filepath.Clean(name), nil, 0)
		if err != nil {
			t.Fatalf("parse %s: %v", name, err)
		}
		parsedCount++
		violations = append(violations, checkRespondBypassInFile(fset, file, name)...)
	}
	if parsedCount == 0 {
		t.Fatal("expected to inspect at least one production .go file in internal/server")
	}
	if len(violations) > 0 {
		t.Fatalf("respond.go error-exit guard violations:\n%s", strings.Join(violations, "\n"))
	}
}

func TestRespondErrorExitGuardSelfCheck(t *testing.T) {
	t.Parallel()
	cases := []struct {
		name      string
		src       string
		wantCount int
	}{
		{
			name: "blocks http.Error 500",
			src: `package server
import "net/http"
func f(w http.ResponseWriter, err error) {
	http.Error(w, err.Error(), http.StatusInternalServerError)
}`,
			wantCount: 1,
		},
		{
			name: "blocks aliased net/http Error 500",
			src: `package server
import h "net/http"
func f(w h.ResponseWriter, err error) {
	h.Error(w, err.Error(), 500)
}`,
			wantCount: 1,
		},
		{
			name: "blocks http.Error 502 literal",
			src: `package server
import "net/http"
func f(w http.ResponseWriter) {
	http.Error(w, "bad gateway", 502)
}`,
			wantCount: 1,
		},
		{
			name: "blocks writeJSON 500 with err.Error()",
			src: `package server
import "net/http"
func f(w http.ResponseWriter, err error) {
	writeJSON(w, http.StatusInternalServerError, map[string]string{"error": err.Error()})
}`,
			wantCount: 1,
		},
		{
			name: "blocks writeJSON 500 with tainted local msg variable",
			src: `package server
import "net/http"
func f(w http.ResponseWriter, err error) {
	msg := err.Error()
	writeJSON(w, 500, map[string]string{"error": msg})
}`,
			wantCount: 1,
		},
		{
			name: "blocks writeJSON 500 with fmt.Sprintf",
			src: `package server
import (
	"fmt"
	"net/http"
)
func f(w http.ResponseWriter, err error) {
	writeJSON(w, 500, map[string]string{"error": fmt.Sprintf("fail: %v", err)})
}`,
			wantCount: 1,
		},
		{
			name: "blocks writeJSON dynamic status with err.Error()",
			src: `package server
import "net/http"
func f(w http.ResponseWriter, status int, err error) {
	writeJSON(w, status, map[string]string{"error": err.Error()})
}`,
			wantCount: 1,
		},
		{
			name: "blocks writeJSON dynamic status with fmt.Sprintf",
			src: `package server
import (
	f "fmt"
	"net/http"
)
func g(w http.ResponseWriter, status int, err error) {
	writeJSON(w, status, map[string]string{"error": f.Sprintf("%v", err)})
}`,
			wantCount: 1,
		},
		{
			name: "allows writeErr, writeErrWithFields, static 500, and 400 writeJSON",
			src: `package server
import "net/http"
func f(w http.ResponseWriter, err error) {
	writeErr(w, http.StatusInternalServerError, err)
	writeErrWithFields(w, http.StatusInternalServerError, err, map[string]any{"code": "x"})
	writeJSON(w, http.StatusInternalServerError, map[string]string{"error": "internal server error"})
	writeJSON(w, http.StatusBadRequest, map[string]string{"error": err.Error()})
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}`,
			wantCount: 0,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			fset := token.NewFileSet()
			file, err := parser.ParseFile(fset, "sample.go", tc.src, 0)
			if err != nil {
				t.Fatalf("parse: %v", err)
			}
			got := checkRespondBypassInFile(fset, file, "sample.go")
			if len(got) != tc.wantCount {
				t.Fatalf("got %d violations (%v), want %d", len(got), got, tc.wantCount)
			}
		})
	}
}
