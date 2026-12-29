package main

import (
	"bytes"
	"strings"
	"testing"

	"github.com/meow-club/clowder-ai-air/internal/i18n"
)

func TestEmbeddedDocsBilingualParity(t *testing.T) {
	t.Parallel()
	zh, err := loadEmbeddedDoc(i18n.LocaleZhCN)
	if err != nil {
		t.Fatalf("load zh doc: %v", err)
	}
	en, err := loadEmbeddedDoc(i18n.LocaleEn)
	if err != nil {
		t.Fatalf("load en doc: %v", err)
	}
	if len(zh.Sections) == 0 || len(zh.Sections) != len(en.Sections) {
		t.Fatalf("section count mismatch: zh=%d en=%d", len(zh.Sections), len(en.Sections))
	}
	for i := range zh.Sections {
		if zh.Sections[i].Slug != en.Sections[i].Slug {
			t.Fatalf("section[%d] slug mismatch: zh=%q en=%q", i, zh.Sections[i].Slug, en.Sections[i].Slug)
		}
		if zh.Sections[i].Title == "" || en.Sections[i].Title == "" || zh.Sections[i].Body == "" || en.Sections[i].Body == "" {
			t.Fatalf("section[%d] %q has empty title or body", i, zh.Sections[i].Slug)
		}
	}
	for _, full := range []string{zh.Full, en.Full} {
		if strings.Contains(full, "<!-- topic:") {
			t.Fatalf("rendered full doc leaked HTML topic marker")
		}
	}
}

func TestRunDocsCLI(t *testing.T) {
	t.Setenv("CLOWDER_LOCALE", "zh-CN")

	var out bytes.Buffer
	if err := runDocsCLI(nil, &out); err != nil {
		t.Fatalf("full zh docs: %v", err)
	}
	if !strings.Contains(out.String(), "面向新手的引导原则") || !strings.Contains(out.String(), "作品库") {
		t.Fatalf("full zh docs missing core sections:\n%s", out.String())
	}

	for _, args := range [][]string{{"--lang", "en", "guide"}, {"guide", "--lang", "en"}} {
		out.Reset()
		if err := runDocsCLI(args, &out); err != nil {
			t.Fatalf("en guide section (%v): %v", args, err)
		}
		if !strings.Contains(out.String(), "Onboarding Guide Principles") || strings.Contains(out.String(), "## Multi-Agent Collaboration") {
			t.Fatalf("en guide section (%v) mismatch:\n%s", args, out.String())
		}
	}

	out.Reset()
	if err := runDocsCLI([]string{"--list"}, &out); err != nil {
		t.Fatalf("--list: %v", err)
	}
	for _, slug := range []string{"guide", "collab", "workspace", "works", "memory", "tools", "automation"} {
		if !strings.Contains(out.String(), slug) {
			t.Errorf("--list missing slug %q:\n%s", slug, out.String())
		}
	}

	// Fuzzy match on Chinese title keyword.
	out.Reset()
	if err := runDocsCLI([]string{"作品库"}, &out); err != nil {
		t.Fatalf("fuzzy topic match: %v", err)
	}
	if !strings.Contains(out.String(), "交互预览与全局作品库") {
		t.Fatalf("fuzzy match returned wrong section:\n%s", out.String())
	}

	// Unknown topic returns error listing available slugs.
	out.Reset()
	err := runDocsCLI([]string{"nonexistent"}, &out)
	if err == nil || !strings.Contains(err.Error(), "guide") {
		t.Fatalf("expected unknown topic error listing available slugs, got: %v", err)
	}

	// Invalid --lang returns error.
	for _, bad := range []string{"12345", "fr"} {
		if err := runDocsCLI([]string{"--lang", bad}, &out); err == nil {
			t.Fatalf("expected error for invalid --lang %q", bad)
		}
	}
}
