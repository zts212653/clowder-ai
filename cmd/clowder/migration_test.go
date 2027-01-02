package main

import (
	"bytes"
	"encoding/json"
	"errors"
	"flag"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/meow-club/clowder-ai-air/internal/library"
)

func TestMigrationCLI(t *testing.T) {
	type reqLog struct {
		sig  string
		body map[string]any
	}
	calls := make(chan reqLog, 10)
	ts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method == http.MethodGet && r.URL.Path == "/api/v1/agents" {
			calls <- reqLog{sig: r.Method + " " + r.URL.Path}
			io.WriteString(w, `{"agents":[{"id":"cat","name":"cat","displayName":"Cat","adapter":"codex","model":"gpt-5","available":true,"accountId":"acct-1","profile":{"summary":"keep"}}]}`)
			return
		}
		var b map[string]any
		if err := json.NewDecoder(r.Body).Decode(&b); err != nil {
			t.Error(err)
		}
		calls <- reqLog{sig: r.Method + " " + r.URL.Path, body: b}
		io.WriteString(w, "{}")
	}))
	defer ts.Close()
	t.Setenv("CLOWDER_API_URL", ts.URL)

	// project add & migrate start
	if err := runProjectCLI([]string{"add", t.TempDir()}, "", io.Discard); err != nil {
		t.Fatal(err)
	}
	if got := <-calls; got.sig != "POST /api/v1/projects" {
		t.Fatal(got)
	}
	if err := runMigrateCLI([]string{"start", t.TempDir()}, "", io.Discard); err != nil {
		t.Fatal(err)
	}
	if got := <-calls; got.sig != "POST /api/v1/migration/start" {
		t.Fatal(got)
	}

	// agent create via JSON defaults available=true and customName=true
	if err := runAgentCLI([]string{"create", `{"name":"cat","adapter":"codex"}`}, "", nil, io.Discard); err != nil {
		t.Fatal(err)
	}
	got := <-calls
	if got.sig != "POST /api/v1/agents" || got.body["available"] != true || got.body["customName"] != true {
		t.Fatalf("unexpected create JSON request: %+v", got)
	}

	for arg, want := range map[string]string{"inherit": "", "priority": "priority", "default": "default"} {
		if err := runAgentCLI([]string{"update", "cat", "--codex-service-tier", arg}, "", nil, io.Discard); err != nil {
			t.Fatal(err)
		}
		<-calls // existing member
		if got := <-calls; got.body["codexServiceTier"] != want {
			t.Fatal(got)
		}
	}
	for arg, want := range map[string]string{"inherit": "", "5m": "5m", "1h": "1h"} {
		if err := runAgentCLI([]string{"update", "cat", "--claude-cache-ttl", arg}, "", nil, io.Discard); err != nil {
			t.Fatal(err)
		}
		<-calls // existing member
		if got := <-calls; got.body["claudeCacheTtl"] != want {
			t.Fatal(got)
		}
	}
	// agent create via flags defaults available=true and customName=true
	if err := runAgentCLI([]string{"create", "--name", "mimi", "--adapter", "claude", "--model", "claude-opus-4-6"}, "", nil, io.Discard); err != nil {
		t.Fatal(err)
	}
	got = <-calls
	if got.sig != "POST /api/v1/agents" || got.body["name"] != "mimi" || got.body["adapter"] != "claude" || got.body["model"] != "claude-opus-4-6" || got.body["available"] != true || got.body["customName"] != true {
		t.Fatalf("unexpected create flags request: %+v", got)
	}

	// agent create via stdin '-'
	if err := runAgentCLI([]string{"create", "-"}, "", strings.NewReader(`{"name":"stdin-cat","adapter":"codex","available":false}`), io.Discard); err != nil {
		t.Fatal(err)
	}
	got = <-calls
	if got.sig != "POST /api/v1/agents" || got.body["name"] != "stdin-cat" || got.body["available"] != false || got.body["customName"] != true {
		t.Fatalf("unexpected create stdin request: %+v", got)
	}

	// agent update via flags does GET -> merge -> PATCH keeping model, available, accountId and dropping profile
	if err := runAgentCLI([]string{"update", "cat", "--display-name", "NewCat"}, "", nil, io.Discard); err != nil {
		t.Fatal(err)
	}
	getCall := <-calls
	patchCall := <-calls
	if getCall.sig != "GET /api/v1/agents" {
		t.Fatalf("expected GET before PATCH, got %+v", getCall)
	}
	if patchCall.sig != "PATCH /api/v1/agents/cat" ||
		patchCall.body["displayName"] != "NewCat" ||
		patchCall.body["model"] != "gpt-5" ||
		patchCall.body["available"] != true ||
		patchCall.body["accountId"] != "acct-1" {
		t.Fatalf("unexpected merged PATCH body: %+v", patchCall)
	}
	if _, hasProfile := patchCall.body["profile"]; hasProfile {
		t.Fatalf("PATCH body should omit profile: %+v", patchCall.body)
	}
}

func TestAgentCreateUpdateHelpAndBoundaries(t *testing.T) {
	var hits int
	ts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hits++
		if r.Method == http.MethodGet && r.URL.Path == "/api/v1/agents" {
			io.WriteString(w, `{"agents":[{"id":"cat","name":"cat","displayName":"Cat","adapter":"codex","available":true}]}`)
			return
		}
		io.WriteString(w, `{}`)
	}))
	defer ts.Close()
	t.Setenv("CLOWDER_API_URL", ts.URL)

	t.Setenv("CLOWDER_LOCALE", "en")
	helpCases := []struct {
		name string
		args []string
		want string
	}{
		{"create --help", []string{"create", "--help"}, "clowder agent create"},
		{"create -h", []string{"create", "-h"}, "clowder agent create"},
		{"create -help", []string{"create", "-help"}, "clowder agent create"},
		{"create with flags then --help", []string{"create", "--name", "mimi", "--help"}, "clowder agent create"},
		{"create with bool flag then -h", []string{"create", "--available", "-h"}, "clowder agent create"},
		{"create --help before flags", []string{"create", "--help", "--name", "mimi"}, "clowder agent create"},
		{"update --help", []string{"update", "--help"}, "clowder agent update"},
		{"update -h", []string{"update", "-h"}, "clowder agent update"},
		{"update -help", []string{"update", "-help"}, "clowder agent update"},
		{"update with id then --help", []string{"update", "cat", "--help"}, "clowder agent update"},
		{"update with flags then -h", []string{"update", "cat", "--display-name", "New", "-h"}, "clowder agent update"},
		{"update --help before id", []string{"update", "--help", "cat"}, "clowder agent update"},
	}
	for _, tc := range helpCases {
		t.Run(tc.name, func(t *testing.T) {
			var out bytes.Buffer
			if err := runAgentCLI(tc.args, "", nil, &out); err != nil {
				t.Fatalf("expected nil error for %v, got %v", tc.args, err)
			}
			got := out.String()
			if !strings.Contains(got, tc.want) || !strings.Contains(got, "--display-name") || !strings.Contains(got, "Usage:") {
				t.Fatalf("unexpected help output for %v:\n%s", tc.args, got)
			}
			if hits != 0 {
				t.Fatalf("help invocation %v unexpectedly made %d HTTP call(s)", tc.args, hits)
			}
		})
	}

	t.Run("zh-CN localized help", func(t *testing.T) {
		t.Setenv("CLOWDER_LOCALE", "zh-CN")
		var out bytes.Buffer
		if err := runAgentCLI([]string{"create", "--help"}, "", nil, &out); err != nil {
			t.Fatalf("create --help err: %v", err)
		}
		if !strings.Contains(out.String(), "用法:") || !strings.Contains(out.String(), "clowder agent create") {
			t.Fatalf("unexpected zh-CN help:\n%s", out.String())
		}
	})

	t.Run("double dash stops help parsing on create", func(t *testing.T) {
		var out bytes.Buffer
		err := runAgentCLI([]string{"create", "--", "--help"}, "", nil, &out)
		if err == nil || !strings.Contains(err.Error(), "invalid JSON payload") {
			t.Fatalf("expected JSON error after --, got err=%v out=%q", err, out.String())
		}
		if out.Len() != 0 {
			t.Fatalf("expected no help output after --, got %q", out.String())
		}
	})

	t.Run("double dash stops help parsing on update", func(t *testing.T) {
		var out bytes.Buffer
		err := runAgentCLI([]string{"update", "--", "--help"}, "", nil, &out)
		if err == nil || !strings.Contains(err.Error(), "no fields provided for agent update") {
			t.Fatalf("expected no-fields error after --, got err=%v out=%q", err, out.String())
		}
		if out.Len() != 0 {
			t.Fatalf("expected no help output after --, got %q", out.String())
		}
	})

	t.Run("flag value --help does not trigger help", func(t *testing.T) {
		var out bytes.Buffer
		if err := runAgentCLI([]string{"update", "cat", "--display-name", "--help"}, "", nil, &out); err != nil {
			t.Fatalf("expected update with --display-name --help to succeed, got %v", err)
		}
		if hits < 2 {
			t.Fatalf("expected GET + PATCH calls, got %d", hits)
		}
	})
}

func TestHandParsedSubcommandsHelp(t *testing.T) {
	t.Parallel()
	t.Run("migrate subcommands", func(t *testing.T) {
		cases := [][]string{
			{"-h"},
			{"--help"},
			{"help"},
			{"detect", "--help"},
			{"detect", t.TempDir(), "-h"},
			{"start", "--help"},
			{"import-providers", "-h"},
			{"import-avatar", "--help"},
			{"import-avatar", t.TempDir(), "cat", "-h"},
		}
		for _, args := range cases {
			var out bytes.Buffer
			if err := runMigrateCLI(args, "", &out); err != nil {
				t.Fatalf("runMigrateCLI(%v) returned err=%v", args, err)
			}
			if !strings.Contains(out.String(), "clowder migrate detect") {
				t.Fatalf("runMigrateCLI(%v) missing usage:\n%s", args, out.String())
			}
		}

		// After --, --help is treated as positional argument, not help flag.
		var out bytes.Buffer
		if err := runMigrateCLI([]string{"import-avatar", "--", "--help"}, "", &out); err == nil {
			t.Fatalf("expected usage error for import-avatar -- --help, got nil")
		}
	})

	t.Run("service subcommands", func(t *testing.T) {
		for _, args := range [][]string{{"--help"}, {"-h"}, {"help"}} {
			var out bytes.Buffer
			if err := runServiceCLI(args, "", &out); err != nil {
				t.Fatalf("runServiceCLI(%v) returned err=%v", args, err)
			}
			if !strings.Contains(out.String(), "clowder service") {
				t.Fatalf("runServiceCLI(%v) missing usage: %q", args, out.String())
			}
		}
		for _, sub := range []string{"uninstall", "status"} {
			var out bytes.Buffer
			err := runServiceCLI([]string{sub, "--help"}, "", &out)
			if !errors.Is(err, flag.ErrHelp) {
				t.Fatalf("runServiceCLI(%s --help) expected flag.ErrHelp, got %v", sub, err)
			}
		}
	})

	t.Run("companion memory and loop help", func(t *testing.T) {
		for _, args := range [][]string{
			{"memory", "--help"},
			{"memory", "-h"},
			{"loop", "--help"},
			{"loop", "-h"},
		} {
			var out bytes.Buffer
			if err := runCompanionCLI(args, "", &out); err != nil {
				t.Fatalf("runCompanionCLI(%v) returned err=%v", args, err)
			}
			if !strings.Contains(out.String(), "clowder companion") {
				t.Fatalf("runCompanionCLI(%v) missing usage:\n%s", args, out.String())
			}
		}
	})

	t.Run("library hand-parsed subcommands help", func(t *testing.T) {
		mgr := library.NewManager(t.TempDir())
		for _, args := range [][]string{
			{"instructions", "--help"},
			{"instructions", "toggle", "--help"},
			{"mcp", "--help"},
			{"mcp", "show", "-h"},
			{"mcp", "router", "--help"},
			{"skill", "--help"},
			{"skill", "how", "--help"},
			{"project", "--help"},
			{"project", "add", "-h"},
		} {
			var out bytes.Buffer
			if err := runLibraryWithManager(mgr, args, nil, &out); err != nil {
				t.Fatalf("runLibraryWithManager(%v) returned err=%v", args, err)
			}
			if out.Len() == 0 {
				t.Fatalf("runLibraryWithManager(%v) produced empty help output", args)
			}
		}
	})

	t.Run("reorderFlagsFirst preserves double dash and rejects unknown flags", func(t *testing.T) {
		got := reorderFlagsFirst([]string{"pos1", "--help"}, nil, nil)
		if len(got) != 2 || got[0] != "--help" || got[1] != "pos1" {
			t.Fatalf("unexpected reordered args: %v", got)
		}

		gotAfterDD := reorderFlagsFirst([]string{"pos1", "--", "--help"}, nil, nil)
		if len(gotAfterDD) != 3 || gotAfterDD[0] != "--" || gotAfterDD[1] != "pos1" || gotAfterDD[2] != "--help" {
			t.Fatalf("unexpected reordered args after --: %v", gotAfterDD)
		}
		fs := flag.NewFlagSet("test", flag.ContinueOnError)
		fs.SetOutput(io.Discard)
		if err := fs.Parse(gotAfterDD); err != nil {
			t.Fatalf("fs.Parse(%v) unexpected err: %v", gotAfterDD, err)
		}
		if args := fs.Args(); len(args) != 2 || args[0] != "pos1" || args[1] != "--help" {
			t.Fatalf("fs.Args() after -- = %v, want [pos1 --help]", args)
		}

		// Trailing bool flag with =value and -- before -x.
		bf := map[string]bool{"--json": true, "-json": true}
		gotBoolEq := reorderFlagsFirst([]string{"--json=true", "--", "-x"}, nil, bf)
		fsBool := flag.NewFlagSet("test-bool", flag.ContinueOnError)
		fsBool.SetOutput(io.Discard)
		asJSON := fsBool.Bool("json", false, "")
		if err := fsBool.Parse(gotBoolEq); err != nil {
			t.Fatalf("fsBool.Parse(%v) err: %v", gotBoolEq, err)
		}
		if !*asJSON || len(fsBool.Args()) != 1 || fsBool.Args()[0] != "-x" {
			t.Fatalf("got json=%v args=%v", *asJSON, fsBool.Args())
		}

		// Unknown flag before -- must NOT be swallowed behind --.
		gotUnknownBeforeDD := reorderFlagsFirst([]string{"--typo", "--", "-x"}, nil, bf)
		fsTypo := flag.NewFlagSet("test-typo", flag.ContinueOnError)
		fsTypo.SetOutput(io.Discard)
		_ = fsTypo.Bool("json", false, "")
		if err := fsTypo.Parse(gotUnknownBeforeDD); err == nil {
			t.Fatalf("expected unknown flag error for %v, got nil", gotUnknownBeforeDD)
		}

		// Unknown flag without -- must still fail.
		for _, bad := range [][]string{{"--json", "--typo"}, {"--json", "-x"}} {
			fsBad := flag.NewFlagSet("test-bad", flag.ContinueOnError)
			fsBad.SetOutput(io.Discard)
			_ = fsBad.Bool("json", false, "")
			if err := fsBad.Parse(reorderFlagsFirst(bad, nil, bf)); err == nil {
				t.Fatalf("expected unknown flag error for %v, got nil", bad)
			}
		}

		// Dash-whitespace text (Markdown bullet) without -- is treated as positional text.
		gotBullet := reorderFlagsFirst([]string{"--json", "- 已完成：A"}, nil, bf)
		fsBullet := flag.NewFlagSet("test-bullet", flag.ContinueOnError)
		fsBullet.SetOutput(io.Discard)
		bulletJSON := fsBullet.Bool("json", false, "")
		if err := fsBullet.Parse(gotBullet); err != nil {
			t.Fatalf("fsBullet.Parse(%v) err: %v", gotBullet, err)
		}
		if !*bulletJSON || len(fsBullet.Args()) != 1 || fsBullet.Args()[0] != "- 已完成：A" {
			t.Fatalf("got bullet json=%v args=%v", *bulletJSON, fsBullet.Args())
		}

		// Trailing value flag missing its argument must not swallow an earlier positional arg.
		vf := flagPairSet("project")
		fsMissing := flag.NewFlagSet("test-missing", flag.ContinueOnError)
		fsMissing.SetOutput(io.Discard)
		_ = fsMissing.String("project", "", "")
		if err := fsMissing.Parse(reorderFlagsFirst([]string{"beta", "--project"}, vf, bf)); err == nil {
			t.Fatalf("expected missing-argument error for trailing value flag")
		}
	})
}
