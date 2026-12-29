package main

import (
	"bytes"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestSocialScoutFlags(t *testing.T) {
	t.Parallel()
	for _, list := range []string{"feed", "members"} {
		t.Run(list, func(t *testing.T) {
			t.Parallel()
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				q := r.URL.Query()
				if r.URL.Path != "/api/v1/social/"+list || q.Get("excludeSelf") != "true" || q.Get("circle") != "rsi" {
					t.Errorf("unexpected scout request %s", r.URL)
				}
				io.WriteString(w, "{}")
			}))
			defer srv.Close()
			args := []string{list, "--exclude-self", "--circle", "rsi", "--api", srv.URL}
			if err := runSocialCLI(args, "", io.Discard); err != nil {
				t.Fatal(err)
			}
		})
	}
}

func TestSocialPositionalFlags(t *testing.T) {
	t.Parallel()
	cases := []struct {
		name      string
		args      []string
		wantPath  string
		wantBody  map[string]string
		wantJSON  bool
		wantError string
	}{
		{"knock trailing flags", []string{"knock", "0000000000000000", "--name", "同好", "--sign-pub", "PUBKEY", "--intro", "想交流 CLI", "--json"}, "/api/v1/social/knock", map[string]string{"deviceId": "0000000000000000", "displayName": "同好", "signPub": "PUBKEY", "intro": "想交流 CLI"}, true, ""},
		{"knock mixed equals flags", []string{"knock", "0000000000000000", "--intro=简短来意", "--sign-pub=PUB2"}, "/api/v1/social/knock", map[string]string{"deviceId": "0000000000000000", "signPub": "PUB2", "intro": "简短来意"}, false, ""},
		{"like trailing json", []string{"like", "post-1", "--json"}, "/api/v1/social/posts/post-1/like", nil, true, ""},
		{"comment trailing json", []string{"comment", "post-1", "hello", "world", "--json"}, "/api/v1/social/posts/post-1/comments", map[string]string{"body": "hello world"}, true, ""},
		{"comment double dash literal", []string{"comment", "post-1", "--", "--json"}, "/api/v1/social/posts/post-1/comments", map[string]string{"body": "--json"}, false, ""},
		{"knock rejects unknown flag", []string{"knock", "0000000000000000", "--signPub", "PUB", "--intro", "hi"}, "", nil, false, "unexpected argument"},
		{"like rejects extra arg", []string{"like", "post-1", "--typo"}, "", nil, false, "unexpected argument"},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			var gotPath string
			var gotBody map[string]any
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				gotPath = r.URL.Path
				_ = json.NewDecoder(r.Body).Decode(&gotBody)
				io.WriteString(w, `{"ok":true}`)
			}))
			defer srv.Close()

			args := append([]string{tc.args[0], "-api", srv.URL}, tc.args[1:]...)
			var out bytes.Buffer
			err := runSocialCLI(args, "", &out)
			if tc.wantError != "" {
				if err == nil || !strings.Contains(err.Error(), tc.wantError) || gotPath != "" {
					t.Fatalf("err=%v path=%q, want error containing %q and no request", err, gotPath, tc.wantError)
				}
				return
			}
			if err != nil || gotPath != tc.wantPath {
				t.Fatalf("err=%v path=%q wantPath=%q", err, gotPath, tc.wantPath)
			}
			for k, want := range tc.wantBody {
				if got, _ := gotBody[k].(string); got != want {
					t.Fatalf("body[%q]=%q, want %q (body=%v)", k, got, want, gotBody)
				}
			}
			if isJSONOut := strings.TrimSpace(out.String()) == `{"ok":true}`; isJSONOut != tc.wantJSON {
				t.Fatalf("json output=%v (out=%q), want %v", isJSONOut, out.String(), tc.wantJSON)
			}
		})
	}
}

func TestParseFlagsTrailingDevice(t *testing.T) {
	t.Parallel()
	apiURL, asJSON, pos, err := parseDeviceSubFlags("device probe", []string{"ggb", "--json", "--api", "http://127.0.0.1:9"}, "")
	if err != nil || apiURL != "http://127.0.0.1:9" || !asJSON || len(pos) != 1 || pos[0] != "ggb" {
		t.Fatalf("parseDeviceSubFlags trailing flags = (%q, %v, %v, %v)", apiURL, asJSON, pos, err)
	}
}
