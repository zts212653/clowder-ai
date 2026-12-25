package main

import (
	"bytes"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestCLIOfflineHelpBilingual(t *testing.T) {
	t.Run("en via CLOWDER_LOCALE without touching DB", func(t *testing.T) {
		t.Setenv("CLOWDER_LOCALE", "en")
		fakeDB := filepath.Join(t.TempDir(), "should-not-exist", "clowder.db")

		var buf bytes.Buffer
		printMainHelp(&buf)
		if !strings.Contains(buf.String(), "Usage:") || strings.Contains(buf.String(), "用法:") {
			t.Fatalf("main help not en: %s", buf.String())
		}

		cases := []struct {
			name string
			run  func(*bytes.Buffer) error
			want string
		}{
			{"library", func(b *bytes.Buffer) error {
				return runLibraryCLI([]string{"--help"}, fakeDB, strings.NewReader(""), b)
			}, "Usage:"},
			{"accounts", func(b *bytes.Buffer) error { return runAccountsCLI([]string{"--help"}, fakeDB, b) }, "Usage:"},
			{"cli", func(b *bytes.Buffer) error { return runCLIToolsCommand([]string{"--help"}, b) }, "Usage:"},
			{"plugin", func(b *bytes.Buffer) error { return runPluginCLI([]string{"--help"}, fakeDB, b) }, "Usage:"},
			{"browser", func(b *bytes.Buffer) error { return runBrowserCLI([]string{"--help"}, fakeDB, b) }, "Usage:"},
			{"mcp", func(b *bytes.Buffer) error { return runMCPCLI([]string{"--help"}, fakeDB, strings.NewReader(""), b) }, "Usage:"},
			{"usage", func(b *bytes.Buffer) error { return runUsageCLI([]string{"--help"}, fakeDB, b) }, "Usage:"},
			{"docs", func(b *bytes.Buffer) error { return runDocsCLI([]string{"--help"}, b) }, "Usage:"},
		}
		for _, tc := range cases {
			var out bytes.Buffer
			if err := tc.run(&out); err != nil {
				t.Fatalf("%s --help returned err: %v", tc.name, err)
			}
			got := out.String()
			if !strings.Contains(got, tc.want) || strings.Contains(got, "用法:") {
				t.Fatalf("%s --help not localized to en:\n%s", tc.name, got)
			}
		}

		if _, err := os.Stat(fakeDB); !os.IsNotExist(err) {
			t.Fatalf("offline --help unexpectedly created DB path %s", fakeDB)
		}
	})

	t.Run("zh-CN via CLOWDER_LOCALE", func(t *testing.T) {
		t.Setenv("CLOWDER_LOCALE", "zh-CN")
		fakeDB := filepath.Join(t.TempDir(), "clowder.db")

		var buf bytes.Buffer
		printMainHelp(&buf)
		if !strings.Contains(buf.String(), "用法:") {
			t.Fatalf("main help not zh-CN: %s", buf.String())
		}
		buf.Reset()
		if err := runLibraryCLI([]string{"--help"}, fakeDB, strings.NewReader(""), &buf); err != nil {
			t.Fatalf("library --help err: %v", err)
		}
		if !strings.Contains(buf.String(), "用法:") {
			t.Fatalf("library help not zh-CN: %s", buf.String())
		}
	})
}
