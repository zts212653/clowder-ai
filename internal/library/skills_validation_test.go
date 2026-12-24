package library

import (
	"context"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestImportSkillInvalidNameFieldErrors(t *testing.T) {
	t.Parallel()
	cases := []struct {
		name        string
		dirName     string
		skillMD     string
		wantContain []string
		wantExclude []string
	}{
		{
			name:    "single_skill_chinese_frontmatter_name",
			dirName: "ascii-dir",
			skillMD: "---\nname: 中文技能名\ndescription: ascii desc\n---\n# Body\n",
			wantContain: []string{
				`invalid skill name "中文技能名"`,
				`SKILL.md "name"`,
				"contains no valid ASCII characters",
				"ASCII letter or digit",
				"1-64 chars",
			},
			wantExclude: []string{"no valid skills could be imported"},
		},
		{
			name:    "single_skill_emoji_frontmatter_name",
			dirName: "emoji-dir",
			skillMD: "---\nname: 🚀🔥\ndescription: emoji\n---\n# Body\n",
			wantContain: []string{
				`invalid skill name "🚀🔥"`,
				`SKILL.md "name"`,
				"contains no valid ASCII characters",
				"ASCII letter or digit",
			},
			wantExclude: []string{"no valid skills could be imported"},
		},
		{
			name:    "single_skill_symbol_directory_name",
			dirName: "---",
			skillMD: "# No frontmatter skill\n",
			wantContain: []string{
				`invalid skill name "---"`,
				"directory name",
				"contains no valid ASCII characters",
				"ASCII letter or digit",
			},
			wantExclude: []string{"no valid skills could be imported"},
		},
		{
			name:    "single_skill_chinese_directory_name_without_meta_name",
			dirName: "中文技能",
			skillMD: "---\ndescription: only desc\n---\n# Body\n",
			wantContain: []string{
				`invalid skill name "中文技能"`,
				"directory name",
				"contains no valid ASCII characters",
				"ASCII letter or digit",
			},
			wantExclude: []string{"no valid skills could be imported"},
		},
		{
			name:    "single_skill_leading_underscore_frontmatter_name",
			dirName: "ascii-dir",
			skillMD: "---\nname: _my_skill\ndescription: leading underscore\n---\n",
			wantContain: []string{
				`invalid skill name "_my_skill"`,
				`SKILL.md "name"`,
				"ASCII letter or digit",
				"1-64 chars",
			},
			wantExclude: []string{"contains no valid ASCII characters", "sanitized to"},
		},
		{
			name:    "single_skill_leading_underscore_with_non_ascii",
			dirName: "ascii-dir",
			skillMD: "---\nname: _中文\ndescription: mixed\n---\n",
			wantContain: []string{
				`invalid skill name "_中文"`,
				`SKILL.md "name"`,
				`sanitized to "_"`,
				"ASCII letter or digit",
			},
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			mgr, _ := setupTestEnv(t)
			src := filepath.Join(t.TempDir(), tc.dirName)
			if err := os.MkdirAll(src, 0o755); err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(filepath.Join(src, "SKILL.md"), []byte(tc.skillMD), 0o644); err != nil {
				t.Fatal(err)
			}

			_, _, err := mgr.ImportSkills(context.Background(), src, nil, false)
			if err == nil {
				t.Fatalf("expected error for %s, got nil", tc.name)
			}
			msg := err.Error()
			for _, sub := range tc.wantContain {
				if !strings.Contains(msg, sub) {
					t.Errorf("error %q missing expected substring %q", msg, sub)
				}
			}
			for _, sub := range tc.wantExclude {
				if strings.Contains(msg, sub) {
					t.Errorf("error %q should not contain %q", msg, sub)
				}
			}
		})
	}
}

func TestImportMultiSkillDirectoryInvalidAndPartial(t *testing.T) {
	t.Parallel()
	t.Run("all_invalid_multiple_subdirs", func(t *testing.T) {
		mgr, _ := setupTestEnv(t)
		batch := filepath.Join(t.TempDir(), "batch")
		for _, sub := range []string{"中文技能", "🚀"} {
			dir := filepath.Join(batch, sub)
			if err := os.MkdirAll(dir, 0o755); err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(filepath.Join(dir, "SKILL.md"), []byte("# Body\n"), 0o644); err != nil {
				t.Fatal(err)
			}
		}

		_, _, err := mgr.ImportSkills(context.Background(), batch, nil, false)
		if err == nil {
			t.Fatal("expected error for all-invalid multi-skill directory")
		}
		msg := err.Error()
		for _, sub := range []string{
			"all 2 discovered skill(s) have invalid names",
			`directory name "中文技能"`,
			`directory name "🚀"`,
			"ASCII letter or digit",
			"1-64 chars",
		} {
			if !strings.Contains(msg, sub) {
				t.Errorf("error %q missing expected substring %q", msg, sub)
			}
		}
		view, vErr := mgr.View()
		if vErr != nil {
			t.Fatal(vErr)
		}
		if len(view.Skills) != 0 {
			t.Fatalf("expected 0 skills imported, got %+v", view.Skills)
		}
	})

	t.Run("single_invalid_nested_subdir", func(t *testing.T) {
		mgr, _ := setupTestEnv(t)
		batch := filepath.Join(t.TempDir(), "batch")
		dir := filepath.Join(batch, "nested", "中文技能")
		if err := os.MkdirAll(dir, 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(dir, "SKILL.md"), []byte("# Body\n"), 0o644); err != nil {
			t.Fatal(err)
		}

		_, _, err := mgr.ImportSkills(context.Background(), batch, nil, false)
		if err == nil {
			t.Fatal("expected error for single invalid nested subdir")
		}
		msg := err.Error()
		for _, sub := range []string{
			`invalid skill name "中文技能"`,
			`directory name at "nested/中文技能"`,
			"ASCII letter or digit",
		} {
			if !strings.Contains(msg, sub) {
				t.Errorf("error %q missing expected substring %q", msg, sub)
			}
		}
	})

	t.Run("all_invalid_truncates_beyond_five", func(t *testing.T) {
		mgr, _ := setupTestEnv(t)
		batch := filepath.Join(t.TempDir(), "batch")
		for i := 1; i <= 7; i++ {
			dir := filepath.Join(batch, strings.Repeat("中", i))
			if err := os.MkdirAll(dir, 0o755); err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(filepath.Join(dir, "SKILL.md"), []byte("# Body\n"), 0o644); err != nil {
				t.Fatal(err)
			}
		}

		_, _, err := mgr.ImportSkills(context.Background(), batch, nil, false)
		if err == nil {
			t.Fatal("expected error for 7 invalid subdirs")
		}
		msg := err.Error()
		if !strings.Contains(msg, "all 7 discovered skill(s) have invalid names") || !strings.Contains(msg, "and 2 more") {
			t.Fatalf("unexpected truncated error message: %q", msg)
		}
	})

	t.Run("partial_valid_and_invalid_imports_valid_only", func(t *testing.T) {
		mgr, _ := setupTestEnv(t)
		batch := filepath.Join(t.TempDir(), "batch")
		for _, sub := range []string{"good-skill", "中文技能"} {
			dir := filepath.Join(batch, sub)
			if err := os.MkdirAll(dir, 0o755); err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(filepath.Join(dir, "SKILL.md"), []byte("---\ndescription: desc\n---\n# Body\n"), 0o644); err != nil {
				t.Fatal(err)
			}
		}

		imported, _, err := mgr.ImportSkills(context.Background(), batch, nil, false)
		if err != nil {
			t.Fatalf("expected partial batch import to succeed for valid skill, got %v", err)
		}
		if len(imported) != 1 || imported[0].Name != "good-skill" {
			t.Fatalf("expected only good-skill imported, got %+v", imported)
		}
	})
}

func TestImportSkillPreservesExistingSanitization(t *testing.T) {
	t.Parallel()
	cases := []struct {
		rawName  string
		wantName string
	}{
		{rawName: "../../evil-skill", wantName: "evil-skill"},
		{rawName: "<script>alert(1)</script>", wantName: "script-alert-1-script"},
		{rawName: `a/b\c`, wantName: "a-b-c"},
		{rawName: "ascii-name", wantName: "ascii-name"},
	}

	for _, tc := range cases {
		t.Run(tc.wantName, func(t *testing.T) {
			mgr, _ := setupTestEnv(t)
			src := filepath.Join(t.TempDir(), "src-skill")
			if err := os.MkdirAll(src, 0o755); err != nil {
				t.Fatal(err)
			}
			skillMD := fmt.Sprintf("---\nname: %s\ndescription: 中文描述 🚀\n---\n# Body\n", tc.rawName)
			if err := os.WriteFile(filepath.Join(src, "SKILL.md"), []byte(skillMD), 0o644); err != nil {
				t.Fatal(err)
			}

			imported, _, err := mgr.ImportSkills(context.Background(), src, nil, false)
			if err != nil {
				t.Fatalf("ImportSkills(%q) failed: %v", tc.rawName, err)
			}
			if len(imported) != 1 || imported[0].Name != tc.wantName {
				t.Fatalf("expected sanitized skill name %q, got %+v", tc.wantName, imported)
			}
		})
	}
}
