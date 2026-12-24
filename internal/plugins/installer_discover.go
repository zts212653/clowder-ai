package plugins

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"

	"github.com/meow-club/clowder-ai-air/internal/procutil"
)

func discoverPluginsInDir(rootDir, subpath string) ([]discoveredPlugin, error) {
	absRoot, err := filepath.Abs(rootDir)
	if err != nil {
		return nil, err
	}
	if subpath != "" {
		cleanSub := filepath.Clean(filepath.FromSlash(subpath))
		target, rErr := procutil.ResolveWithinRoot(absRoot, cleanSub, procutil.ResolveRootOptions{
			AllowRoot:       true,
			RequireExisting: true,
		})
		if rErr != nil {
			if errors.Is(rErr, procutil.ErrPathOutsideRoot) || errors.Is(rErr, procutil.ErrInvalidSegment) || errors.Is(rErr, procutil.ErrPathUNCOrDevice) {
				return nil, fmt.Errorf("subpath %q 越界", subpath)
			}
			return nil, rErr
		}
		mf, err := ParseManifest(target)
		if err != nil {
			return nil, err
		}
		return []discoveredPlugin{{Manifest: mf, Dir: target, Subpath: filepath.ToSlash(cleanSub)}}, nil
	}

	// 1. Single-plugin repository (clowder-plugin.json at root).
	if manifestPath, rErr := procutil.ResolveWithinRoot(absRoot, ManifestFileName, procutil.ResolveRootOptions{RequireExisting: true}); rErr == nil {
		if fi, sErr := os.Stat(manifestPath); sErr == nil && !fi.IsDir() {
			mf, err := ParseManifest(absRoot)
			if err != nil {
				return nil, err
			}
			return []discoveredPlugin{{Manifest: mf, Dir: absRoot, Subpath: ""}}, nil
		}
	}

	// 2. Collection index (`clowder-plugins.json`).
	if out, ok, err := discoverPluginsFromCollection(absRoot); err != nil || ok {
		return out, err
	}

	// 3. Convention scan: `plugins/*/clowder-plugin.json` or direct child `*/clowder-plugin.json`.
	return discoverPluginsByConvention(absRoot)
}

func discoverPluginsFromCollection(absRoot string) ([]discoveredPlugin, bool, error) {
	colPath, rErr := procutil.ResolveWithinRoot(absRoot, CollectionFileName, procutil.ResolveRootOptions{RequireExisting: true})
	if rErr != nil {
		return nil, false, nil
	}
	raw, err := os.ReadFile(colPath)
	if err != nil {
		return nil, false, nil
	}
	var col CollectionManifest
	if err := json.Unmarshal(raw, &col); err != nil {
		return nil, false, fmt.Errorf("解析 %s 失败: %w", CollectionFileName, err)
	}
	var out []discoveredPlugin
	for _, item := range col.Plugins {
		rel := filepath.Clean(filepath.FromSlash(strings.TrimSpace(item.Path)))
		if rel == "" || rel == "." {
			continue
		}
		target, rErr := procutil.ResolveWithinRoot(absRoot, rel, procutil.ResolveRootOptions{
			RequireExisting: true,
		})
		if rErr != nil {
			if errors.Is(rErr, procutil.ErrPathOutsideRoot) || errors.Is(rErr, procutil.ErrInvalidSegment) || errors.Is(rErr, procutil.ErrPathUNCOrDevice) {
				return nil, false, fmt.Errorf("合集路径 %q 越界", item.Path)
			}
			return nil, false, fmt.Errorf("合集插件 %q 无效: %w", item.Path, rErr)
		}
		mf, err := ParseManifest(target)
		if err != nil {
			return nil, false, fmt.Errorf("合集插件 %q 无效: %w", item.Path, err)
		}
		out = append(out, discoveredPlugin{Manifest: mf, Dir: target, Subpath: filepath.ToSlash(rel)})
	}
	return out, len(out) > 0, nil
}

func discoverPluginsByConvention(absRoot string) ([]discoveredPlugin, error) {
	scanPrefixes := []string{"plugins", ""}
	seen := map[string]bool{}
	var out []discoveredPlugin
	for _, prefix := range scanPrefixes {
		var base string
		if prefix == "" {
			var err error
			base, err = procutil.ResolveWithinRoot(absRoot, ".", procutil.ResolveRootOptions{AllowRoot: true, RequireExisting: true})
			if err != nil {
				continue
			}
		} else {
			var err error
			base, err = procutil.ResolveWithinRoot(absRoot, prefix, procutil.ResolveRootOptions{RequireExisting: true})
			if err != nil {
				continue
			}
		}
		entries, err := os.ReadDir(base)
		if err != nil {
			continue
		}
		for _, e := range entries {
			if strings.HasPrefix(e.Name(), ".") {
				continue
			}
			relCand := e.Name()
			if prefix != "" {
				relCand = prefix + "/" + e.Name()
			}
			cand, rErr := procutil.ResolveWithinRoot(absRoot, relCand, procutil.ResolveRootOptions{RequireExisting: true})
			if rErr != nil {
				continue
			}
			if fi, sErr := os.Stat(cand); sErr != nil || !fi.IsDir() {
				continue
			}
			manifestRel := relCand + "/" + ManifestFileName
			manifestPath, mErr := procutil.ResolveWithinRoot(absRoot, manifestRel, procutil.ResolveRootOptions{RequireExisting: true})
			if mErr != nil {
				continue
			}
			if fi, sErr := os.Stat(manifestPath); sErr != nil || fi.IsDir() {
				continue
			}
			mf, err := ParseManifest(cand)
			if err != nil {
				return nil, fmt.Errorf("插件目录 %s 无效: %w", e.Name(), err)
			}
			if seen[mf.ID] {
				continue
			}
			seen[mf.ID] = true
			out = append(out, discoveredPlugin{Manifest: mf, Dir: cand, Subpath: relCand})
		}
		if len(out) > 0 {
			break
		}
	}
	return out, nil
}
