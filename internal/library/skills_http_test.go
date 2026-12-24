package library

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"context"
	"net/http"
	"net/http/httptest"
	"testing"
)

func TestImportSkillFromGitHubHTTPWithoutGit(t *testing.T) {
	t.Setenv("PATH", t.TempDir())

	var buf bytes.Buffer
	gw := gzip.NewWriter(&buf)
	tw := tar.NewWriter(gw)
	skillMD := []byte("---\nname: demo-http-skill\ndescription: Imported over HTTP\n---\n# Demo\n")
	if err := tw.WriteHeader(&tar.Header{
		Name:     "demo-repo-HEAD/skills/demo-http-skill/SKILL.md",
		Mode:     0o644,
		Size:     int64(len(skillMD)),
		Typeflag: tar.TypeReg,
	}); err != nil {
		t.Fatal(err)
	}
	if _, err := tw.Write(skillMD); err != nil {
		t.Fatal(err)
	}
	if err := tw.Close(); err != nil {
		t.Fatal(err)
	}
	if err := gw.Close(); err != nil {
		t.Fatal(err)
	}

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/meow-club/demo-skills/tar.gz/HEAD" {
			http.NotFound(w, r)
			return
		}
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write(buf.Bytes())
	}))
	defer srv.Close()

	orig := skillGitHubCodeloadBase
	skillGitHubCodeloadBase = srv.URL
	t.Cleanup(func() { skillGitHubCodeloadBase = orig })

	mgr, _ := setupTestEnv(t)
	imported, cleanup, err := mgr.prepareSkillImport(context.Background(), "meow-club/demo-skills")
	if err != nil {
		t.Fatalf("prepareSkillImport without git failed: %v", err)
	}
	if cleanup != nil {
		defer cleanup()
	}
	if len(imported) != 1 || imported[0].Name != "demo-http-skill" {
		t.Fatalf("unexpected imported skills: %+v", imported)
	}
}
