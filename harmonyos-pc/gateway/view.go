// SPDX-License-Identifier: MIT
package main

import (
	"bufio"
	"context"
	"encoding/json/v2"
	"errors"
	"io"
	"slices"
	"strings"
)

const maxView = 64 << 10

var errView = errors.New("invalid view")

// A missing or null string must not be silently converted into a valid empty one.
type message struct {
	Role string  `json:"role"`
	Text *string `json:"text"`
}

type view struct {
	Version  int       `json:"v"`
	Project  *string   `json:"project"`
	Topic    *string   `json:"topic"`
	Phase    string    `json:"phase"`
	Messages []message `json:"messages"`
	Source   *string   `json:"source"`
	Proof    *string   `json:"proof"`
}

func fits(s *string, max int) bool { return s != nil && len(*s) <= max }

// The original two-action workflow retains its v1 message rules. Only the
// opt-in branch requires exactly two completed turns and a checked report.
func (v view) validContent() bool {
	var roles []string
	switch v.Phase {
	case "reviewable", "reviewFailed":
		roles = []string{"user", "agent", "user", "agent"}
	case "reviewed":
		roles = []string{"user", "agent", "user", "agent", "user", "reviewer"}
	}
	if roles != nil && (len(v.Messages) != len(roles) ||
		strings.TrimSpace(*v.Source) == "" || strings.TrimSpace(*v.Proof) == "") {
		return false
	}
	for i, m := range v.Messages {
		if !fits(m.Text, 4096) {
			return false
		}
		if roles != nil {
			if m.Role != roles[i] || strings.TrimSpace(*m.Text) == "" {
				return false
			}
		} else if m.Role != "user" && m.Role != "agent" {
			return false
		}
	}
	return v.Phase != "reviewed" || strings.Contains(*v.Messages[5].Text, *v.Proof)
}

// Compare decoded values, independent of JSON escaping or member order.
func (v view) preserves(previous view, count int) bool {
	return *v.Source == *previous.Source && len(previous.Messages) == count && len(v.Messages) >= count &&
		slices.EqualFunc(previous.Messages, v.Messages[:count], func(a, b message) bool {
			return a.Role == b.Role && *a.Text == *b.Text
		})
}

// Pre-encode both snapshots before accepting a frame. The phase change can
// increase the response size even if the input was just under the limit.
type snapshot struct {
	data       view
	fleet      *fleetView
	body, busy []byte
}

func (s snapshot) initial() bool {
	if s.fleet != nil {
		return s.fleet.Phase == "idle" && *s.fleet.Seq == max(0, s.fleet.Restored.value)
	}
	return s.data.Phase == "ready"
}

func decodeView(line []byte) (snapshot, error) {
	var header struct {
		Version int `json:"v"`
	}
	if len(line) > maxView || json.Unmarshal(line, &header) != nil {
		return snapshot{}, errView
	}
	if header.Version == 2 || header.Version == 3 {
		return decodeFleet(line)
	}
	var v view
	if json.Unmarshal(line, &v, json.RejectUnknownMembers(true)) != nil ||
		v.Version != 1 || !fits(v.Project, 256) || !fits(v.Topic, 256) ||
		!fits(v.Source, 16384) || !fits(v.Proof, 256) || v.Messages == nil || len(v.Messages) > 8 ||
		!v.validContent() {
		return snapshot{}, errView
	}
	body, err := json.Marshal(v)
	if err != nil || len(body) > maxView {
		return snapshot{}, errView
	}
	s := snapshot{data: v, body: body}
	switch v.Phase {
	case "ready":
		v.Phase = "writing"
	case "written":
		v.Phase = "reading"
	case "reviewable":
		v.Phase = "reviewing"
	case "done", "error", "reviewed", "reviewFailed":
		return s, nil
	default:
		return snapshot{}, errView
	}
	s.busy, err = json.Marshal(v)
	if err != nil || len(s.busy) > maxView {
		return snapshot{}, errView
	}
	return s, nil
}

type frame struct {
	snapshot
	err error
}

// Keep signal handling independent of a parent blocked midway through a line.
func readFrames(ctx context.Context, in io.Reader, frames chan<- frame) {
	r := bufio.NewReaderSize(in, maxView+1)
	for {
		line, err := r.ReadSlice('\n')
		var s snapshot
		if err == nil {
			s, err = decodeView(line[:len(line)-1])
		} else if len(line) > 0 || err != io.EOF {
			err = errView
		}
		select {
		case frames <- frame{s, err}:
		case <-ctx.Done():
			return
		}
		if err != nil {
			return
		}
	}
}
