package main

import (
	"encoding/json"
	"testing"
)

func TestBrowserStateZeroValueSerialization(t *testing.T) {
	raw, err := json.Marshal(browserState{Tabs: []browserState{}})
	if err != nil {
		t.Fatal(err)
	}
	var m map[string]json.RawMessage
	if err := json.Unmarshal(raw, &m); err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct {
		key, want string
	}{
		{"rev", "0"},
		{"managedCount", "0"},
		{"tabs", "[]"},
	} {
		if string(m[tc.key]) != tc.want {
			t.Fatalf("field %q = %s, want %s (full=%s)", tc.key, m[tc.key], tc.want, raw)
		}
	}
}

func TestBrowserOnlyHTTP(t *testing.T) {
	for _, u := range []string{"https://example.org/?a=1", "http://127.0.0.1:1234", "http://intranet/"} {
		if _, err := browserURL(u); err != nil {
			t.Fatal(err)
		}
	}
	for _, u := range []string{"mailto:test@example.org", "tel:123", "file:///tmp/a", "javascript:alert(1)", "https:///path"} {
		if _, err := browserURL(u); err == nil {
			t.Errorf("accepted %s", u)
		}
	}
}

func TestBrowserBounds(t *testing.T) {
	c := browserCommand{Width: 1000, Height: 640, Rect: [4]float64{204, 38, 980, 620}}
	for _, tc := range []struct {
		width, height int32
		want          [4]int32
	}{{1000, 640, [4]int32{204, 38, 980, 620}}, {1250, 800, [4]int32{255, 48, 1225, 775}}, {1500, 960, [4]int32{306, 57, 1470, 930}}} {
		if got, ok := c.bounds(tc.width, tc.height); !ok || got != tc.want {
			t.Errorf("got %v want %v", got, tc.want)
		}
	}
	for _, v := range [][2]float64{{0, 100}, {100, 0}} {
		c.Width, c.Height = v[0], v[1]
		if _, ok := c.bounds(800, 600); ok {
			t.Error("zero viewport")
		}
	}
}

func TestBrowserNavigation(t *testing.T) {
	s := browserState{NavigationID: 2, Loading: true}
	if s.complete(1, false, 0, 9) || !s.Loading || s.Error != "" {
		t.Fatal("late abort changed state")
	}
	for _, tc := range []struct {
		status, code int32
		failed       bool
	}{{404, 9, false}, {500, 0, false}, {0, 14, false}, {0, 9, true}, {0, 7, true}} {
		s.Loading = true
		s.complete(2, false, tc.status, tc.code)
		if s.Loading || (s.Error != "") != tc.failed {
			t.Fatalf("%+v: %+v", tc, s)
		}
	}
}
