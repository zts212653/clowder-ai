package cdpengine

import (
	"context"
	"encoding/json"
	"fmt"
	"strconv"
	"strings"
	"unicode/utf8"
)

type Transport interface {
	SendCDP(context.Context, string, any) (json.RawMessage, error)
}
type target struct {
	frame string
	id    int
}

type elementRef struct {
	target
	label string
}

// Engine belongs to one tab. Serialize commands on the host, events may arrive concurrently.
type Engine struct {
	Transport
	refs map[string]elementRef
	seq  int
	Events
}
type params = map[string]any

func (e *Engine) call(ctx context.Context, m string, p params, out any) error {
	raw, err := e.SendCDP(ctx, m, p)
	if err != nil {
		return fmt.Errorf("%s: %w", m, err)
	}
	if out != nil {
		return json.Unmarshal(raw, out)
	}
	return nil
}

type frameTree struct {
	Frame       struct{ ID, URL string }
	ChildFrames []frameTree
}
type field struct{ Value any }

func (f field) String() string {
	if f.Value == nil {
		return ""
	}
	return fmt.Sprint(f.Value)
}

type axNode struct {
	NodeID            string
	ChildIDs          []string
	BackendDOMNodeID  int
	Ignored           bool
	Role, Name, Value field
	Properties        []struct {
		Name  string
		Value field
	}
}

func clean(s string, n int) string {
	s = strings.Join(strings.Fields(s), " ")
	if utf8.RuneCountInString(s) > n {
		return string([]rune(s)[:n-1]) + "\u2026"
	}
	return s
}
func has(set, s string) bool { return s != "" && strings.Contains(" "+set+" ", " "+s+" ") }
func (n axNode) line(role, name, ref string) string {
	parts := []string{role}
	if name != "" {
		parts = append(parts, strconv.Quote(clean(name, 160)))
	}
	if ref != "" {
		parts = append(parts, "[ref="+ref+"]")
	}
	props := map[string]string{}
	for _, p := range n.Properties {
		props[p.Name] = p.Value.String()
	}
	if v := props["level"]; v != "" {
		parts = append(parts, "level="+v)
	}
	for _, k := range strings.Fields("checked selected expanded disabled focused required invalid") {
		v := props[k]
		switch {
		case v == "true" || k == "invalid" && v != "" && v != "false":
			parts = append(parts, "["+k+"]")
		case k == "expanded" && v == "false":
			parts = append(parts, "[collapsed]")
		case k == "checked" && v == "mixed":
			parts = append(parts, "[mixed]")
		}
	}
	if v := clean(n.Value.String(), 140); v != "" && v != name {
		parts = append(parts, "value="+strconv.Quote(clean(v, 120)))
	}
	if role == "link" && props["url"] != "" {
		parts = append(parts, "url="+clean(props["url"], 120))
	}
	return strings.Join(parts, " ")
}
func (e *Engine) Snapshot(ctx context.Context, interactive bool, root string, limit int) (string, error) {
	if limit == 0 {
		limit = 60000
	}
	limit = max(1000, min(limit, 200000))
	want, ok := e.refs[root]
	if root != "" && !ok {
		return "", fmt.Errorf("STALE_REF: %s", root)
	}
	var ft struct{ FrameTree frameTree }
	if err := e.call(ctx, "Page.getFrameTree", params{}, &ft); err != nil {
		return "", err
	}
	prev := map[target]string{}
	for ref, t := range e.refs {
		prev[t.target] = ref
	}
	next := map[string]elementRef{}
	var lines []string
	found := root == ""
	var render func(frameTree, int) error
	render = func(f frameTree, base int) error {
		if limit < 0 {
			return nil
		}
		if (root == "" || want.frame == f.Frame.ID) && (base == 0 || f.Frame.URL != "about:blank") {
			var tree struct{ Nodes []axNode }
			if err := e.call(ctx, "Accessibility.getFullAXTree", params{"frameId": f.Frame.ID}, &tree); err != nil {
				if base > 0 && root == "" && ctx.Err() == nil {
					return nil
				}
				return err
			}
			nodes := map[string]*axNode{}
			start := ""
			for i := range tree.Nodes {
				n := &tree.Nodes[i]
				nodes[n.NodeID] = n
				if root == "" && i == 0 || root != "" && n.BackendDOMNodeID == want.id {
					start = n.NodeID
					found = true
				}
			}
			const layers = "dialog alertdialog menu listbox"
			const notices = "alert status"
			var walk func(string, int)
			walk = func(id string, d int) {
				n := nodes[id]
				if n == nil || limit < 0 {
					return
				}
				delete(nodes, id)
				role, name := n.Role.String(), clean(n.Name.String(), 200)
				action := has("button link textbox searchbox combobox listbox option checkbox radio switch slider spinbutton tab menuitem menuitemcheckbox menuitemradio treeitem gridcell columnheader rowheader summary", role)
				line := ""
				leaf := false
				switch {
				case n.Ignored || has("none presentation InlineTextBox LineBreak generic LayoutTable LayoutTableRow LayoutTableCell", role):
				case role == "RootWebArea":
					if base > 0 && name != "" {
						line = "iframe " + strconv.Quote(name)
					}
				case interactive && !action && !has(layers+" "+notices+" heading", role):
				case role == "StaticText":
					if name != "" {
						line = "text " + strconv.Quote(name)
					}
					leaf = true
				case action || name != "" || has("heading main navigation menu dialog alertdialog alert status banner complementary contentinfo form region table list listitem img", role):
					ref := ""
					if n.BackendDOMNodeID > 0 && (action || has("dialog alertdialog img region", role)) {
						t := target{f.Frame.ID, n.BackendDOMNodeID}
						ref = prev[t]
						if ref == "" {
							e.seq++
							ref = fmt.Sprintf("e%d", e.seq)
						}
						next[ref] = elementRef{t, strings.TrimSpace(role + " " + clean(name, 48))}
					}
					line = n.line(role, name, ref)
					leaf = action && !interactive && !has("listbox combobox treeitem gridcell", role)
				}
				if line != "" {
					line = strings.Repeat("  ", min(d, 14)) + "- " + line
					limit -= utf8.RuneCountInString(line) + 1
					if limit < 0 {
						lines = append(lines, "... (truncated; pass maxChars or interactive: true to narrow)")
						return
					}
					lines = append(lines, line)
					d++
				}
				if !leaf {
					for _, child := range n.ChildIDs {
						walk(child, d)
					}
				}
			}
			if root == "" {
				for _, roles := range []string{layers, notices} {
					for i := range tree.Nodes {
						n := &tree.Nodes[i]
						if !n.Ignored && has(roles, n.Role.String()) {
							walk(n.NodeID, base)
						}
					}
				}
			}
			walk(start, base)
		}
		for _, child := range f.ChildFrames {
			if err := render(child, 1); err != nil {
				return err
			}
		}
		return nil
	}
	if err := render(ft.FrameTree, 0); err != nil {
		return "", err
	}
	if !found {
		return "", fmt.Errorf("STALE_REF: %s", root)
	}
	if root == "" {
		e.refs = next
	} else {
		for ref, t := range next {
			e.refs[ref] = t
		}
	}
	return strings.Join(lines, "\n"), nil
}

// ResetRefs invalidates all element handles after a document change.
func (e *Engine) ResetRefs()              { e.refs = nil }
func (e *Engine) Label(ref string) string { return e.refs[ref].label }
