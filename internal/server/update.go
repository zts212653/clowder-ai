package server

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	goruntime "runtime"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/engine"
	"github.com/meow-club/clowder-ai-air/internal/handoff"
	"github.com/meow-club/clowder-ai-air/internal/i18n"
	"github.com/meow-club/clowder-ai-air/internal/plugins"
	"github.com/meow-club/clowder-ai-air/internal/updater"
)

type serverUpdateManager struct {
	mu             sync.Mutex
	busy           bool
	status         updater.UpdateStatus
	pendingRelease *updater.Release

	exePathFn       func() (string, error)
	detectDesktopFn func() (*updater.DesktopInstall, bool)
	applyCLIFn      func(opts updater.CLIReleaseOptions) (string, bool, error)
}

func newServerUpdateManager(currentVersion string) *serverUpdateManager {
	return &serverUpdateManager{
		status: updater.UpdateStatus{
			Managed:             true,
			RuntimeKind:         "server",
			SupportsHotHandover: handoff.Supported(),
			CurrentVersion:      strings.TrimSpace(currentVersion),
			State:               updater.UpdateStateIdle,
		},
		exePathFn:       os.Executable,
		detectDesktopFn: func() (*updater.DesktopInstall, bool) { return updater.DetectDesktopInstall("") },
		applyCLIFn:      updater.UpdateCLIFromGitHubRelease,
	}
}

func (m *serverUpdateManager) setVersion(v string) {
	m.mu.Lock()
	m.status.CurrentVersion = strings.TrimSpace(v)
	m.mu.Unlock()
}

func (m *serverUpdateManager) setBuildDate(d string) {
	m.mu.Lock()
	m.status.BuildDate = updater.NormalizeBuildDate(d)
	m.mu.Unlock()
}

func (m *serverUpdateManager) snapshot() updater.UpdateStatus {
	m.mu.Lock()
	defer m.mu.Unlock()
	return copyUpdateStatus(m.status)
}

func copyUpdateStatus(src updater.UpdateStatus) updater.UpdateStatus {
	out := src
	if len(src.Releases) > 0 {
		rels := make([]updater.UpdateReleaseNote, len(src.Releases))
		for i, rel := range src.Releases {
			if len(rel.Items) > 0 {
				items := make([]updater.ChangelogItem, len(rel.Items))
				copy(items, rel.Items)
				rel.Items = items
			}
			rels[i] = rel
		}
		out.Releases = rels
	}
	if len(src.WorkingTopics) > 0 {
		wt := make([]string, len(src.WorkingTopics))
		copy(wt, src.WorkingTopics)
		out.WorkingTopics = wt
	}
	out.Progress = updater.CloneProgress(src.Progress)
	return out
}

func (s *Server) SetBuildDate(d string) {
	norm := updater.NormalizeBuildDate(d)
	s.updateState.appMu.Lock()
	s.updateState.buildDate = norm
	mgr := s.updateState.appMgr
	s.updateState.appMu.Unlock()
	if mgr != nil {
		mgr.setBuildDate(norm)
	}
}

func (s *Server) ensureUpdateMgr() *serverUpdateManager {
	s.updateState.appMu.Lock()
	defer s.updateState.appMu.Unlock()
	if s.updateState.appMgr == nil {
		s.updateState.appMgr = newServerUpdateManager(s.updateState.version)
	} else if s.updateState.version != "" {
		s.updateState.appMgr.setVersion(s.updateState.version)
	}
	if s.updateState.buildDate != "" {
		s.updateState.appMgr.setBuildDate(s.updateState.buildDate)
	}
	return s.updateState.appMgr
}

func (s *Server) publishUpdateState(st updater.UpdateStatus) {
	if s.engine == nil {
		return
	}
	s.engine.Broker().Publish(engine.GlobalTopicKey, engine.SSEEvent{
		Type: "update_state",
		Data: st,
	})
}

func (s *Server) publishUpdateProgress(ev updater.UpdateProgressEvent) {
	if s.engine == nil {
		return
	}
	s.engine.Broker().Publish(engine.GlobalTopicKey, engine.SSEEvent{
		Type: "update_progress",
		Data: ev,
	})
}

const (
	autoCheckKey     = "update_auto_check"
	updateChannelKey = "update_channel"
)

func (s *Server) autoCheckEnabled(ctx context.Context) (bool, error) {
	raw, err := s.store.GetSetting(ctx, autoCheckKey)
	if err != nil {
		return false, err
	}
	if raw == "" {
		return true, nil
	}
	return strconv.ParseBool(raw)
}

func (s *Server) updateChannel(ctx context.Context) (updater.ReleaseChannel, error) {
	raw, err := s.store.GetSetting(ctx, updateChannelKey)
	if err != nil {
		return updater.ChannelStable, err
	}
	ch, ok := updater.NormalizeReleaseChannel(raw)
	if !ok {
		return updater.ChannelStable, nil
	}
	return ch, nil
}

func (s *Server) handleGetAutoCheck(w http.ResponseWriter, r *http.Request) {
	enabled, err := s.autoCheckEnabled(r.Context())
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]bool{"enabled": enabled})
}

func (s *Server) handleSetAutoCheck(w http.ResponseWriter, r *http.Request) {
	var body struct {
		Enabled *bool `json:"enabled"`
	}
	if err := decodeJSON(r, &body); err != nil || body.Enabled == nil {
		writeDecodeErr(w, err, "enabled must be a boolean")
		return
	}
	if err := s.store.SetSetting(r.Context(), autoCheckKey, strconv.FormatBool(*body.Enabled)); err != nil {
		writeErr(w, http.StatusInternalServerError, err)
		return
	}
	data := map[string]bool{"enabled": *body.Enabled}
	s.engine.Broker().Publish(engine.GlobalTopicKey, engine.SSEEvent{Type: "update_auto_check", Data: data})
	writeJSON(w, http.StatusOK, data)
}

func (s *Server) handleGetUpdateChannel(w http.ResponseWriter, r *http.Request) {
	ch, err := s.updateChannel(r.Context())
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]string{"channel": string(ch)})
}

func (s *Server) handleSetUpdateChannel(w http.ResponseWriter, r *http.Request) {
	var body struct {
		Channel *string `json:"channel"`
	}
	if err := decodeJSON(r, &body); err != nil || body.Channel == nil {
		writeDecodeErr(w, err, "channel must be \"stable\" or \"beta\"")
		return
	}
	raw := strings.TrimSpace(*body.Channel)
	if raw == "" {
		writeErr(w, http.StatusBadRequest, errors.New("channel must be \"stable\" or \"beta\""))
		return
	}
	ch, ok := updater.NormalizeReleaseChannel(raw)
	if !ok {
		writeErr(w, http.StatusBadRequest, errors.New("channel must be \"stable\" or \"beta\""))
		return
	}
	if err := s.store.SetSetting(r.Context(), updateChannelKey, string(ch)); err != nil {
		writeErr(w, http.StatusInternalServerError, err)
		return
	}
	s.updateState.appMu.Lock()
	mgr := s.updateState.appMgr
	s.updateState.appMu.Unlock()
	if mgr != nil {
		mgr.mu.Lock()
		changed := !mgr.busy && mgr.status.Channel != ch
		if changed {
			mgr.status.Channel = ch
			mgr.status.State = updater.UpdateStateIdle
			mgr.status.Available = false
			mgr.status.LatestVersion = ""
			mgr.status.LatestPrerelease = false
			mgr.status.ReleaseName = ""
			mgr.status.ReleaseBody = ""
			mgr.status.ReleaseURL = ""
			mgr.status.PublishedAt = ""
			mgr.status.Releases = nil
			mgr.status.CanSelfUpdate = false
			mgr.status.UnsupportedReason = ""
			mgr.status.Progress = nil
			mgr.status.Error = ""
		}
		snap := copyUpdateStatus(mgr.status)
		mgr.mu.Unlock()
		if changed {
			s.publishUpdateState(snap)
		}
	}
	data := map[string]string{"channel": string(ch)}
	s.engine.Broker().Publish(engine.GlobalTopicKey, engine.SSEEvent{Type: "update_channel", Data: data})
	writeJSON(w, http.StatusOK, data)
}

func (s *Server) activeAppUpdateProvider() (plugins.ActiveAppUpdateProvider, bool) {
	if s.plugins == nil {
		return plugins.ActiveAppUpdateProvider{}, false
	}
	return s.plugins.ActiveAppUpdateProvider()
}

func (s *Server) handleGetUpdateStatus(w http.ResponseWriter, r *http.Request) {
	mgr := s.ensureUpdateMgr()
	snap := mgr.snapshot()
	if ch, err := s.updateChannel(r.Context()); err == nil {
		snap.Channel = ch
	}
	if prov, ok := s.activeAppUpdateProvider(); ok {
		snap.SourceName = prov.EffectiveSourceName()
		snap.AuthLabel = prov.EffectiveAuthLabel()
		if snap.ReleaseURL == "" && prov.Spec.ReleaseURL != "" {
			snap.ReleaseURL = prov.Spec.ReleaseURL
		}
	}
	writeJSON(w, http.StatusOK, snap)
}

func (s *Server) handleGetChangelog(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	mgr := s.ensureUpdateMgr()
	snap := mgr.snapshot()
	q := r.URL.Query()

	channel := updater.ChannelStable
	if rawCh := strings.TrimSpace(q.Get("channel")); rawCh != "" {
		if parsed, ok := updater.NormalizeReleaseChannel(rawCh); ok {
			channel = parsed
		}
	} else if ch, err := s.updateChannel(r.Context()); err == nil {
		channel = ch
	}

	limit := 0
	if rawLimit := strings.TrimSpace(q.Get("limit")); rawLimit != "" {
		if n, err := strconv.Atoi(rawLimit); err == nil && n > 0 {
			limit = n
		}
	}

	var extra []updater.ChangelogEntry
	for _, rel := range snap.Releases {
		if len(rel.Items) == 0 {
			continue
		}
		ver := updater.NormalizeVersionTag(rel.Tag)
		if ver == "" {
			continue
		}
		date := strings.TrimSpace(rel.PublishedAt)
		if len(date) >= 10 {
			date = date[:10]
		}
		extra = append(extra, updater.ChangelogEntry{
			Version: ver,
			Date:    date,
			Items:   rel.Items,
		})
	}

	entries := updater.MergeChangelogEntries(updater.EmbeddedChangelog(), extra)
	curVer := strings.TrimSpace(s.serverVersion())
	if curVer == "" {
		curVer = snap.CurrentVersion
	}

	res := updater.SelectChangelog(updater.ChangelogQuery{
		Entries:        entries,
		CurrentVersion: curVer,
		From:           q.Get("from"),
		To:             q.Get("to"),
		Channel:        channel,
		Limit:          limit,
	})
	writeJSON(w, http.StatusOK, res)
}

func (s *Server) handleCheckUpdate(w http.ResponseWriter, r *http.Request) {
	mgr := s.ensureUpdateMgr()
	// Recheck at the network boundary in case a tab missed the settings event.
	if r.URL.Query().Get("automatic") == "1" {
		enabled, err := s.autoCheckEnabled(r.Context())
		if err != nil {
			writeErr(w, http.StatusInternalServerError, err)
			return
		}
		if !enabled {
			writeJSON(w, http.StatusOK, mgr.snapshot())
			return
		}
	}

	channel, chErr := s.updateChannel(r.Context())
	if chErr != nil {
		channel = updater.ChannelStable
	}

	curVer, snap, started := s.beginUpdateCheck(mgr, channel)
	if !started {
		writeJSON(w, http.StatusOK, snap)
		return
	}
	s.publishUpdateState(snap)
	defer func() {
		mgr.mu.Lock()
		mgr.busy = false
		mgr.mu.Unlock()
	}()

	if prov, ok := s.activeAppUpdateProvider(); ok {
		snap = s.checkWithPluginProvider(r.Context(), mgr, prov, curVer, channel)
		writeJSON(w, http.StatusOK, snap)
		return
	}

	repo, apiBase := updater.ResolveRepoAndAPIBase("", "")
	rel, err := updater.FetchReleaseForChannel(apiBase, repo, "", curVer, channel)
	nowStr := time.Now().UTC().Format(time.RFC3339)
	if err != nil {
		snap = s.recordUpdateCheckError(mgr, nowStr, err)
		writeJSON(w, http.StatusOK, snap)
		return
	}

	loc := s.store.GetResolvedLocale(r.Context())
	snap = s.recordUpdateCheckSuccess(mgr, loc, apiBase, repo, curVer, channel, nowStr, rel)
	writeJSON(w, http.StatusOK, snap)
}

func (s *Server) beginUpdateCheck(mgr *serverUpdateManager, channel updater.ReleaseChannel) (string, updater.UpdateStatus, bool) {
	curVer := strings.TrimSpace(s.serverVersion())
	mgr.mu.Lock()
	defer mgr.mu.Unlock()
	if mgr.busy {
		return "", copyUpdateStatus(mgr.status), false
	}
	mgr.busy = true
	if curVer == "" {
		curVer = mgr.status.CurrentVersion
	}
	mgr.status.CurrentVersion = curVer
	mgr.status.Channel = channel
	mgr.status.State = updater.UpdateStateChecking
	mgr.status.Progress = nil
	mgr.status.Error = ""
	return curVer, copyUpdateStatus(mgr.status), true
}

func (s *Server) recordUpdateCheckError(mgr *serverUpdateManager, nowStr string, err error) updater.UpdateStatus {
	mgr.mu.Lock()
	mgr.status.CheckedAt = nowStr
	if mgr.status.Available {
		mgr.status.State = updater.UpdateStateAvailable
	} else {
		mgr.status.State = updater.UpdateStateError
	}
	mgr.status.Progress = nil
	mgr.status.Error = err.Error()
	snap := copyUpdateStatus(mgr.status)
	mgr.mu.Unlock()
	s.publishUpdateState(snap)
	return snap
}

func (s *Server) recordUpdateCheckSuccess(
	mgr *serverUpdateManager,
	loc i18n.Locale,
	apiBase, repo, curVer string,
	channel updater.ReleaseChannel,
	nowStr string,
	rel *updater.Release,
) updater.UpdateStatus {
	hasUpdate := updater.IsNewerVersion(curVer, rel.TagName)
	releaseBody, releaseNotes := updater.ResolveUIReleaseNotesForChannel(apiBase, repo, curVer, rel, channel, hasUpdate)
	return s.applyUpdateCheckSuccess(mgr, nil, loc, curVer, channel, nowStr, rel, releaseBody, releaseNotes, true)
}

func (s *Server) applyUpdateCheckSuccess(
	mgr *serverUpdateManager,
	prov *plugins.ActiveAppUpdateProvider,
	loc i18n.Locale,
	curVer string,
	channel updater.ReleaseChannel,
	nowStr string,
	rel *updater.Release,
	releaseBody string,
	releaseNotes []updater.UpdateReleaseNote,
	requireChecksums bool,
) updater.UpdateStatus {
	isPre := rel.Prerelease || updater.IsPrereleaseVersion(rel.TagName)
	hasUpdate := updater.IsNewerVersion(curVer, rel.TagName)
	canSelfUpdate, unsupportedReason := false, ""
	state := updater.UpdateStateUpToDate
	if hasUpdate {
		state = updater.UpdateStateAvailable
		canSelfUpdate, unsupportedReason = evaluateSelfUpdateEligibility(mgr, loc, curVer, rel, requireChecksums)
	}

	mgr.mu.Lock()
	if prov != nil {
		mgr.pendingRelease = rel
		mgr.status.SourceName = prov.EffectiveSourceName()
		mgr.status.AuthRequired = false
		mgr.status.AuthLabel = prov.EffectiveAuthLabel()
		mgr.status.AuthHint = ""
	}
	mgr.status.CheckedAt = nowStr
	mgr.status.Channel = channel
	mgr.status.State = state
	mgr.status.Available = hasUpdate
	mgr.status.LatestVersion = rel.TagName
	mgr.status.LatestPrerelease = isPre
	mgr.status.ReleaseName = strings.TrimSpace(rel.Name)
	mgr.status.ReleaseBody = releaseBody
	mgr.status.ReleaseURL = strings.TrimSpace(rel.HTMLURL)
	mgr.status.PublishedAt = strings.TrimSpace(rel.PublishedAt)
	mgr.status.Releases = releaseNotes
	mgr.status.CanSelfUpdate = canSelfUpdate
	mgr.status.UnsupportedReason = unsupportedReason
	mgr.status.Progress = nil
	mgr.status.Error = ""
	snap := copyUpdateStatus(mgr.status)
	mgr.mu.Unlock()

	s.publishUpdateState(snap)
	return snap
}

func evaluateSelfUpdateEligibility(mgr *serverUpdateManager, loc i18n.Locale, curVer string, rel *updater.Release, requireChecksums bool) (bool, string) {
	assetName := updater.ReleaseAssetName(rel.TagName, goruntime.GOOS, goruntime.GOARCH)
	hasAsset := rel.FindAsset(assetName) != nil && (!requireChecksums || rel.FindAsset("checksums.txt") != nil)
	exePath, exeErr := mgr.exePathFn()
	isGoRun := exeErr != nil || exePath == "" || strings.Contains(exePath, string(filepath.Separator)+"go-build")
	forceSelfUpdate := strings.TrimSpace(os.Getenv("CLOWDER_FORCE_SELF_UPDATE")) == "1"

	switch {
	case !forceSelfUpdate && !updater.IsReleaseSemver(curVer):
		return false, i18n.Pick(
			loc,
			"当前为源码或非发布版本，请在仓库执行 `clowder update --from-source` 或前往发布页下载。",
			"Running a source or dev build. Run `clowder update --from-source` in the repo or download a release binary.",
		)
	case isGoRun:
		return false, i18n.Pick(
			loc,
			"当前通过 `go run` 临时构建运行，无法原地替换二进制，请执行 `clowder update --from-source`。",
			"Running via temporary `go run` build; cannot replace binary in place. Run `clowder update --from-source`.",
		)
	case !hasAsset:
		return false, i18n.Pick(
			loc,
			fmt.Sprintf("Release %s 未包含当前平台的安装包（%s）或 checksums.txt。", rel.TagName, assetName),
			fmt.Sprintf("Release %s does not contain an asset for this platform (%s) or checksums.txt.", rel.TagName, assetName),
		)
	default:
		return true, ""
	}
}

func (s *Server) handleApplyUpdate(w http.ResponseWriter, r *http.Request) {
	mgr := s.ensureUpdateMgr()

	mgr.mu.Lock()
	if mgr.busy {
		snap := copyUpdateStatus(mgr.status)
		mgr.mu.Unlock()
		writeJSON(w, http.StatusAccepted, snap)
		return
	}
	loc := s.store.GetResolvedLocale(r.Context())
	if !mgr.status.Available || mgr.status.LatestVersion == "" {
		snap := copyUpdateStatus(mgr.status)
		mgr.mu.Unlock()
		writeJSON(w, http.StatusConflict, map[string]any{"error": i18n.Pick(loc, "当前没有待安装的新版本", "No pending update to install"), "status": snap})
		return
	}
	if !mgr.status.CanSelfUpdate {
		reason := mgr.status.UnsupportedReason
		if reason == "" {
			reason = i18n.Pick(loc, "当前运行方式不支持自动更新", "Auto-update is not supported for this runtime")
		}
		snap := copyUpdateStatus(mgr.status)
		mgr.mu.Unlock()
		writeJSON(w, http.StatusConflict, map[string]any{"error": reason, "status": snap})
		return
	}
	exePath, exeErr := mgr.exePathFn()
	if exeErr != nil || exePath == "" {
		snap := copyUpdateStatus(mgr.status)
		mgr.mu.Unlock()
		writeJSON(w, http.StatusInternalServerError, map[string]any{"error": i18n.Pick(loc, "无法定位当前可执行文件路径", "Unable to locate current executable path"), "status": snap})
		return
	}
	curVer := mgr.status.CurrentVersion
	targetTag := mgr.status.LatestVersion
	mgr.busy = true
	mgr.status.State = updater.UpdateStateDownloading
	mgr.status.AuthRequired = false
	mgr.status.AuthHint = ""
	mgr.status.Progress = nil
	mgr.status.Error = ""
	snap := copyUpdateStatus(mgr.status)
	mgr.mu.Unlock()

	s.publishUpdateState(snap)

	go s.runServerSelfUpdate(mgr, exePath, curVer, targetTag)
	writeJSON(w, http.StatusAccepted, snap)
}

func (s *Server) runServerSelfUpdate(mgr *serverUpdateManager, exePath, curVer, targetTag string) {
	defer func() {
		mgr.mu.Lock()
		mgr.busy = false
		mgr.mu.Unlock()
	}()

	var desktopInst *updater.DesktopInstall
	if mgr.detectDesktopFn != nil {
		if inst, ok := mgr.detectDesktopFn(); ok {
			desktopInst = inst
		}
	}

	startedAt := time.Now()
	repo, apiBase := updater.ResolveRepoAndAPIBase("", "")
	var lastEmitted *updater.UpdateProgress
	onProgress := func(p updater.UpdateProgress) {
		var (
			emitFull bool
			fullSnap updater.UpdateStatus
			emitLite bool
			liteEv   updater.UpdateProgressEvent
		)
		mgr.mu.Lock()
		if !mgr.busy || (mgr.status.State != updater.UpdateStateDownloading && mgr.status.State != updater.UpdateStateInstalling) {
			mgr.mu.Unlock()
			return
		}
		nextState := updater.StateForProgressPhase(p.Phase)
		stateChanged := mgr.status.State != nextState
		emitFull, emitLite = updater.ShouldEmitProgress(mgr.status.Progress, lastEmitted, p, stateChanged)
		if !emitFull && !emitLite {
			mgr.mu.Unlock()
			return
		}
		cp := p
		lastEmitted = &cp
		mgr.status.State = nextState
		mgr.status.Progress = &cp
		if emitFull {
			fullSnap = copyUpdateStatus(mgr.status)
		} else {
			liteEv = updater.UpdateProgressEvent{Progress: &cp}
		}
		mgr.mu.Unlock()
		if emitFull {
			s.publishUpdateState(fullSnap)
		} else if emitLite {
			s.publishUpdateProgress(liteEv)
		}
	}

	cliOpts := updater.CLIReleaseOptions{
		TargetBin:      exePath,
		CurrentVersion: curVer,
		TargetVersion:  targetTag,
		Repo:           repo,
		APIBase:        apiBase,
		GOOS:           goruntime.GOOS,
		GOARCH:         goruntime.GOARCH,
		Force:          true,
		DesktopInstall: desktopInst,
		StartedAt:      startedAt,
		OnProgress:     onProgress,
	}
	var (
		prov    plugins.ActiveAppUpdateProvider
		hasProv bool
	)
	if p, ok := s.activeAppUpdateProvider(); ok {
		prov, hasProv = p, true
		mgr.mu.Lock()
		cliOpts.Release = mgr.pendingRelease
		mgr.mu.Unlock()
		cliOpts.DownloadAsset = NewPluginAssetDownloader(prov, "server", goruntime.GOOS, goruntime.GOARCH, nil)
	}
	tag, desktopUpdated, err := mgr.applyCLIFn(cliOpts)
	if err != nil {
		var authErr *plugins.ErrAppUpdateAuthRequired
		if hasProv && errors.As(err, &authErr) {
			s.recordUpdateDownloadAuthRequired(mgr, prov, authErr.Error())
			return
		}
		loc := s.store.GetResolvedLocale(context.Background())
		mgr.mu.Lock()
		var failedPhase updater.UpdateProgressPhase
		if mgr.status.Progress != nil {
			failedPhase = mgr.status.Progress.Phase
		}
		mgr.status.State = updater.UpdateStateError
		mgr.status.Progress = nil
		mgr.status.Error = formatServerUpdateError(loc, failedPhase, err)
		snap := copyUpdateStatus(mgr.status)
		mgr.mu.Unlock()
		s.publishUpdateState(snap)
		return
	}
	if tag == "" {
		tag = targetTag
	}

	mgr.mu.Lock()
	mgr.status.State = updater.UpdateStateRestarting
	mgr.status.LatestVersion = tag
	mgr.status.Progress = nil
	mgr.status.Error = ""
	snapRestart := copyUpdateStatus(mgr.status)
	mgr.mu.Unlock()
	s.publishUpdateState(snapRestart)

	dataPath := ""
	if s.store != nil {
		if p := strings.TrimSpace(s.store.Path()); p != "" && p != ":memory:" {
			dataPath = p
		}
	}
	if desktopUpdated && desktopInst != nil && updater.IsDesktopRunningForData(dataPath) {
		_ = updater.RestartDesktopAppWithOptions(desktopInst, updater.RestartDesktopOptions{
			DataPath:    dataPath,
			KeepBackend: true,
		})
	}
	s.finishSelfUpdateHandover(mgr, exePath, tag)
}

func (s *Server) finishSelfUpdateHandover(mgr *serverUpdateManager, exePath, tag string) {
	s.lifecycle.handoverMu.RLock()
	hoFn := s.lifecycle.handoverFn
	s.lifecycle.handoverMu.RUnlock()
	if hoFn != nil {
		ctx, cancel := context.WithTimeout(context.Background(), 45*time.Second)
		_, hoErr := hoFn(ctx, HandoverRequest{ExePath: exePath, Reason: "web ui update " + tag})
		cancel()
		if hoErr == nil {
			return
		}
		loc := s.store.GetResolvedLocale(context.Background())
		mgr.mu.Lock()
		mgr.status.State = updater.UpdateStateWaitingIdle
		mgr.status.Error = i18n.Pick(
			loc,
			fmt.Sprintf("新版本 %s 已安装完成，但热交接未完成（%v），请重启服务生效。", tag, hoErr),
			fmt.Sprintf("Version %s installed, but hot handover failed (%v). Please restart the server to apply.", tag, hoErr),
		)
		snapFail := copyUpdateStatus(mgr.status)
		mgr.mu.Unlock()
		s.publishUpdateState(snapFail)
		return
	}

	// No hot handover handler registered (e.g. Windows or test server): arm automatic idle restart if available.
	s.lifecycle.handoverMu.RLock()
	deferFn := s.lifecycle.deferRestartFn
	s.lifecycle.handoverMu.RUnlock()
	if deferFn != nil {
		_, _ = deferFn(context.Background(), DeferRestartRequest{
			TargetVersion: tag,
			CLIBinPath:    exePath,
			Reason:        "web ui update " + tag,
		})
	}
	var working []string
	if s.engine != nil {
		for _, id := range s.engine.ActiveTopicIDs() {
			if tp, tErr := s.store.GetTopic(context.Background(), id); tErr == nil {
				title := strings.TrimSpace(tp.Title)
				if title == "" {
					title = "未命名话题"
				}
				working = append(working, title)
			}
		}
	}
	mgr.mu.Lock()
	mgr.status.State = updater.UpdateStateWaitingIdle
	mgr.status.WorkingTopics = working
	mgr.status.Error = ""
	snapWait := copyUpdateStatus(mgr.status)
	mgr.mu.Unlock()
	s.publishUpdateState(snapWait)
}

var errNoUpdateAvailable = errors.New("no update available")

func formatServerUpdateError(loc i18n.Locale, phase updater.UpdateProgressPhase, err error) string {
	switch {
	case errors.Is(err, updater.ErrDownloadStalled):
		return i18n.Pick(
			loc,
			"下载中断：超过 60 秒未收到新数据，可点击重试",
			"Download stalled: no new data received for over 60 seconds. Click retry to try again.",
		)
	case errors.Is(err, updater.ErrDownloadTimeout):
		if phase == updater.UpdatePhaseChecksum {
			return i18n.Pick(
				loc,
				"下载校验文件超时（超过 30 秒），请检查网络后重试",
				"Checksum download timed out after 30 seconds. Check your network and retry.",
			)
		}
		return i18n.Pick(
			loc,
			"下载超时：已超过 15 分钟总时长上限，请检查网络后重试",
			"Download timed out after 15 minutes. Check your network and retry.",
		)
	}
	stageZH, stageEN := "更新", "Update"
	switch phase {
	case updater.UpdatePhaseRelease:
		stageZH, stageEN = "获取发布信息", "Fetching release info"
	case updater.UpdatePhaseChecksum:
		stageZH, stageEN = "下载校验文件", "Downloading checksum"
	case updater.UpdatePhaseConnecting, updater.UpdatePhaseDownloading:
		stageZH, stageEN = "下载安装包", "Downloading package"
	case updater.UpdatePhaseVerifying:
		stageZH, stageEN = "校验安装包", "Verifying package"
	case updater.UpdatePhaseInstalling:
		stageZH, stageEN = "安装更新", "Installing update"
	}
	return i18n.Pick(
		loc,
		fmt.Sprintf("%s失败：%v", stageZH, err),
		fmt.Sprintf("%s failed: %v", stageEN, err),
	)
}
