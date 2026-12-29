package main

import (
	"bytes"
	"context"
	"encoding/json"
	"mime/multipart"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"testing"

	"github.com/meow-club/clowder-ai-air/internal/engine"
	"github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/server"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

func TestWorkCLIPublishAndList(t *testing.T) {
	tmp := t.TempDir()
	dbPath := filepath.Join(tmp, "work-cli.db")

	st, err := store.Open(dbPath)
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	defer st.Close()

	ctx := context.Background()
	_, _ = st.CreateAgent(ctx, store.Agent{ID: "claude", Name: "Claude", DisplayName: "小黑", Adapter: "mock", Available: true})
	proj, _ := st.EnsureProject(ctx, "clowder-ai", tmp)
	topic, _ := st.CreateTopic(ctx, store.Topic{Title: "CLI 作品测试"}, []string{proj.ID})

	reg := runtime.NewDefaultRegistry()
	eng := engine.New(st, reg)
	srv := server.New(st, eng, reg)
	defer srv.Close()

	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()
	eng.SetCLIEnv(ts.URL, "clowder", dbPath)

	t.Setenv("CLOWDER_API_URL", ts.URL)
	t.Setenv("CLOWDER_TOPIC_ID", topic.ID)
	t.Setenv("CLOWDER_AGENT_ID", "claude")

	sampleFile := filepath.Join(tmp, "design.md")
	if err := os.WriteFile(sampleFile, []byte("# 作品库设计\n\n第一版说明。\n"), 0o644); err != nil {
		t.Fatal(err)
	}

	var out1 bytes.Buffer
	if err := runWorkCLI([]string{"publish", sampleFile, "--slug", "works-design", "--title", "作品库设计", "--note", "初版"}, "", &out1); err != nil {
		t.Fatalf("publish v1: %v", err)
	}
	if !strings.Contains(out1.String(), "slug=works-design, v1") {
		t.Fatalf("unexpected v1 output: %s", out1.String())
	}

	// Publish v2 with updated content
	if err := os.WriteFile(sampleFile, []byte("# 作品库设计 v2\n\n补充版本快照。\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	var out2 bytes.Buffer
	if err := runWorkCLI([]string{"publish", sampleFile, "--slug", "works-design", "--note", "补充快照"}, "", &out2); err != nil {
		t.Fatalf("publish v2: %v", err)
	}
	if !strings.Contains(out2.String(), "slug=works-design, v2") {
		t.Fatalf("unexpected v2 output: %s", out2.String())
	}

	// List as JSON and verify latestVersion == 2
	var listJSON bytes.Buffer
	if err := runWorkCLI([]string{"list", "--current", "--json"}, "", &listJSON); err != nil {
		t.Fatalf("list --json: %v", err)
	}
	var parsed struct {
		Works []store.Work `json:"works"`
	}
	if err := json.Unmarshal(listJSON.Bytes(), &parsed); err != nil {
		t.Fatalf("decode list json: %v (%s)", err, listJSON.String())
	}
	if len(parsed.Works) != 1 || parsed.Works[0].Slug != "works-design" || parsed.Works[0].LatestVersion != 2 {
		t.Fatalf("unexpected list result: %+v", parsed.Works)
	}
	if parsed.Works[0].Latest == nil || parsed.Works[0].Latest.SourceStatus != "present" {
		t.Fatalf("expected present sourceStatus, got %+v", parsed.Works[0].Latest)
	}

	// Project filter (by name and by subdirectory path) + --versions + sourceStatus flip when source file removed.
	subDir := filepath.Join(tmp, "sub")
	if err := os.MkdirAll(subDir, 0o755); err != nil {
		t.Fatal(err)
	}
	otherProj, _ := st.EnsureProject(ctx, "other-proj", t.TempDir())
	otherTopic, _ := st.CreateTopic(ctx, store.Topic{Title: "其他项目"}, []string{otherProj.ID})
	if err := runWorkCLI([]string{"publish", sampleFile, "--slug", "other-work", "--topic", otherTopic.ID}, "", &bytes.Buffer{}); err != nil {
		t.Fatalf("publish other project work: %v", err)
	}
	if err := os.Remove(sampleFile); err != nil {
		t.Fatal(err)
	}
	var projOut bytes.Buffer
	if err := runWorkCLI([]string{"list", "--project", subDir, "--versions"}, "", &projOut); err != nil {
		t.Fatalf("list --project subdir --versions: %v", err)
	}
	txt := projOut.String()
	if !strings.Contains(txt, "works-design") || strings.Contains(txt, "other-work") ||
		!strings.Contains(txt, "v2 ") || !strings.Contains(txt, "v1 ") ||
		!strings.Contains(txt, "design.md") || !strings.Contains(txt, "[已移走]") {
		t.Fatalf("unexpected project list output:\n%s", txt)
	}
}

func cliPngBytes(tag string) []byte {
	return append([]byte("\x89PNG\r\n\x1a\n"), []byte(tag)...)
}

func cliGifBytes(tag string) []byte {
	return append([]byte("GIF89a"), []byte(tag)...)
}

func TestNaturalLessOrdersDigitsNumerically(t *testing.T) {
	t.Parallel()
	names := []string{"10.png", "2.png", "1.png", "1a.png", "001.png", "b.png"}
	sort.SliceStable(names, func(i, j int) bool { return naturalLess(names[i], names[j]) })
	want := []string{"001.png", "1.png", "1a.png", "2.png", "10.png", "b.png"}
	for i := range want {
		if names[i] != want[i] {
			t.Fatalf("natural order = %v, want %v", names, want)
		}
	}
	if naturalLess("10.png", "2.png") || !naturalLess("2.png", "10.png") {
		t.Fatal("digit runs must compare numerically")
	}
}

func TestResolveWorkGalleryPaths(t *testing.T) {
	t.Parallel()
	dir := t.TempDir()
	for _, name := range []string{"10.png", "2.png", "1.gif", "cover.jpeg", "anim.webp", "notes.txt", "sub.png.txt"} {
		if err := os.WriteFile(filepath.Join(dir, name), cliPngBytes("x"), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.Mkdir(filepath.Join(dir, "folder.png"), 0o755); err != nil { // not a regular file
		t.Fatal(err)
	}
	// Directory: direct regular bitmaps only, natural sort.
	got, err := resolveWorkGalleryPaths([]string{dir})
	if err != nil {
		t.Fatalf("resolve dir: %v", err)
	}
	wantNames := []string{"1.gif", "2.png", "10.png", "anim.webp", "cover.jpeg"}
	if len(got) != len(wantNames) {
		t.Fatalf("dir gallery = %v, want %v", got, wantNames)
	}
	for i, w := range wantNames {
		if filepath.Base(got[i]) != w {
			t.Fatalf("dir gallery[%d] = %q, want %q", i, filepath.Base(got[i]), w)
		}
	}
	// Explicit paths keep argument order (no sorting).
	p10, p2 := filepath.Join(dir, "10.png"), filepath.Join(dir, "2.png")
	got, err = resolveWorkGalleryPaths([]string{p10, p2})
	if err != nil {
		t.Fatalf("resolve explicit: %v", err)
	}
	if len(got) != 2 || got[0] != p10 || got[1] != p2 {
		t.Fatalf("explicit gallery order altered: %v", got)
	}
	// Rejections: single file, unsupported type, missing, directory, too many, empty.
	for _, args := range [][]string{
		{},
		{p10},
		{p10, filepath.Join(dir, "notes.txt")},
		{p10, filepath.Join(dir, "missing.png")},
		{p10, filepath.Join(dir, "folder.png")},
	} {
		if _, err := resolveWorkGalleryPaths(args); err == nil {
			t.Errorf("expected error for %v", args)
		}
	}
	many := make([]string, 101)
	for i := range many {
		many[i] = p2
	}
	if _, err := resolveWorkGalleryPaths(many); err == nil {
		t.Error("expected error for 101 gallery members")
	}

	// Directory scan keeps only regular files: a symlinked .png and a directory-typed entry
	// must be skipped, never silently packed. When symlinks are unavailable (unprivileged
	// Windows), skip the symlink assertions instead of failing the test.
	linkDir := t.TempDir()
	src := filepath.Join(linkDir, "real.png")
	if err := os.WriteFile(src, cliPngBytes("real"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(linkDir, "other.gif"), cliGifBytes("other"), 0o644); err != nil {
		t.Fatal(err)
	}
	linkPath := filepath.Join(linkDir, "00-link.png")
	if err := os.Symlink(src, linkPath); err == nil {
		got, err := resolveWorkGalleryPaths([]string{linkDir})
		if err != nil {
			t.Fatalf("resolve dir with symlink: %v", err)
		}
		for _, p := range got {
			if filepath.Base(p) == "00-link.png" {
				t.Fatalf("directory gallery included symlink %q: %v", p, got)
			}
		}
		// Explicit paths reject symlinks as non-regular members.
		if _, err := resolveWorkGalleryPaths([]string{linkPath, filepath.Join(linkDir, "other.gif")}); err == nil {
			t.Errorf("expected symlink gallery member %q to be rejected", linkPath)
		}
	}
}

// TestWriteGalleryMultipartFileRejectsSymlink proves the upload writer refuses a symlinked
// member before opening it, matching resolveWorkGalleryPaths' rejection.
func TestWriteGalleryMultipartFileRejectsSymlink(t *testing.T) {
	t.Parallel()
	dir := t.TempDir()
	realFile := filepath.Join(dir, "real.png")
	if err := os.WriteFile(realFile, cliPngBytes("real"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.Mkdir(filepath.Join(dir, "folder.png"), 0o755); err != nil {
		t.Fatal(err)
	}
	var buf bytes.Buffer
	mw := multipart.NewWriter(&buf)
	if err := writeGalleryMultipartFile(mw, filepath.Join(dir, "folder.png")); err == nil {
		t.Fatal("expected writeGalleryMultipartFile to reject a directory")
	}
	// Symlink assertion is skipped only when the platform cannot create symlinks
	// (unprivileged Windows), matching TestResolveWorkGalleryPaths.
	linkPath := filepath.Join(dir, "link.png")
	if err := os.Symlink(realFile, linkPath); err == nil {
		if err := writeGalleryMultipartFile(mw, linkPath); err == nil {
			t.Fatalf("expected writeGalleryMultipartFile to reject symlink %q", linkPath)
		}
	}
}

func TestWorkCLIPublishGalleryDirectoryAndExplicitPaths(t *testing.T) {
	tmp := t.TempDir()
	dbPath := filepath.Join(tmp, "work-cli-gallery.db")
	st, err := store.Open(dbPath)
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	defer st.Close()
	ctx := context.Background()
	_, _ = st.CreateAgent(ctx, store.Agent{ID: "claude", Name: "Claude", DisplayName: "小黑", Adapter: "mock", Available: true})
	proj, _ := st.EnsureProject(ctx, "clowder-ai", tmp)
	topic, _ := st.CreateTopic(ctx, store.Topic{Title: "CLI 图集测试"}, []string{proj.ID})
	reg := runtime.NewDefaultRegistry()
	eng := engine.New(st, reg)
	srv := server.New(st, eng, reg)
	defer srv.Close()
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()
	eng.SetCLIEnv(ts.URL, "clowder", dbPath)
	t.Setenv("CLOWDER_API_URL", ts.URL)
	t.Setenv("CLOWDER_TOPIC_ID", topic.ID)
	t.Setenv("CLOUDER_AGENT_ID", "claude")
	t.Setenv("CLOWDER_AGENT_ID", "claude")

	dir := filepath.Join(tmp, "gallery")
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	for name, content := range map[string][]byte{
		"10.png": cliPngBytes("ten"), "2.png": cliPngBytes("two"), "1.gif": cliGifBytes("one"), "readme.txt": []byte("skip me"),
	} {
		if err := os.WriteFile(filepath.Join(dir, name), content, 0o644); err != nil {
			t.Fatal(err)
		}
	}

	// Directory publish: natural order (1.gif, 2.png, 10.png), text output shows the member count.
	var out bytes.Buffer
	if err := runWorkCLI([]string{"publish", "--gallery", dir, "--slug", "cli-gallery", "--title", "CLI 图集", "--note", "目录自然排序"}, "", &out); err != nil {
		t.Fatalf("publish dir gallery: %v", err)
	}
	if !strings.Contains(out.String(), "slug=cli-gallery, v1") || !strings.Contains(out.String(), "图集 3 张") {
		t.Fatalf("unexpected gallery publish output: %s", out.String())
	}
	var raw store.Work
	body, err := http.Get(ts.URL + "/api/v1/works/cli-gallery")
	if err != nil {
		t.Fatal(err)
	}
	defer body.Body.Close()
	if err := json.NewDecoder(body.Body).Decode(&raw); err != nil {
		t.Fatal(err)
	}
	if raw.Latest == nil {
		t.Fatalf("work latest missing: %+v", raw)
	}
	if raw.Latest.SourcePath == "" || raw.Latest.SourceStatus != "present" {
		t.Fatalf("expected directory gallery to record present sourcePath, got %+v", raw.Latest)
	}
	if raw.Latest.ItemCount != 3 || len(raw.Latest.Items) != 3 {
		t.Fatalf("gallery items=%+v", raw.Latest)
	}
	for i, want := range []string{"1.gif", "2.png", "10.png"} {
		if raw.Latest.Items[i].Name != want {
			t.Fatalf("item[%d] = %q, want %q", i, raw.Latest.Items[i].Name, want)
		}
	}

	// Explicit paths publish in argument order as a new version of the same slug.
	p10, p2 := filepath.Join(dir, "10.png"), filepath.Join(dir, "2.png")
	out.Reset()
	if err := runWorkCLI([]string{"publish", "--gallery", p10, p2, "--slug", "cli-gallery", "--json"}, "", &out); err != nil {
		t.Fatalf("publish explicit gallery: %v", err)
	}
	var pub struct {
		Work struct {
			LatestVersion int               `json:"latestVersion"`
			Latest        store.WorkVersion `json:"latest"`
		} `json:"work"`
		Version store.WorkVersion `json:"version"`
	}
	if err := json.Unmarshal(out.Bytes(), &pub); err != nil {
		t.Fatalf("decode json: %v (%s)", err, out.String())
	}
	if pub.Version.Version != 2 || pub.Version.ItemCount != 2 || len(pub.Version.Items) != 2 ||
		pub.Version.Items[0].Name != "10.png" || pub.Version.Items[1].Name != "2.png" || pub.Version.SourcePath != "" {
		t.Fatalf("explicit order/sourcePath mismatch: %+v", pub.Version)
	}

	// list text output surfaces the gallery count from the list projection.
	out.Reset()
	if err := runWorkCLI([]string{"list", "--current"}, "", &out); err != nil {
		t.Fatalf("list: %v", err)
	}
	if !strings.Contains(out.String(), "图集 2 张") {
		t.Fatalf("list output missing gallery count: %s", out.String())
	}

	// Boundary errors surface before any network call.
	for _, args := range [][]string{
		{"publish", "--gallery", p10},
		{"publish", "--gallery", p10, filepath.Join(dir, "readme.txt")},
		{"publish", "--gallery", dir, "--slug", "cli-gallery", "extra-positional"},
	} {
		if err := runWorkCLI(args, "", &bytes.Buffer{}); err == nil {
			t.Errorf("expected error for %v", args)
		}
	}
}
