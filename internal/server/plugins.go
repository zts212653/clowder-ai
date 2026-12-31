package server

import (
	"context"
	"encoding/json"
	"errors"
	"log"
	"net/http"
	"regexp"
	"strings"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/engine"
	"github.com/meow-club/clowder-ai-air/internal/library"
	"github.com/meow-club/clowder-ai-air/internal/plugins"
	"github.com/meow-club/clowder-ai-air/internal/relay"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

// SetPluginsManager attaches the external plugin manager and wires host registry sync,
// hot-reload cache invalidation, and SSE notifications.
func (s *Server) SetPluginsManager(pm *plugins.Manager) {
	s.plugins = pm
	if pm == nil {
		return
	}
	AttachPluginRegistries(pm)
	s.attachPluginLibrarySyncer()
	syncHostFeedbackPrompt(pm)
	s.syncHostRelayPolicy()
	pm.OnServiceStatusChange(func() {
		s.publishPluginsUpdated(pm)
	})
	pm.OnReload(func() {
		syncHostFeedbackPrompt(pm)
		s.resetDefaultRelayProbe()
		s.syncHostRelayPolicy()
		s.invalidateHarnessesCache()

		s.updateState.cliMu.Lock()
		cliMgr := s.updateState.cliMgr
		if cliMgr != nil {
			cliMgr.ReloadSpecs()
		}
		s.updateState.cliMu.Unlock()
		if cliMgr != nil {
			go func() {
				ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
				defer cancel()
				cliMgr.ScanLocalAll(ctx)
			}()
		}

		s.publishPluginsUpdated(pm)

		s.triggerAsyncHarnessRefresh(true, 12*time.Second)
	})
}

func (s *Server) publishPluginsUpdated(pm *plugins.Manager) {
	if s.engine == nil || pm == nil {
		return
	}
	loc := s.store.GetResolvedLocale(context.Background())
	list, rev := pm.ListSnapshot()
	s.engine.Broker().Publish(engine.GlobalTopicKey, engine.SSEEvent{
		Type: "plugins_updated",
		Data: map[string]any{
			"plugins":  list,
			"revision": rev,
			"presets":  store.AllCatCafePresetsForLocale(loc),
		},
	})
}

// StartPluginServices launches managed background services declared by enabled extension plugins.
func (s *Server) StartPluginServices() {
	if s.plugins == nil {
		return
	}
	dataPath := ""
	if s.store != nil {
		dataPath = s.store.Path()
	}
	s.plugins.StartServices(plugins.ServiceRuntimeEnv{
		APIURL:   s.browserState.url,
		DataPath: dataPath,
		CLIBin:   s.browserState.bin,
	})
}

// StopPluginServices gracefully stops all managed plugin background services.
func (s *Server) StopPluginServices() {
	if s.plugins == nil {
		return
	}
	s.plugins.StopServices()
}

// WarmPluginDiscovery preloads the plugin discovery cache on the server lifecycle
// background wait group so Close cancels the warm delay and reaps it before returning.
func (s *Server) WarmPluginDiscovery() {
	pm := s.plugins
	if pm == nil {
		return
	}
	s.lifecycle.mu.Lock()
	ctx := s.lifecycle.ctx
	if s.lifecycle.closed || ctx == nil || ctx.Err() != nil {
		s.lifecycle.mu.Unlock()
		return
	}
	s.lifecycle.bgWG.Add(1)
	s.lifecycle.mu.Unlock()
	go func() {
		defer s.lifecycle.bgWG.Done()
		pm.WarmDiscoverCache(ctx)
	}()
}

func (s *Server) attachPluginLibrarySyncer() {
	if s.plugins == nil || s.libraryState.mgr == nil {
		return
	}
	lib := s.libraryState.mgr
	s.plugins.SetLibrarySyncer(func(bundled plugins.BundledLibrary) {
		if _, err := lib.SyncPluginResources(MapBundledLibraryResources(bundled)); err != nil {
			log.Printf("warn: sync plugin bundled library resources failed: %v", err)
		}
	})
}

// MapBundledLibraryResources converts plugin bundled skills/MCP descriptors into library sync inputs.
func MapBundledLibraryResources(bundled plugins.BundledLibrary) library.PluginBundledResources {
	skills := make([]library.PluginBundledSkill, 0, len(bundled.Skills))
	for _, sk := range bundled.Skills {
		skills = append(skills, library.PluginBundledSkill{
			PluginID: sk.PluginID,
			Name:     sk.Name,
			Dir:      sk.Dir,
		})
	}
	mcps := make([]library.PluginBundledMCP, 0, len(bundled.MCPServers))
	for _, srv := range bundled.MCPServers {
		mcps = append(mcps, library.PluginBundledMCP{
			PluginID:       srv.PluginID,
			Name:           srv.Name,
			Transport:      srv.Transport,
			Command:        srv.Command,
			Args:           srv.Args,
			Env:            srv.Env,
			URL:            srv.URL,
			Headers:        srv.Headers,
			StartupTimeout: srv.StartupTimeout,
			CallTimeout:    srv.CallTimeout,
			RouteMode:      srv.RouteMode,
			Note:           srv.Note,
		})
	}
	return library.PluginBundledResources{
		Skills:     skills,
		MCPServers: mcps,
	}
}

func syncHostFeedbackPrompt(pm *plugins.Manager) {
	if pm == nil {
		engine.SetFeedbackTargetOverride(nil)
		return
	}
	prov, ok := pm.ActiveFeedbackProvider()
	if !ok {
		engine.SetFeedbackTargetOverride(nil)
		return
	}
	repoURL := strings.TrimSpace(prov.Spec.RepoURL)
	issuesURL := strings.TrimSpace(prov.Spec.IssuesURL)
	if issuesURL == "" && repoURL != "" {
		issuesURL = strings.TrimRight(repoURL, "/") + "/issues"
	}
	engine.SetFeedbackTargetOverride(&engine.FeedbackTarget{
		Provider:          prov.Spec.Provider,
		Repo:              prov.Spec.Repo,
		RepoURL:           repoURL,
		IssuesURL:         issuesURL,
		PromptCommandHint: prov.Spec.PromptCommandHint,
	})
}

func (s *Server) requirePlugins(w http.ResponseWriter) *plugins.Manager {
	if s.plugins == nil {
		writeErr(w, http.StatusServiceUnavailable, errors.New("插件管理器未初始化"))
		return nil
	}
	return s.plugins
}

func (s *Server) handleListPlugins(w http.ResponseWriter, _ *http.Request) {
	pm := s.requirePlugins(w)
	if pm == nil {
		return
	}
	list, rev := pm.ListSnapshot()
	writeJSON(w, http.StatusOK, map[string]any{
		"plugins":  list,
		"revision": rev,
		"dir":      pm.Dir(),
	})
}

func (s *Server) handleDiscoverPlugins(w http.ResponseWriter, r *http.Request) {
	pm := s.requirePlugins(w)
	if pm == nil {
		return
	}
	q := r.URL.Query()
	refresh := q.Get("refresh") == "1" || strings.EqualFold(q.Get("refresh"), "true")
	direct := q.Get("direct") == "1" || strings.EqualFold(q.Get("direct"), "true")
	resp := pm.Discover(r.Context(), plugins.DiscoverOptions{
		Refresh: refresh,
		Direct:  direct,
	})
	writeJSON(w, http.StatusOK, resp)
}

func writePluginActionError(w http.ResponseWriter, err error) {
	var authErr *plugins.ErrPluginSourceAuthRequired
	if errors.As(err, &authErr) {
		writeJSON(w, http.StatusUnauthorized, map[string]any{
			"error":          authErr.Error(),
			"authRequired":   true,
			"pluginId":       authErr.PluginID,
			"sourceId":       authErr.SourceID,
			"sourceName":     authErr.SourceName,
			"authLabel":      authErr.AuthLabel,
			"canBrowserAuth": authErr.CanBrowserAuth,
		})
		return
	}
	writeErr(w, http.StatusBadRequest, err)
}

func (s *Server) handleInstallPlugin(w http.ResponseWriter, r *http.Request) {
	pm := s.requirePlugins(w)
	if pm == nil {
		return
	}
	var req plugins.InstallRequest
	if err := decodeJSON(r, &req); err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	res, err := pm.Install(r.Context(), req)
	if err != nil {
		writePluginActionError(w, err)
		return
	}
	list, rev := pm.ListSnapshot()
	writeJSON(w, http.StatusOK, map[string]any{
		"installed": res.Installed,
		"skipped":   res.Skipped,
		"plugins":   list,
		"revision":  rev,
	})
}

func (s *Server) handleCheckPluginUpdates(w http.ResponseWriter, r *http.Request) {
	pm := s.requirePlugins(w)
	if pm == nil {
		return
	}
	var body struct {
		ID string `json:"id"`
	}
	if err := decodeOptionalJSON(r, &body); err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	items := pm.CheckUpdates(r.Context(), strings.TrimSpace(body.ID))
	writeJSON(w, http.StatusOK, map[string]any{
		"updates": items,
	})
}

func (s *Server) handleUpdatePlugin(w http.ResponseWriter, r *http.Request) {
	pm := s.requirePlugins(w)
	if pm == nil {
		return
	}
	id := strings.TrimSpace(r.PathValue("id"))
	info, result, err := pm.Update(r.Context(), id)
	if err != nil {
		writePluginActionError(w, err)
		return
	}
	list, rev := pm.ListSnapshot()
	writeJSON(w, http.StatusOK, map[string]any{
		"result":   result,
		"plugin":   info,
		"plugins":  list,
		"revision": rev,
	})
}

func (s *Server) handleUpdateAllPlugins(w http.ResponseWriter, r *http.Request) {
	pm := s.requirePlugins(w)
	if pm == nil {
		return
	}
	var body struct {
		IDs []string `json:"ids"`
	}
	if err := decodeOptionalJSON(r, &body); err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	updated, errs, results := pm.UpdateAll(r.Context(), body.IDs...)
	if len(updated) == 0 {
		for _, res := range results {
			var authErr *plugins.ErrPluginSourceAuthRequired
			if errors.As(res.Err, &authErr) {
				writePluginActionError(w, authErr)
				return
			}
		}
	}
	list, rev := pm.ListSnapshot()
	writeJSON(w, http.StatusOK, map[string]any{
		"results":  results,
		"updated":  updated,
		"errors":   errs,
		"plugins":  list,
		"revision": rev,
	})
}

func (s *Server) handleTogglePlugin(w http.ResponseWriter, r *http.Request) {
	pm := s.requirePlugins(w)
	if pm == nil {
		return
	}
	id := strings.TrimSpace(r.PathValue("id"))
	var body struct {
		Enabled bool `json:"enabled"`
	}
	if err := decodeJSON(r, &body); err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	info, err := pm.SetEnabledContext(r.Context(), id, body.Enabled)
	if err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	list, rev := pm.ListSnapshot()
	writeJSON(w, http.StatusOK, map[string]any{
		"plugin":   info,
		"plugins":  list,
		"revision": rev,
	})
}

func (s *Server) handleGetPluginSettings(w http.ResponseWriter, r *http.Request) {
	pm := s.requirePlugins(w)
	if pm == nil {
		return
	}
	id := strings.TrimSpace(r.PathValue("id"))
	snap, err := pm.GetSettings(id)
	if err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	writeJSON(w, http.StatusOK, snap)
}

func (s *Server) handleSavePluginSettings(w http.ResponseWriter, r *http.Request) {
	pm := s.requirePlugins(w)
	if pm == nil {
		return
	}
	id := strings.TrimSpace(r.PathValue("id"))
	var req plugins.SaveSettingsRequest
	if err := decodeJSON(r, &req); err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	snap, info, err := pm.SaveSettings(r.Context(), id, req)
	if err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	list, rev := pm.ListSnapshot()
	writeJSON(w, http.StatusOK, map[string]any{
		"settings": snap,
		"plugin":   info,
		"plugins":  list,
		"revision": rev,
	})
}

func (s *Server) handleTestPluginSettings(w http.ResponseWriter, r *http.Request) {
	pm := s.requirePlugins(w)
	if pm == nil {
		return
	}
	id := strings.TrimSpace(r.PathValue("id"))
	var req plugins.SaveSettingsRequest
	if err := decodeOptionalJSON(r, &req); err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	res, err := pm.TestSettings(r.Context(), id, req)
	if err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	writeJSON(w, http.StatusOK, res)
}

// handlePluginViewRequest lets the host relay a plugin page's request to that plugin's own hook.
// The sandboxed page cannot reach this route: its CSP blocks connections and its origin is "null".
func (s *Server) handlePluginViewRequest(w http.ResponseWriter, r *http.Request) {
	if relay.IsRemoteTunnel(r.Context()) || !isLoopbackRequest(r) {
		writeErr(w, http.StatusForbidden, errors.New("插件页面请求仅限本机"))
		return
	}
	pm := s.requirePlugins(w)
	if pm == nil {
		return
	}
	var req struct {
		Data json.RawMessage `json:"data"`
	}
	if err := decodeJSONWithLimit(r, &req, plugins.MaxViewRequestBytes); err != nil {
		writeDecodeErr(w, err, "")
		return
	}
	result, err := pm.ViewRequest(r.Context(), r.PathValue("id"), req.Data)
	if err != nil {
		status := http.StatusBadRequest
		if errors.Is(err, plugins.ErrViewRequestBusy) {
			status = http.StatusTooManyRequests
		}
		writeErr(w, status, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"result": result})
}

func (s *Server) handleRemovePlugin(w http.ResponseWriter, r *http.Request) {
	pm := s.requirePlugins(w)
	if pm == nil {
		return
	}
	id := strings.TrimSpace(r.PathValue("id"))
	if err := pm.RemoveContext(r.Context(), id); err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	list, rev := pm.ListSnapshot()
	writeJSON(w, http.StatusOK, map[string]any{
		"removed":  id,
		"plugins":  list,
		"revision": rev,
	})
}

func (s *Server) handleRestartPluginService(w http.ResponseWriter, r *http.Request) {
	pm := s.requirePlugins(w)
	if pm == nil {
		return
	}
	id := strings.TrimSpace(r.PathValue("id"))
	if err := pm.RestartService(id); err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	list, rev := pm.ListSnapshot()
	writeJSON(w, http.StatusOK, map[string]any{
		"restarted": id,
		"plugins":   list,
		"revision":  rev,
	})
}

func (s *Server) handleReloadPlugins(w http.ResponseWriter, _ *http.Request) {
	pm := s.requirePlugins(w)
	if pm == nil {
		return
	}
	pm.Reload()
	list, rev := pm.ListSnapshot()
	writeJSON(w, http.StatusOK, map[string]any{
		"plugins":  list,
		"revision": rev,
	})
}

func (s *Server) handlePluginAsset(w http.ResponseWriter, r *http.Request) {
	pm := s.requirePlugins(w)
	if pm == nil {
		return
	}
	id := strings.TrimSpace(r.PathValue("id"))
	rel := strings.TrimSpace(r.PathValue("path"))
	filePath, err := pm.ResolveAssetPath(id, rel)
	if err != nil {
		http.NotFound(w, r)
		return
	}
	w.Header().Set("Referrer-Policy", "no-referrer")
	w.Header().Set("Content-Security-Policy", "sandbox; default-src 'none';")
	w.Header().Set("Cache-Control", "no-cache")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	http.ServeFile(w, r, filePath)
}

var pluginViewHostRe = regexp.MustCompile(`^[A-Za-z0-9.\-:\[\]]+$`)

func (s *Server) handlePluginView(w http.ResponseWriter, r *http.Request) {
	pm := s.requirePlugins(w)
	if pm == nil {
		return
	}
	id := r.PathValue("id")
	if id != strings.ToLower(strings.TrimSpace(id)) {
		http.NotFound(w, r)
		return
	}
	f, contentType, isHTML, err := pm.OpenView(id, r.PathValue("path"))
	if err != nil {
		http.NotFound(w, r)
		return
	}
	defer f.Close()
	w.Header().Set("Content-Type", contentType)
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("Referrer-Policy", "no-referrer")
	w.Header().Set("Content-Security-Policy", "sandbox; default-src 'none';")
	if isHTML {
		own := ""
		if pluginViewHostRe.MatchString(r.Host) {
			scheme := "http"
			if r.TLS != nil {
				scheme = "https"
			}
			own = " " + scheme + "://" + r.Host + "/api/v1/plugins/" + id + "/view/"
		}
		w.Header().Set("Content-Security-Policy", "sandbox allow-scripts; default-src 'none'; base-uri 'none'; form-action 'none'; frame-src 'none'; object-src 'none'; connect-src 'none'; frame-ancestors 'self'; "+
			"script-src 'unsafe-inline'"+own+"; style-src 'unsafe-inline'"+own+"; img-src data:"+own+"; font-src data:"+own+";")
	}
	http.ServeContent(w, r, "", time.Time{}, f)
}
