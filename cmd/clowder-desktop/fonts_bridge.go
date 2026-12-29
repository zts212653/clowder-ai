package main

import (
	"net/http"
	"sort"
	"strings"
)

type desktopFontFamily struct {
	Family      string `json:"family"`
	DisplayName string `json:"displayName,omitempty"`
	Monospace   bool   `json:"monospace,omitempty"`
}

type desktopFontsResponse struct {
	Supported bool                `json:"supported"`
	Fonts     []desktopFontFamily `json:"fonts"`
}

func (b *desktopBridge) registerFontsRoutes(mux *http.ServeMux) {
	mux.HandleFunc("/fonts", b.handleSystemFonts)
}

func (b *desktopBridge) loadSystemFonts(refresh bool) (desktopFontsResponse, error) {
	b.fontsMu.Lock()
	if b.fontsLoaded && !refresh {
		cached := b.fontsCache
		b.fontsMu.Unlock()
		return cached, nil
	}
	fn := b.fontsFn
	b.fontsMu.Unlock()

	if fn == nil {
		fn = enumerateSystemFontsNative
	}
	raw, supported, err := fn()
	if err != nil {
		return desktopFontsResponse{Supported: supported, Fonts: []desktopFontFamily{}}, err
	}
	res := desktopFontsResponse{
		Supported: supported,
		Fonts:     normalizeDesktopFonts(raw),
	}

	b.fontsMu.Lock()
	b.fontsCache = res
	b.fontsLoaded = true
	b.fontsMu.Unlock()
	return res, nil
}

func (b *desktopBridge) handleSystemFonts(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	if !b.authorized(r, false) {
		http.Error(w, "unauthorized", http.StatusUnauthorized)
		return
	}
	refresh := r.URL.Query().Get("refresh") == "1"
	res, err := b.loadSystemFonts(refresh)
	if err != nil {
		writeBridgeJSON(w, http.StatusInternalServerError, map[string]any{
			"supported": res.Supported,
			"fonts":     []desktopFontFamily{},
			"error":     err.Error(),
		})
		return
	}
	writeBridgeJSON(w, http.StatusOK, res)
}

func hasControlRune(s string) bool {
	for _, r := range s {
		if r < 0x20 || r == 0x7f {
			return true
		}
	}
	return false
}

func isHiddenSystemFontName(name string) bool {
	return name == "" || strings.HasPrefix(name, ".") || strings.HasPrefix(name, "@") || hasControlRune(name)
}

func normalizeDesktopFonts(raw []desktopFontFamily) []desktopFontFamily {
	if len(raw) == 0 {
		return []desktopFontFamily{}
	}
	byKey := make(map[string]int, len(raw))
	out := make([]desktopFontFamily, 0, len(raw))
	for _, item := range raw {
		family := strings.TrimSpace(item.Family)
		if isHiddenSystemFontName(family) {
			continue
		}
		display := strings.TrimSpace(item.DisplayName)
		if isHiddenSystemFontName(display) || strings.EqualFold(display, family) {
			display = ""
		}
		key := strings.ToLower(family)
		if idx, exists := byKey[key]; exists {
			if item.Monospace {
				out[idx].Monospace = true
			}
			if out[idx].DisplayName == "" && display != "" {
				out[idx].DisplayName = display
			}
			continue
		}
		byKey[key] = len(out)
		out = append(out, desktopFontFamily{
			Family:      family,
			DisplayName: display,
			Monospace:   item.Monospace,
		})
	}
	sort.Slice(out, func(i, j int) bool {
		li, lj := strings.ToLower(out[i].Family), strings.ToLower(out[j].Family)
		if li != lj {
			return li < lj
		}
		return out[i].Family < out[j].Family
	})
	return out
}
