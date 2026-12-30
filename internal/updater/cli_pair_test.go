package updater

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"crypto/sha256"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestCLIDesktopPreflight(t *testing.T) {
	t.Setenv(MacCodesignIdentityEnv, "-")
	const tag = "v2.2.0"
	cli, desk := ReleaseAssetName(tag, "linux", "amd64"), DesktopAssetName(tag, "linux", "amd64")
	bundle := func(files ...string) []byte {
		var buf bytes.Buffer
		gz := gzip.NewWriter(&buf)
		tw := tar.NewWriter(gz)
		for _, file := range files {
			if err := tw.WriteHeader(&tar.Header{Name: file, Mode: 0o755, Size: 3}); err != nil {
				t.Fatal(err)
			}
			if _, err := tw.Write([]byte("new")); err != nil {
				t.Fatal(err)
			}
		}
		if err := tw.Close(); err != nil {
			t.Fatal(err)
		}
		if err := gz.Close(); err != nil {
			t.Fatal(err)
		}
		return buf.Bytes()
	}
	pkg := map[string][]byte{cli: bundle("clowder"), desk: bundle("clowder-desktop", "clowder")}
	for _, tc := range []struct {
		name, fail        string
		wantCLI, wantDesk string
	}{
		{"checksumEOF", desk + ".sha256", "old", "old"},
		{"packageUnavailable", desk, "old", "old"},
		{"missingSidecar", "noSum", "old", "old"},
		{"checksumMismatch", "mismatch", "old", "old"},
		{"pluginChecksumEOF", "plugin", "old", "old"},
		{"cliOnly", "skip", "new", "old"},
		{"jointSuccess", "", "new", "new"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			dir := t.TempDir()
			bin, app := filepath.Join(dir, "clowder"), filepath.Join(dir, "clowder-desktop")
			for _, p := range []string{bin, app} {
				if err := os.WriteFile(p, []byte("old"), 0o755); err != nil {
					t.Fatal(err)
				}
			}
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				name := strings.TrimPrefix(r.URL.Path, "/")
				switch {
				case tc.fail == name && strings.HasSuffix(name, ".sha256"):
					panic(http.ErrAbortHandler)
				case tc.fail == name:
					http.Error(w, "unavailable", 503)
				case strings.HasSuffix(name, ".sha256"):
					target := strings.TrimSuffix(name, ".sha256")
					fmt.Fprintf(w, "%x  %s\n", sha256.Sum256(pkg[target]), target)
				case tc.fail == "mismatch" && name == desk:
					w.Write([]byte("damaged"))
				default:
					w.Write(pkg[name])
				}
			}))
			defer srv.Close()
			rel := &Release{TagName: tag}
			for _, n := range []string{cli, cli + ".sha256", desk, desk + ".sha256"} {
				if (tc.fail == "skip" && strings.HasPrefix(n, desk)) || (tc.fail == "noSum" && n == desk+".sha256") {
					continue
				}
				rel.Assets = append(rel.Assets, Asset{Name: n, BrowserDownloadURL: srv.URL + "/" + n})
			}
			var installs []string
			opts := CLIReleaseOptions{
				OnProgress: func(progress UpdateProgress) {
					if progress.Phase == UpdatePhaseInstalling {
						installs = append(installs, string(progress.Target))
					}
				},
				TargetBin: bin, CurrentVersion: "v2.1.0", Release: rel, GOOS: "linux", GOARCH: "amd64",
				DesktopInstall: &DesktopInstall{Kind: DesktopKindLinuxBin, Path: app, CLIBinPath: filepath.Join(dir, "bundled-cli")},
				SmokeTest: func(p string) error {
					b, err := os.ReadFile(p)
					if err != nil || string(b) != "new" {
						t.Fatal("unexpected CLI package")
					}
					return nil
				},
			}
			if tc.fail == "plugin" {
				opts.DownloadAsset = func(_ *Release, a *Asset, dest string) (string, error) {
					if a.Name == desk+".sha256" {
						return "", io.EOF
					}
					data := pkg[a.Name]
					sum := ""
					if a.Name == cli {
						sum = fmt.Sprintf("%x", sha256.Sum256(data))
					}
					return sum, os.WriteFile(dest, data, 0o600)
				}
			}
			_, updated, err := UpdateCLIFromGitHubRelease(opts)
			if tc.wantCLI == "old" {
				if len(installs) != 0 {
					t.Errorf("unexpected installation progress: %v", installs)
				}
				if err == nil || !strings.Contains(err.Error(), "update desktop alongside cli") {
					t.Fatalf("expected desktop update failure, got %v", err)
				}
				if tc.fail == "plugin" && !errors.Is(err, io.EOF) {
					t.Errorf("lost plugin failure: %v", err)
				}
			} else if err != nil {
				t.Fatal(err)
			}
			if updated != (tc.wantDesk == "new") {
				t.Fatalf("desktopUpdated=%v", updated)
			}
			for p, want := range map[string]string{bin: tc.wantCLI, app: tc.wantDesk} {
				b, readErr := os.ReadFile(p)
				if readErr != nil || string(b) != want {
					t.Errorf("%s got %q, want %q (%v)", filepath.Base(p), b, want, readErr)
				}
			}
		})
	}
}
