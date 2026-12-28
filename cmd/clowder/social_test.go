package main

import (
	"io"
	"net/http"
	"net/http/httptest"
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
