package main

import (
	"bytes"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/meow-club/clowder-ai-air/internal/library"
)

func TestLibraryCLIWorkflow(t *testing.T) {
	t.Parallel()
	home := t.TempDir()
	_ = os.MkdirAll(filepath.Join(home, ".codex"), 0o755)
	_ = os.MkdirAll(filepath.Join(home, ".claude"), 0o755)

	mgr := library.NewManager(filepath.Join(home, ".clowder-l", "library"), library.Options{
		HomeDir:     home,
		DisablePATH: true,
	})

	run := func(stdin string, args ...string) string {
		t.Helper()
		var out bytes.Buffer
		if err := runLibraryWithManager(mgr, args, strings.NewReader(stdin), &out); err != nil {
			t.Fatalf("clowder library %v failed: %v\nout=%s", args, err, out.String())
		}
		return out.String()
	}

	// 1. Instructions set via stdin + enable codex
	run("", "instructions", "agents", "codex")
	run("CLI Rule 1", "instructions", "set", "-")
	gotMD, err := os.ReadFile(filepath.Join(home, ".codex", "AGENTS.md"))
	if err != nil || !strings.Contains(string(gotMD), "CLI Rule 1") {
		t.Fatalf("expected CLI Rule 1 in codex AGENTS.md, err=%v\n%s", err, string(gotMD))
	}

	// 2. MCP add + show + off
	run("", "mcp", "add", "demo", "npx", "-y", "demo-mcp", "--agents", "claude,codex", "--env", "FOO=bar")
	showOut := run("", "mcp", "show", "demo")
	if !strings.Contains(showOut, `"command": "npx"`) || !strings.Contains(showOut, `"FOO": "bar"`) {
		t.Fatalf("unexpected mcp show output:\n%s", showOut)
	}
	run("", "mcp", "off", "demo")

	// 3. Skill add + mode
	skSrc := filepath.Join(t.TempDir(), "cli-skill")
	_ = os.MkdirAll(skSrc, 0o755)
	_ = os.WriteFile(filepath.Join(skSrc, "SKILL.md"), []byte("---\nname: cli-skill\ndescription: CLI skill\n---\n"), 0o644)
	addOut := run("", "skill", "add", skSrc, "--agents", "claude")
	if !strings.Contains(addOut, "cli-skill") {
		t.Fatalf("unexpected skill add output:\n%s", addOut)
	}

	for _, mode := range []string{"all", "none", "codex"} {
		run("", "mcp", "agents", "demo", mode)
		run("", "skill", "agents", "cli-skill", mode)
		v, err := mgr.View()
		if err != nil {
			t.Fatal(err)
		}
		want := ""
		if mode == "codex" {
			want = mode
		}
		if v.MCP[0].AllAgents != (mode == "all") || v.Skills[0].AllAgents != (mode == "all") || strings.Join(v.MCP[0].Agents, ",") != want || strings.Join(v.Skills[0].Agents, ",") != want {
			t.Fatalf("mode %s: %+v %+v", mode, v.MCP, v.Skills)
		}
	}

	// 4. Status JSON
	statusJSON := run("", "status", "--json")
	if !strings.Contains(statusJSON, `"cli-skill"`) || !strings.Contains(statusJSON, `"demo"`) {
		t.Fatalf("unexpected status JSON:\n%s", statusJSON)
	}

	// 5. Built-in user-profile update via stdin + delete + restore
	run("# 我的画像\n偏好 Go", "instructions", "set", "-", "--set", library.UserProfileSetID)
	instrOut := run("", "instructions")
	if !strings.Contains(instrOut, "偏好 Go") {
		t.Fatalf("expected updated user-profile in instructions output:\n%s", instrOut)
	}
	run("", "instructions", "rm", library.UserProfileSetID)
	restoreOut := run("", "instructions", "restore", library.UserProfileSetID)
	if !strings.Contains(restoreOut, library.UserProfileSetID) {
		t.Fatalf("unexpected restore output:\n%s", restoreOut)
	}

	// 6. MCP cleanup + off/rm --cleanup-external (and non-zero exit on cleanup failure)
	run("", "mcp", "off", "demo", "--cleanup-external")
	cleanupOut := run("", "mcp", "cleanup", "demo", "--json")
	if !strings.Contains(cleanupOut, `"name": "demo"`) {
		t.Fatalf("unexpected mcp cleanup json:\n%s", cleanupOut)
	}
	claudePath := filepath.Join(home, ".claude.json")
	_ = os.WriteFile(claudePath, []byte(`{"mcpServers":{"demo":{"command":"npx","args":["-y","demo-mcp"],"env":{"FOO":"bar"}}}}`+"\n"), 0o600)
	blocker := filepath.Join(home, ".clowder-l", "library", "backups")
	_ = os.RemoveAll(blocker)
	if err := os.WriteFile(blocker, []byte("block"), 0o600); err != nil {
		t.Fatal(err)
	}
	var failBuf bytes.Buffer
	if err := runLibraryWithManager(mgr, []string{"mcp", "cleanup", "demo"}, strings.NewReader(""), &failBuf); err == nil {
		t.Fatalf("expected non-zero error on cleanup failure, out=%s", failBuf.String())
	}
	_ = os.Remove(blocker)
	run("", "mcp", "rm", "demo", "--cleanup-external")

	// 7. Reject misplaced "router" subcommand under instructions/skill (only valid under mcp).
	for _, bad := range [][]string{{"instructions", "router"}, {"skill", "router"}} {
		var errBuf bytes.Buffer
		if err := runLibraryWithManager(mgr, bad, strings.NewReader(""), &errBuf); err == nil {
			t.Fatalf("expected unknown subcommand error for %v, got nil (out=%s)", bad, errBuf.String())
		}
	}

	// 8. MCP add with "--" passthrough args + project overrides.
	run("", "mcp", "add", "dash", "--agents", "claude", "--", "demo-bin", "--flag-x")
	if got := run("", "mcp", "show", "dash"); !strings.Contains(got, `"--flag-x"`) {
		t.Fatalf("expected --flag-x preserved after --:\n%s", got)
	}
	projDir := t.TempDir()
	run("", "project", "add", projDir)
	run("", "project", "skill", projDir, "cli-skill", "all")
	run("", "project", "mcp", projDir, "dash", "claude")
}
