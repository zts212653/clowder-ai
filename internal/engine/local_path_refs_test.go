package engine

import (
	"context"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"

	"github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

func TestExtractReferencedLocalPaths(t *testing.T) {
	t.Parallel()
	cwd := t.TempDir()
	insideFile := filepath.Join(cwd, "in_repo.txt")
	if err := os.WriteFile(insideFile, []byte("repo"), 0o600); err != nil {
		t.Fatal(err)
	}

	extRoot := t.TempDir()
	bigFile := filepath.Join(extRoot, "big dataset 2026.parquet")
	if err := os.WriteFile(bigFile, []byte("parquet-bytes"), 0o600); err != nil {
		t.Fatal(err)
	}
	subDir := filepath.Join(extRoot, "AI 记忆")
	if err := os.MkdirAll(subDir, 0o700); err != nil {
		t.Fatal(err)
	}
	shotPNG := filepath.Join(subDir, "bug shot.png")
	if err := os.WriteFile(shotPNG, []byte{0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a}, 0o600); err != nil {
		t.Fatal(err)
	}
	fencedFile := filepath.Join(t.TempDir(), "ignored.png")
	if err := os.WriteFile(fencedFile, []byte("ignored"), 0o600); err != nil {
		t.Fatal(err)
	}
	missingFile := filepath.Join(extRoot, "missing.mp4")

	content := fmt.Sprintf(
		"帮我分析 `%s`、`%s`、`%s:12-20`、`%s`、`%s` 和 `/`\n```\n`%s`\n```",
		bigFile, subDir, insideFile, shotPNG, missingFile, fencedFile,
	)

	dirs, imgs := extractReferencedLocalPaths(content, cwd, nil, nil)
	if len(dirs) != 2 {
		t.Fatalf("expected 2 external dirs (%q and %q), got %v", extRoot, subDir, dirs)
	}
	if dirs[0] != extRoot || dirs[1] != subDir {
		t.Fatalf("unexpected extra dirs: %v (want [%q %q])", dirs, extRoot, subDir)
	}
	if len(imgs) != 1 {
		t.Fatalf("expected 1 referenced local image, got %+v", imgs)
	}
	if imgs[0].Path != shotPNG || !imgs[0].IsImage || imgs[0].MimeType != "image/png" {
		t.Fatalf("unexpected image attachment: %+v", imgs[0])
	}
}

func TestRunTurnGrantsAdditionalDirsAndImagesForReferencedLocalPaths(t *testing.T) {
	t.Parallel()
	var mu sync.Mutex
	var recorded []runtime.RunRequest

	eng, st := setupTestEngine(t, func(ctx context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
		mu.Lock()
		recorded = append(recorded, req)
		mu.Unlock()
		emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "ok"})
	})

	ctx := context.Background()
	repoDir := t.TempDir()
	proj, err := st.EnsureProject(ctx, "repo", repoDir)
	if err != nil {
		t.Fatal(err)
	}
	tp, err := st.CreateTopic(ctx, store.Topic{Title: "path-ref-test"}, []string{proj.ID})
	if err != nil {
		t.Fatal(err)
	}

	extDir := t.TempDir()
	extVideo := filepath.Join(extDir, "demo 1080p.mp4")
	if err := os.WriteFile(extVideo, []byte("video"), 0o600); err != nil {
		t.Fatal(err)
	}
	extImg := filepath.Join(extDir, "screen.png")
	if err := os.WriteFile(extImg, []byte("pngdata"), 0o600); err != nil {
		t.Fatal(err)
	}

	content := fmt.Sprintf("@claude 帮我分析 `%s` 和 `%s`", extVideo, extImg)
	if _, err := eng.PostUserMessage(ctx, PostInput{
		TopicID: tp.ID,
		Content: content,
	}); err != nil {
		t.Fatalf("PostUserMessage: %v", err)
	}
	eng.Wait()

	mu.Lock()
	defer mu.Unlock()
	if len(recorded) == 0 {
		t.Fatalf("expected mock runner to be called")
	}
	call := recorded[0]
	foundDir := false
	for _, d := range call.AdditionalDirs {
		if d == extDir {
			foundDir = true
			break
		}
	}
	if !foundDir {
		t.Fatalf("expected %q in AdditionalDirs, got %v", extDir, call.AdditionalDirs)
	}
	foundImg := false
	for _, a := range call.Attachments {
		if a.Path == extImg && a.IsImage {
			foundImg = true
			break
		}
	}
	if !foundImg {
		t.Fatalf("expected referenced image %q in runtime attachments, got %+v", extImg, call.Attachments)
	}
}

func TestResolveLocalFileURIsInEnginePaths(t *testing.T) {
	t.Parallel()
	dir := t.TempDir()
	img := filepath.Join(dir, "shot.png")
	if err := os.WriteFile(img, []byte{0x89, 0x50, 0x4e, 0x47}, 0o600); err != nil {
		t.Fatal(err)
	}
	slashPath := filepath.ToSlash(img)
	twoSlashURI := "file://" + slashPath
	threeSlashURI := "file:///" + strings.TrimPrefix(slashPath, "/")
	upperTwoSlashURI := "FILE://" + slashPath

	for _, uri := range []string{twoSlashURI, threeSlashURI, upperTwoSlashURI, twoSlashURI + "#L1-L2"} {
		got, ok := resolveExplicitExistingLocalPath(uri)
		if !ok || got != img {
			t.Errorf("resolveExplicitExistingLocalPath(%q) = (%q, %v), want (%q, true)", uri, got, ok, img)
		}
	}

	for _, uri := range []string{twoSlashURI, threeSlashURI, upperTwoSlashURI} {
		if got := resolveToolImageLocalPath(uri, dir); got != img {
			t.Errorf("resolveToolImageLocalPath(%q) = %q, want %q", uri, got, img)
		}
	}

	for _, bad := range []string{
		"file://192.0.2.1/share/shot.png",
		"file:////192.0.2.1/share/shot.png",
		`file:///\\192.0.2.1\share\shot.png`,
		`file://C:\\192.0.2.1\share\shot.png`,
		`file://C://192.0.2.1/share/shot.png`,
		`file://C:/??/C:/Windows/shot.png`,
	} {
		if got, ok := resolveExplicitExistingLocalPath(bad); ok {
			t.Errorf("resolveExplicitExistingLocalPath(%q) unexpectedly resolved to %q", bad, got)
		}
		if got := resolveToolImageLocalPath(bad, dir); got != "" {
			t.Errorf("resolveToolImageLocalPath(%q) unexpectedly resolved to %q", bad, got)
		}
	}
}
