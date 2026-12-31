// SPDX-License-Identifier: MIT
package main

import (
	"context"
	"encoding/json/v2"
	"io"
	"net"
	"os"
	"strings"
	"testing"
)

func TestStrictView(t *testing.T) {
	replace := func(old, next string) string { return strings.Replace(initial, old, next, 1) }
	valid := `{"role":"agent","text":"ok"}`
	messages := func(m string) string { return replace("[]", "["+m+"]") }
	for name, line := range map[string]string{
		"version":             replace(`"v":1`, `"v":2`),
		"missing":             replace(`,"source":""`, ""),
		"null string":         replace(`"proof":""`, `"proof":null`),
		"unknown":             replace(`"v":1`, `"v":1,"extra":true`),
		"case":                replace(`"topic"`, `"Topic"`),
		"duplicate":           replace(`"v":1`, `"v":1,"v":1`),
		"escaped duplicate":   replace(`"v":1`, `"v":1,"\u0076":1`),
		"trailing value":      initial + initial,
		"invalid UTF8":        replace("访客簿", "\xff"),
		"unpaired surrogate":  replace("访客簿", `\ud800`),
		"working":             replace("ready", "writing"),
		"other action":        replace("ready", "exec"),
		"wrong messages type": replace("[]", "{}"),
		"null messages":       replace("[]", "null"),
		"null item":           messages("null"),
		"invalid role":        messages(`{"role":"system","text":""}`),
		"missing text":        messages(`{"role":"agent"}`),
		"null text":           messages(`{"role":"agent","text":null}`),
		"nested duplicate":    messages(`{"role":"agent","text":"a","text":"b"}`),
		"nested unknown":      messages(`{"role":"agent","text":"a","x":1}`),
		"too many":            messages(strings.Repeat(valid+",", 8) + valid),
		"text bytes":          messages(strings.Replace(valid, "ok", strings.Repeat("周", 1366), 1)),
		"project bytes":       replace("访客簿", strings.Repeat("名", 86)),
		"topic bytes":         replace("离线", strings.Repeat("t", 257)),
		"source bytes":        replace(`"source":""`, `"source":"`+strings.Repeat("s", 16385)+`"`),
		"proof bytes":         replace(`"proof":""`, `"proof":"`+strings.Repeat("p", 257)+`"`),
		"oversize":            initial + strings.Repeat(" ", maxView),
	} {
		t.Run(name, func(t *testing.T) {
			if _, err := decodeView([]byte(line)); err == nil {
				t.Fatal("accepted invalid input")
			}
		})
	}
}

func TestViewLimitsInclusive(t *testing.T) {
	v := snap(t, initial).data
	*v.Project = strings.Repeat("p", 256)
	*v.Topic = strings.Repeat("t", 256)
	*v.Source = strings.Repeat("s", 16384)
	*v.Proof = strings.Repeat("k", 256)
	text := strings.Repeat("a", 4096)
	for range 8 {
		v.Messages = append(v.Messages, message{"user", &text})
	}
	b, err := json.Marshal(v)
	if err != nil {
		t.Fatal("encode")
	}
	if _, err = decodeView(b); err != nil {
		t.Fatal("valid boundary rejected")
	}
	v.Messages = []message{}
	*v.Source = strings.Repeat("\x01", 10000)
	b, err = json.Marshal(v)
	if err != nil {
		t.Fatal("encode")
	}
	*v.Source += strings.Repeat("x", maxView-len(b)-2)
	b, err = json.Marshal(v)
	s, err := decodeView(b)
	if err != nil || len(s.busy) != maxView {
		t.Fatal("working view on boundary")
	}
	*v.Source += "x"
	b, err = json.Marshal(v)
	if err != nil || len(b) != maxView-1 {
		t.Fatal("invalid boundary fixture")
	}
	if _, err = decodeView(b); err == nil {
		t.Fatal("oversized working view accepted")
	}
}

func TestStrictReviewView(t *testing.T) {
	for name, line := range map[string]string{
		"parent busy":           reviewPhase("reviewing"),
		"wrong case":            reviewPhase("reviewfailed"),
		"missing prior turns":   strings.Replace(done, "done", "reviewable", 1),
		"wrong first role":      strings.Replace(reviewable, "user", "agent", 1),
		"empty prior text":      strings.Replace(reviewable, "已写", " ", 1),
		"empty report":          strings.Replace(reviewable, `"proof":"sample-17"`, `"proof":""`, 1),
		"empty source":          strings.Replace(reviewable, `"source":"sample"`, `"source":" "`, 1),
		"early reviewer":        strings.Replace(reviewable, "agent", "reviewer", 1),
		"reviewer on done":      strings.Replace(reviewed, "reviewed", "done", 1),
		"reviewer on error":     strings.Replace(reviewed, "reviewed", "error", 1),
		"failed extra turn":     strings.Replace(reviewed, "reviewed", "reviewFailed", 1),
		"failed missing turn":   strings.Replace(written, "written", "reviewFailed", 1),
		"success missing turn":  reviewPhase("reviewed"),
		"success wrong request": strings.Replace(reviewed, reviewTurn, strings.Replace(reviewTurn, "user", "agent", 1), 1),
		"empty request":         strings.Replace(reviewed, `"text":"复核"`, `"text":""`, 1),
		"agent instead":         strings.Replace(reviewed, "reviewer", "agent", 1),
		"wrong proof in reply":  strings.Replace(reviewed, "复核 sample-17", "复核 sample-26", 1),
		"oversize reviewer":     strings.Replace(reviewed, "复核 sample-17", strings.Repeat("a", 4096)+"sample-17", 1),
		"extra message":         strings.Replace(reviewed, reviewTurn, reviewTurn+`,{"role":"user","text":"extra"}`, 1),
	} {
		t.Run(name, func(t *testing.T) {
			if _, err := decodeView([]byte(line)); err != errView {
				t.Fatal("invalid review frame accepted")
			}
		})
	}
}

func TestNoPublicationBeforeReady(t *testing.T) {
	for name, input := range map[string]string{
		"no initial view":      "",
		"partial":              initial,
		"bad JSON":             "{\n",
		"blank":                "\n",
		"too long":             initial + strings.Repeat(" ", maxView) + "\n",
		"premature written":    written + "\n",
		"premature done":       done + "\n",
		"premature reviewable": reviewable + "\n",
		"premature reviewed":   reviewed + "\n",
		"premature failure":    reviewPhase("reviewFailed") + "\n",
		"premature error":      strings.Replace(initial, "ready", "error", 1) + "\n",
	} {
		t.Run(name, func(t *testing.T) {
			failListen := func() (net.Listener, error) { t.Fatal("bound before ready"); return nil, errService }
			dir := testDir(t)
			err := run(t.Context(), dir, strings.NewReader(input), io.Discard, failListen)
			if err != errView {
				t.Fatalf("wrong result %v", err)
			}
			if entries, err := os.ReadDir(dir); err != nil || len(entries) != 0 {
				t.Fatal("premature publication")
			}
		})
	}
}

func TestCancelBeforeReady(t *testing.T) {
	ctx, cancel := context.WithCancel(t.Context())
	reader, writer := io.Pipe()
	defer reader.Close()
	defer writer.Close()
	cancel()
	dir := testDir(t)
	if run(ctx, dir, reader, io.Discard, func() (net.Listener, error) { t.Fatal("unexpected bind"); return nil, errService }) != nil {
		t.Fatal("cancel before ready")
	}
}
