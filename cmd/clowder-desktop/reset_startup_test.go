package main

import (
	"encoding/json"
	"net/http/httptest"
	"testing"
)

func TestFreshResetConsumedOnce(t *testing.T) {
	t.Parallel()
	b := &desktopBridge{token: "local-test"}
	b.freshReset.Store(true)
	for _, tc := range []struct {
		token  string
		status int
		fresh  bool
	}{{"", 401, false}, {"local-test", 200, true}, {"local-test", 200, false}} {
		r := httptest.NewRequest("POST", "/system/fresh-reset", nil)
		r.Header.Set(desktopBridgeTokenHdr, tc.token)
		w := httptest.NewRecorder()
		b.handleFreshReset(w, r)
		if w.Code != tc.status {
			t.Fatalf("status %d", w.Code)
		}
		if w.Code == 200 {
			var body desktopBridgeBootstrap
			if err := json.Unmarshal(w.Body.Bytes(), &body); err != nil || body.FreshReset != tc.fresh {
				t.Fatalf("response %s", w.Body.String())
			}
		}
	}
}
