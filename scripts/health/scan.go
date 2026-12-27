// Read a batch of Go sources from the workspace or historical Git blobs.
package main

import (
	"encoding/json"
	"go/ast"
	"go/parser"
	"go/token"
	"go/types"
	"io"
	"log"
	"os"
	"path"
	"strconv"
	"strings"
)

const minFuncLines = 200

type function struct {
	Name, DisplayName       string
	Line, EndLine, Branches int
}

type perfIssue struct {
	Rule   string `json:"rule"`
	Line   int    `json:"line"`
	Detail string `json:"detail"`
}

type serialTest struct {
	Name string `json:"name"`
	Line int    `json:"line"`
}

type analysis struct {
	ParseError  string `json:",omitempty"`
	Imports     []string
	Branches    int
	Functions   []function
	PerfIssues  []perfIssue  `json:",omitempty"`
	SerialTests []serialTest `json:",omitempty"`
	TopFuncs    []string     `json:",omitempty"`
	Idents      []string     `json:",omitempty"`
}

type importAliases struct {
	regexpNames map[string]bool
	timeNames   map[string]bool
	execNames   map[string]bool
}

func collectImportAliases(file *ast.File) ([]string, importAliases) {
	var internalImports []string
	aliases := importAliases{
		regexpNames: map[string]bool{},
		timeNames:   map[string]bool{},
		execNames:   map[string]bool{},
	}
	for _, spec := range file.Imports {
		impPath, err := strconv.Unquote(spec.Path.Value)
		if err != nil {
			continue
		}
		// The module path changed over time. Keep the internal/<package> boundary.
		if _, pkg, ok := strings.Cut(impPath, "/internal/"); ok {
			internalImports = append(internalImports, "internal/"+strings.SplitN(pkg, "/", 2)[0])
		}
		name := path.Base(impPath)
		if spec.Name != nil {
			if spec.Name.Name == "_" || spec.Name.Name == "." {
				continue
			}
			name = spec.Name.Name
		}
		switch {
		case impPath == "regexp":
			aliases.regexpNames[name] = true
		case impPath == "time":
			aliases.timeNames[name] = true
		case impPath == "os/exec" || strings.HasSuffix(impPath, "/internal/procutil"):
			aliases.execNames[name] = true
		}
	}
	return internalImports, aliases
}

func collectPerfAllowLines(file *ast.File, set *token.FileSet) map[int]bool {
	allowed := map[int]bool{}
	for _, cg := range file.Comments {
		for _, c := range cg.List {
			if _, rest, ok := strings.Cut(c.Text, "perf:allow"); ok {
				rest = strings.TrimSpace(strings.TrimSuffix(rest, "*/"))
				if rest != "" {
					startLine := set.PositionFor(c.Pos(), false).Line
					endLine := set.PositionFor(c.End(), false).Line
					for ln := startLine; ln <= endLine; ln++ {
						allowed[ln] = true
					}
				}
			}
		}
	}
	return allowed
}

func isAllowedLine(allowed map[int]bool, ln int) bool {
	return allowed[ln] || allowed[ln-1]
}

func isStringExpr(e ast.Expr, strVars map[string]bool) bool {
	switch v := e.(type) {
	case *ast.BasicLit:
		return v.Kind == token.STRING
	case *ast.Ident:
		return strVars[v.Name]
	case *ast.BinaryExpr:
		if v.Op == token.ADD {
			return isStringExpr(v.X, strVars) || isStringExpr(v.Y, strVars)
		}
	case *ast.CallExpr:
		if id, ok := v.Fun.(*ast.Ident); ok && id.Name == "string" {
			return true
		}
		if sel, ok := v.Fun.(*ast.SelectorExpr); ok {
			if x, ok := sel.X.(*ast.Ident); ok {
				if x.Name == "fmt" && strings.HasPrefix(sel.Sel.Name, "Sprint") {
					return true
				}
				if x.Name == "strings" && (sel.Sel.Name == "TrimSpace" || sel.Sel.Name == "Join" ||
					sel.Sel.Name == "Repeat" || sel.Sel.Name == "Replace" || sel.Sel.Name == "ReplaceAll") {
					return true
				}
			}
		}
	}
	return false
}

func collectStrVars(fn ast.Node) map[string]bool {
	m := map[string]bool{}
	var params *ast.FieldList
	switch f := fn.(type) {
	case *ast.FuncDecl:
		params = f.Type.Params
	case *ast.FuncLit:
		params = f.Type.Params
	}
	if params != nil {
		for _, fl := range params.List {
			if id, ok := fl.Type.(*ast.Ident); ok && id.Name == "string" {
				for _, n := range fl.Names {
					m[n.Name] = true
				}
			}
		}
	}
	ast.Inspect(fn, func(n ast.Node) bool {
		switch s := n.(type) {
		case *ast.ValueSpec:
			isStrType := false
			if id, ok := s.Type.(*ast.Ident); ok && id.Name == "string" {
				isStrType = true
			}
			for i, name := range s.Names {
				if isStrType || (i < len(s.Values) && isStringExpr(s.Values[i], m)) {
					m[name.Name] = true
				}
			}
		case *ast.AssignStmt:
			if s.Tok == token.DEFINE {
				for i, lhs := range s.Lhs {
					if id, ok := lhs.(*ast.Ident); ok && i < len(s.Rhs) && isStringExpr(s.Rhs[i], m) {
						m[id.Name] = true
					}
				}
			}
		}
		return true
	})
	return m
}

func blockExitsAfter(block *ast.BlockStmt, stmt ast.Stmt) bool {
	if block == nil || len(block.List) == 0 {
		return false
	}
	idx := -1
	for i, s := range block.List {
		if s == stmt {
			idx = i
			break
		}
	}
	if idx < 0 {
		return false
	}
	last := block.List[len(block.List)-1]
	switch b := last.(type) {
	case *ast.ReturnStmt:
		return true
	case *ast.BranchStmt:
		return b.Tok == token.BREAK
	}
	return false
}

func returnsTimeTicker(results *ast.FieldList, timeNames map[string]bool) bool {
	if results == nil {
		return false
	}
	for _, r := range results.List {
		star, ok := r.Type.(*ast.StarExpr)
		if !ok {
			continue
		}
		sel, ok := star.X.(*ast.SelectorExpr)
		if !ok || sel.Sel.Name != "Ticker" {
			continue
		}
		if x, ok := sel.X.(*ast.Ident); ok && timeNames[x.Name] {
			return true
		}
	}
	return false
}

func scanTickerLeaks(body *ast.BlockStmt, results *ast.FieldList, aliases importAliases, allowed map[int]bool, line func(token.Pos) int) []perfIssue {
	if len(aliases.timeNames) == 0 || returnsTimeTicker(results, aliases.timeNames) {
		return nil
	}
	isNewTickerCall := func(e ast.Expr) bool {
		call, ok := e.(*ast.CallExpr)
		if !ok {
			return false
		}
		sel, ok := call.Fun.(*ast.SelectorExpr)
		if !ok || sel.Sel.Name != "NewTicker" {
			return false
		}
		x, ok := sel.X.(*ast.Ident)
		return ok && aliases.timeNames[x.Name]
	}

	type tickerDecl struct {
		name string
		line int
	}
	var decls []tickerDecl
	seenCallPos := map[token.Pos]bool{}
	stoppedVars := map[string]bool{}
	escapedVars := map[string]bool{}

	ast.Inspect(body, func(cn ast.Node) bool {
		switch node := cn.(type) {
		case *ast.AssignStmt:
			for i, rhs := range node.Rhs {
				if !isNewTickerCall(rhs) {
					continue
				}
				seenCallPos[rhs.Pos()] = true
				if i < len(node.Lhs) {
					switch lhs := node.Lhs[i].(type) {
					case *ast.Ident:
						decls = append(decls, tickerDecl{name: lhs.Name, line: line(rhs.Pos())})
					default:
						// Assigned to struct field / slice / map: lifecycle owned outside this func.
					}
				} else {
					decls = append(decls, tickerDecl{name: "_", line: line(rhs.Pos())})
				}
			}
		case *ast.ValueSpec:
			for i, rhs := range node.Values {
				if !isNewTickerCall(rhs) {
					continue
				}
				seenCallPos[rhs.Pos()] = true
				if i < len(node.Names) {
					decls = append(decls, tickerDecl{name: node.Names[i].Name, line: line(rhs.Pos())})
				} else {
					decls = append(decls, tickerDecl{name: "_", line: line(rhs.Pos())})
				}
			}
		case *ast.CallExpr:
			if sel, ok := node.Fun.(*ast.SelectorExpr); ok && sel.Sel.Name == "Stop" {
				if id, ok := sel.X.(*ast.Ident); ok {
					stoppedVars[id.Name] = true
				}
			}
		case *ast.ReturnStmt:
			for _, res := range node.Results {
				if id, ok := res.(*ast.Ident); ok {
					escapedVars[id.Name] = true
				}
			}
		}
		return true
	})

	// Catch bare/unassigned time.NewTicker(...) calls (e.g. inside expression or struct lit? Only flag if not captured).
	ast.Inspect(body, func(cn ast.Node) bool {
		if call, ok := cn.(*ast.CallExpr); ok && isNewTickerCall(call) && !seenCallPos[call.Pos()] {
			decls = append(decls, tickerDecl{name: "_", line: line(call.Pos())})
		}
		return true
	})

	var issues []perfIssue
	for _, d := range decls {
		if d.name != "_" && (stoppedVars[d.name] || escapedVars[d.name]) {
			continue
		}
		if !isAllowedLine(allowed, d.line) {
			issues = append(issues, perfIssue{
				Rule:   "ticker-no-stop",
				Line:   d.line,
				Detail: "time.NewTicker without matching Stop() in function scope",
			})
		}
	}
	return issues
}

func scanFuncPerf(fnNode ast.Node, body *ast.BlockStmt, results *ast.FieldList, aliases importAliases, allowed map[int]bool, line func(token.Pos) int) []perfIssue {
	var issues []perfIssue

	// 1. time.NewTicker without matching Stop() per ticker variable in function scope.
	issues = append(issues, scanTickerLeaks(body, results, aliases, allowed, line)...)

	// 2. Loop-body checks: regexp compile, SQL query, subprocess launch, string += concat.
	strVars := collectStrVars(fnNode)
	var walk func(node ast.Node, loopDepth int, parentBlock *ast.BlockStmt)
	walk = func(node ast.Node, loopDepth int, parentBlock *ast.BlockStmt) {
		if node == nil {
			return
		}
		switch cur := node.(type) {
		case *ast.FuncLit:
			if cur != fnNode {
				return
			}
		case *ast.BlockStmt:
			for _, st := range cur.List {
				walk(st, loopDepth, cur)
			}
			return
		case *ast.ForStmt:
			walk(cur.Init, loopDepth, parentBlock)
			walk(cur.Cond, loopDepth, parentBlock)
			walk(cur.Post, loopDepth, parentBlock)
			walk(cur.Body, loopDepth+1, nil)
			return
		case *ast.RangeStmt:
			walk(cur.X, loopDepth, parentBlock)
			walk(cur.Body, loopDepth+1, nil)
			return
		case *ast.AssignStmt:
			if loopDepth > 0 && cur.Tok == token.ADD_ASSIGN && len(cur.Lhs) == 1 && len(cur.Rhs) == 1 {
				lhsId, isId := cur.Lhs[0].(*ast.Ident)
				if ((isId && strVars[lhsId.Name]) || isStringExpr(cur.Rhs[0], strVars)) && !blockExitsAfter(parentBlock, cur) {
					ln := line(cur.Pos())
					if !isAllowedLine(allowed, ln) {
						issues = append(issues, perfIssue{
							Rule:   "loop-string-concat",
							Line:   ln,
							Detail: "string += inside loop (use strings.Builder)",
						})
					}
				}
			}
		case *ast.CallExpr:
			if loopDepth > 0 {
				if sel, ok := cur.Fun.(*ast.SelectorExpr); ok {
					ln := line(cur.Pos())
					if x, ok := sel.X.(*ast.Ident); ok {
						if aliases.regexpNames[x.Name] && (sel.Sel.Name == "Compile" || sel.Sel.Name == "MustCompile" ||
							sel.Sel.Name == "CompilePOSIX" || sel.Sel.Name == "MustCompilePOSIX") {
							if !isAllowedLine(allowed, ln) {
								issues = append(issues, perfIssue{
									Rule:   "loop-regexp-compile",
									Line:   ln,
									Detail: x.Name + "." + sel.Sel.Name + " inside loop (hoist to package var)",
								})
							}
						}
						if aliases.execNames[x.Name] && (sel.Sel.Name == "Command" || sel.Sel.Name == "CommandContext") {
							if !isAllowedLine(allowed, ln) {
								issues = append(issues, perfIssue{
									Rule:   "loop-subprocess",
									Line:   ln,
									Detail: x.Name + "." + sel.Sel.Name + " inside loop (batch or annotate // perf:allow <reason>)",
								})
							}
						}
					}
					if len(cur.Args) >= 1 && (sel.Sel.Name == "Query" || sel.Sel.Name == "QueryContext" ||
						sel.Sel.Name == "QueryRow" || sel.Sel.Name == "QueryRowContext") {
						if !isAllowedLine(allowed, ln) {
							issues = append(issues, perfIssue{
								Rule:   "loop-sql-query",
								Line:   ln,
								Detail: "." + sel.Sel.Name + "() inside loop (batch IN query or annotate // perf:allow <reason>)",
							})
						}
					}
				}
			}
		}
		ast.Inspect(node, func(child ast.Node) bool {
			if child == node {
				return true
			}
			walk(child, loopDepth, parentBlock)
			return false
		})
	}
	walk(body, 0, nil)
	return issues
}

func collectSerialAllowLines(file *ast.File, set *token.FileSet) map[int]bool {
	allowed := map[int]bool{}
	for _, cg := range file.Comments {
		for _, c := range cg.List {
			lower := strings.ToLower(c.Text)
			if idx := strings.Index(lower, "serial:"); idx >= 0 {
				rest := strings.TrimSpace(strings.TrimSuffix(c.Text[idx+len("serial:"):], "*/"))
				if rest != "" {
					startLine := set.PositionFor(c.Pos(), false).Line
					endLine := set.PositionFor(c.End(), false).Line
					for ln := startLine; ln <= endLine; ln++ {
						allowed[ln] = true
					}
				}
			}
		}
	}
	return allowed
}

func isTestingTParam(params *ast.FieldList) (string, bool) {
	if params == nil || len(params.List) != 1 || len(params.List[0].Names) != 1 {
		return "", false
	}
	star, ok := params.List[0].Type.(*ast.StarExpr)
	if !ok {
		return "", false
	}
	sel, ok := star.X.(*ast.SelectorExpr)
	if !ok || sel.Sel.Name != "T" {
		return "", false
	}
	return params.List[0].Names[0].Name, true
}

func scanSerialTests(file *ast.File, set *token.FileSet) []serialTest {
	var serial []serialTest
	var allowLines map[int]bool
	line := func(p token.Pos) int { return set.PositionFor(p, false).Line }

	for _, decl := range file.Decls {
		fn, ok := decl.(*ast.FuncDecl)
		if !ok || fn.Recv != nil || fn.Body == nil {
			continue
		}
		name := fn.Name.Name
		if !strings.HasPrefix(name, "Test") || name == "TestMain" || strings.Contains(name, "Helper") {
			continue
		}
		tName, ok := isTestingTParam(fn.Type.Params)
		if !ok {
			continue
		}
		hasParallel := false
		mutatesGlobal := false
		ast.Inspect(fn.Body, func(n ast.Node) bool {
			ce, ok := n.(*ast.CallExpr)
			if !ok {
				return true
			}
			sel, ok := ce.Fun.(*ast.SelectorExpr)
			if !ok {
				return true
			}
			if id, ok := sel.X.(*ast.Ident); ok && id.Name == tName && sel.Sel.Name == "Parallel" {
				hasParallel = true
				return false
			}
			switch sel.Sel.Name {
			case "Setenv", "Unsetenv", "Chdir", "SetHostLocaleForTest", "SetFeedbackTargetOverride", "IsolateTestHome", "SetOutputForTest":
				mutatesGlobal = true
				return false
			}
			return true
		})
		if hasParallel || mutatesGlobal {
			continue
		}
		if allowLines == nil {
			allowLines = collectSerialAllowLines(file, set)
		}
		declLine := line(fn.Pos())
		bodyLine := line(fn.Body.Lbrace)
		exempt := false
		for ln := declLine - 1; ln <= bodyLine+2; ln++ {
			if allowLines[ln] {
				exempt = true
				break
			}
		}
		if fn.Doc != nil && !exempt {
			for ln := line(fn.Doc.Pos()); ln <= line(fn.Doc.End()); ln++ {
				if allowLines[ln] {
					exempt = true
					break
				}
			}
		}
		if !exempt {
			serial = append(serial, serialTest{Name: name, Line: declLine})
		}
	}
	return serial
}

func collectFileSymbols(file *ast.File) ([]string, []string) {
	var topFuncs, idents []string
	seen := map[string]bool{}
	skip := map[ast.Node]bool{}
	for _, decl := range file.Decls {
		if fn, ok := decl.(*ast.FuncDecl); ok && fn.Recv == nil && fn.Name.Name != "init" && fn.Name.Name != "_" {
			topFuncs = append(topFuncs, fn.Name.Name)
		}
		var roots []ast.Node
		switch d := decl.(type) {
		case *ast.FuncDecl:
			if d.Body != nil {
				roots = append(roots, d.Body)
			}
		case *ast.GenDecl:
			for _, sp := range d.Specs {
				if vs, ok := sp.(*ast.ValueSpec); ok {
					for _, val := range vs.Values {
						roots = append(roots, val)
					}
				}
			}
		}
		for _, r := range roots {
			ast.Inspect(r, func(n ast.Node) bool {
				if skip[n] {
					return false
				}
				switch v := n.(type) {
				case *ast.SelectorExpr:
					skip[v.Sel] = true
				case *ast.KeyValueExpr:
					skip[v.Key] = true
				case *ast.Ident:
					if len(v.Name) > 1 && !seen[v.Name] {
						seen[v.Name] = true
						idents = append(idents, v.Name)
					}
				}
				return true
			})
		}
	}
	return topFuncs, idents
}

func analyze(src string, withSymbols bool) analysis {
	var result analysis
	set := token.NewFileSet()
	// Historical revisions can be incomplete. Return the partial AST and diagnostic.
	file, err := parser.ParseFile(set, "", src, parser.SkipObjectResolution|parser.ParseComments)
	if err != nil {
		result.ParseError = err.Error()
	}
	if file == nil {
		return result
	}
	internalImports, aliases := collectImportAliases(file)
	result.Imports = internalImports
	result.SerialTests = scanSerialTests(file, set)
	if withSymbols {
		result.TopFuncs, result.Idents = collectFileSymbols(file)
	}
	allowed := collectPerfAllowLines(file, set)
	line := func(p token.Pos) int { return set.PositionFor(p, false).Line }

	ast.Inspect(file, func(n ast.Node) bool {
		var body *ast.BlockStmt
		var results *ast.FieldList
		var name, display string
		switch f := n.(type) {
		case *ast.IfStmt, *ast.ForStmt, *ast.RangeStmt, *ast.CaseClause, *ast.SwitchStmt, *ast.TypeSwitchStmt:
			result.Branches++
			return true
		case *ast.FuncDecl:
			body, results, name, display = f.Body, f.Type.Results, f.Name.Name, f.Name.Name
			if f.Recv != nil && len(f.Recv.List) > 0 {
				recv := strings.TrimPrefix(types.ExprString(f.Recv.List[0].Type), "*")
				display = recv + "." + name
			}
		case *ast.FuncLit:
			body, results, name, display = f.Body, f.Type.Results, "func", "func@"+strconv.Itoa(line(f.Pos()))
		default:
			return true
		}
		if body == nil {
			return false
		}
		result.PerfIssues = append(result.PerfIssues, scanFuncPerf(n, body, results, aliases, allowed, line)...)
		if line(body.End())-line(n.Pos())+1 >= minFuncLines {
			fn := function{Name: name, DisplayName: display, Line: line(n.Pos()), EndLine: line(body.End())}
			ast.Inspect(body, func(stmt ast.Node) bool {
				switch stmt.(type) {
				case *ast.IfStmt, *ast.ForStmt, *ast.RangeStmt, *ast.CaseClause, *ast.SwitchStmt, *ast.TypeSwitchStmt:
					fn.Branches++
				}
				return true
			})
			result.Functions = append(result.Functions, fn)
		}
		return true
	})
	return result
}

func main() {
	withSymbols := len(os.Args) > 1 && os.Args[1] == "-symbols"
	in, out := json.NewDecoder(os.Stdin), json.NewEncoder(os.Stdout)
	for {
		var src string
		if err := in.Decode(&src); err == io.EOF {
			return
		} else if err != nil {
			log.Fatal(err)
		}
		if err := out.Encode(analyze(src, withSymbols)); err != nil {
			log.Fatal(err)
		}
	}
}
