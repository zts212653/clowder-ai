package main

import (
	"context"
	"errors"
	"fmt"
	"runtime"
	"strings"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/applog"
	"github.com/meow-club/clowder-ai-air/internal/plugins"
	"github.com/meow-club/clowder-ai-air/internal/updater"
)

func (u *desktopUpdater) resolveAppUpdateProvider() (plugins.ActiveAppUpdateProvider, bool) {
	u.mu.Lock()
	fn := u.appUpdateProviderFn
	dataPath := u.dataPath
	u.mu.Unlock()
	if fn != nil {
		return fn()
	}
	return plugins.LoadActiveAppUpdateProvider(dataPath)
}

func (u *desktopUpdater) capturePluginAuth(ctx context.Context, prov plugins.ActiveAppUpdateProvider) (*plugins.AppUpdateAuthSession, error) {
	u.mu.Lock()
	fn := u.captureAuthFn
	u.mu.Unlock()
	if fn != nil {
		return fn(ctx, prov)
	}
	return captureAppUpdateAuth(ctx, prov)
}

func (u *desktopUpdater) syncPluginSourceMetadata() {
	prov, ok := u.resolveAppUpdateProvider()
	u.mu.Lock()
	defer u.mu.Unlock()
	if ok {
		u.status.SourceName = prov.EffectiveSourceName()
		u.status.AuthLabel = prov.EffectiveAuthLabel()
		if u.status.ReleaseURL == "" && prov.Spec.ReleaseURL != "" {
			u.status.ReleaseURL = prov.Spec.ReleaseURL
		}
	} else {
		u.status.SourceName = ""
		u.status.AuthLabel = ""
		u.status.AuthRequired = false
		u.status.AuthHint = ""
	}
}

func (u *desktopUpdater) checkWithPluginProvider(
	prov plugins.ActiveAppUpdateProvider,
	channel updater.ReleaseChannel,
	interactive bool,
) updater.UpdateStatus {
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Minute)
	defer cancel()

	req := plugins.AppUpdateCheckRequest{
		CurrentVersion: u.currentVersion,
		Channel:        string(channel),
		RuntimeKind:    "desktop",
		GOOS:           runtime.GOOS,
		GOARCH:         runtime.GOARCH,
	}
	res, err := prov.Check(ctx, req)
	var authErr *plugins.ErrAppUpdateAuthRequired
	if errors.As(err, &authErr) {
		if !interactive {
			return u.handleCheckSyncAuthRequired(prov, channel, authErr.Error(), "")
		}
		sess, capErr := u.capturePluginAuth(ctx, prov)
		if capErr != nil {
			if errors.Is(capErr, errAuthBrowserCancelled) {
				return u.handleCheckSyncAuthRequired(prov, channel, authErr.Error(), "")
			}
			u.setMenuLabel(prov.EffectiveAuthLabel(), true)
			return u.handleCheckSyncError(channel, time.Now().UTC().Format(time.RFC3339), interactive, capErr)
		}
		if saveErr := prov.SaveAuthSession(sess); saveErr != nil {
			return u.handleCheckSyncError(channel, time.Now().UTC().Format(time.RFC3339), interactive, saveErr)
		}
		res, err = prov.Check(ctx, req)
		if errors.As(err, &authErr) {
			_ = prov.ClearAuthSession()
			applog.Warn("desktop", "update.plugin_auth_still_required",
				"plugin", prov.PluginID,
				"cookies", len(sess.Cookies),
				"storageKeys", len(sess.Storage),
				"hint", authErr.Error(),
			)
			postAuthErr := dt(
				"已完成登录但更新源仍未通过认证："+authErr.Error(),
				"Sign-in completed, but the update source still rejected the session: "+authErr.Error(),
			)
			return u.handleCheckSyncAuthRequired(prov, channel, authErr.Error(), postAuthErr)
		}
	}

	u.setMenuLabel(dt("检查更新…", "Check for Updates…"), true)
	nowStr := time.Now().UTC().Format(time.RFC3339)
	if err != nil {
		return u.handleCheckSyncError(channel, nowStr, interactive, err)
	}
	rel := toUpdaterRelease(res.Release)
	if rel == nil || rel.TagName == "" {
		return u.handleCheckSyncError(channel, nowStr, interactive, fmt.Errorf("更新源 %s 未返回有效版本信息", prov.EffectiveSourceName()))
	}

	isPre := rel.Prerelease || updater.IsPrereleaseVersion(rel.TagName)
	hasUpdate := updater.IsNewerVersion(u.currentVersion, rel.TagName)
	asset := rel.FindAsset(updater.DesktopAssetName(rel.TagName, runtime.GOOS, runtime.GOARCH))
	body, notes := buildDesktopPluginReleaseNotes(rel, res.Releases)

	if !hasUpdate {
		return u.recordCheckUpToDate(&prov, channel, nowStr, rel, body, notes, isPre, interactive)
	}
	return u.recordCheckAvailable(&prov, channel, nowStr, rel, asset, body, notes, isPre)
}

func (u *desktopUpdater) handleCheckSyncAuthRequired(
	prov plugins.ActiveAppUpdateProvider,
	channel updater.ReleaseChannel,
	hint string,
	errMsg string,
) updater.UpdateStatus {
	label := prov.EffectiveAuthLabel()
	u.setMenuLabel(label, true)
	return u.updateStatus(func(st *updater.UpdateStatus) {
		st.CheckedAt = time.Now().UTC().Format(time.RFC3339)
		st.Channel = channel
		st.SourceName = prov.EffectiveSourceName()
		st.State = updater.UpdateStateAuthRequired
		st.AuthRequired = true
		st.AuthLabel = label
		st.AuthHint = strings.TrimSpace(hint)
		st.Available = false
		st.ReleaseURL = strings.TrimSpace(prov.Spec.ReleaseURL)
		st.Progress = nil
		st.Error = strings.TrimSpace(errMsg)
	})
}

func (u *desktopUpdater) handleDownloadAuthRequired(
	prov plugins.ActiveAppUpdateProvider,
	hint string,
) updater.UpdateStatus {
	label := prov.EffectiveAuthLabel()
	u.setMenuLabel(label, true)
	return u.updateStatus(func(st *updater.UpdateStatus) {
		st.SourceName = prov.EffectiveSourceName()
		st.State = updater.UpdateStateAuthRequired
		st.AuthRequired = true
		st.AuthLabel = label
		st.AuthHint = strings.TrimSpace(hint)
		if st.ReleaseURL == "" {
			st.ReleaseURL = strings.TrimSpace(prov.Spec.ReleaseURL)
		}
		st.Progress = nil
		st.Error = ""
	})
}

func (u *desktopUpdater) makePluginAssetDownloader(prov plugins.ActiveAppUpdateProvider) updater.AssetDownloadFunc {
	return func(rel *updater.Release, asset *updater.Asset, destPath string) (string, error) {
		ctx, cancel := context.WithTimeout(context.Background(), 10*time.Minute)
		defer cancel()
		res, err := prov.DownloadWithAuth(ctx, plugins.AppUpdateDownloadRequest{
			Release:     toPluginRelease(rel),
			Asset:       toPluginAsset(asset),
			DestPath:    destPath,
			RuntimeKind: "desktop",
			GOOS:        runtime.GOOS,
			GOARCH:      runtime.GOARCH,
		}, u.capturePluginAuth)
		if err != nil {
			return "", err
		}
		return res.SHA256, nil
	}
}

func toUpdaterRelease(src *plugins.AppUpdateRelease) *updater.Release {
	if src == nil {
		return nil
	}
	assets := make([]updater.Asset, 0, len(src.Assets))
	for _, a := range src.Assets {
		assets = append(assets, updater.Asset{
			ID: strings.TrimSpace(a.ID), Name: strings.TrimSpace(a.Name),
			BrowserDownloadURL: strings.TrimSpace(a.BrowserDownloadURL), SHA256: strings.TrimSpace(a.SHA256),
		})
	}
	return &updater.Release{
		ID: strings.TrimSpace(src.ID), TagName: strings.TrimSpace(src.TagName),
		Name: strings.TrimSpace(src.Name), HTMLURL: strings.TrimSpace(src.HTMLURL),
		Body: strings.TrimSpace(src.Body), PublishedAt: strings.TrimSpace(src.PublishedAt),
		Draft: src.Draft, Prerelease: src.Prerelease, Assets: assets,
	}
}

func toPluginRelease(src *updater.Release) plugins.AppUpdateRelease {
	if src == nil {
		return plugins.AppUpdateRelease{}
	}
	assets := make([]plugins.AppUpdateAsset, 0, len(src.Assets))
	for i := range src.Assets {
		assets = append(assets, toPluginAsset(&src.Assets[i]))
	}
	return plugins.AppUpdateRelease{
		ID: src.ID, TagName: src.TagName, Name: src.Name, HTMLURL: src.HTMLURL,
		Body: src.Body, PublishedAt: src.PublishedAt, Draft: src.Draft, Prerelease: src.Prerelease, Assets: assets,
	}
}

func toPluginAsset(src *updater.Asset) plugins.AppUpdateAsset {
	if src == nil {
		return plugins.AppUpdateAsset{}
	}
	return plugins.AppUpdateAsset{ID: src.ID, Name: src.Name, BrowserDownloadURL: src.BrowserDownloadURL, SHA256: src.SHA256}
}

func buildDesktopPluginReleaseNotes(rel *updater.Release, history []plugins.AppUpdateRelease) (string, []updater.UpdateReleaseNote) {
	if rel == nil {
		return "", nil
	}
	rels := make([]updater.Release, 0, len(history))
	for i := range history {
		if converted := toUpdaterRelease(&history[i]); converted != nil && converted.TagName != "" {
			rels = append(rels, *converted)
		}
	}
	if len(rels) == 0 {
		rels = []updater.Release{*rel}
	}
	return strings.TrimSpace(rel.Body), updater.ReleaseNotesFromHistory(rels)
}

func (u *desktopUpdater) recordCheckUpToDate(
	prov *plugins.ActiveAppUpdateProvider,
	channel updater.ReleaseChannel,
	nowStr string,
	rel *updater.Release,
	releaseBody string,
	releaseNotes []updater.UpdateReleaseNote,
	isPre, interactive bool,
) updater.UpdateStatus {
	snap := u.updateStatus(func(st *updater.UpdateStatus) {
		st.CheckedAt = nowStr
		st.Channel = channel
		applyPluginSourceMeta(st, prov)
		st.State = updater.UpdateStateUpToDate
		st.Available = false
		st.LatestVersion = rel.TagName
		st.LatestPrerelease = isPre
		st.ReleaseName = strings.TrimSpace(rel.Name)
		st.ReleaseBody = releaseBody
		st.ReleaseURL = strings.TrimSpace(rel.HTMLURL)
		st.PublishedAt = strings.TrimSpace(rel.PublishedAt)
		st.Releases = releaseNotes
		st.CanSelfUpdate = false
		st.UnsupportedReason = ""
		st.WorkingTopics = nil
		if prov != nil {
			st.Progress = nil
		}
		st.Error = ""
	})
	if interactive && (u.mainWin == nil || !u.mainWin.IsVisible()) {
		u.showInfoDialog(
			dt("已是最新版本", "You're Up to Date"),
			dt(
				fmt.Sprintf("当前已是最新版本 %s（%s）。", rel.TagName, u.currentVersion),
				fmt.Sprintf("Clowder AI %s (%s) is already the latest version.", rel.TagName, u.currentVersion),
			),
		)
	}
	return snap
}

func (u *desktopUpdater) recordCheckAvailable(
	prov *plugins.ActiveAppUpdateProvider,
	channel updater.ReleaseChannel,
	nowStr string,
	rel *updater.Release,
	asset *updater.Asset,
	releaseBody string,
	releaseNotes []updater.UpdateReleaseNote,
	isPre bool,
) updater.UpdateStatus {
	install, canSelfUpdate := updater.DetectCurrentDesktopInstall()
	unsupportedReason := ""
	if !canSelfUpdate {
		unsupportedReason = dt(
			"当前为源码或非打包运行方式，请前往发布页下载安装包，或在仓库执行 `clowder update --from-source`。",
			"Running from source or an unpackaged build. Download an installer from Releases or run `clowder update --from-source` in the repo.",
		)
	} else if asset == nil {
		canSelfUpdate = false
		unsupportedReason = dt(
			fmt.Sprintf("Release %s 未包含当前平台的桌面安装包（%s）。", rel.TagName, updater.DesktopAssetName(rel.TagName, runtime.GOOS, runtime.GOARCH)),
			fmt.Sprintf("Release %s does not include a desktop installer for this platform (%s).", rel.TagName, updater.DesktopAssetName(rel.TagName, runtime.GOOS, runtime.GOARCH)),
		)
	}

	u.mu.Lock()
	u.pendingRelease = rel
	if canSelfUpdate {
		u.pendingInstall = install
	} else {
		u.pendingInstall = nil
	}
	u.notifiedTag = rel.TagName
	u.mu.Unlock()

	u.setMenuLabel(dt("发现新版本 "+rel.TagName+"…", "Update Available: "+rel.TagName+"…"), true)
	return u.updateStatus(func(st *updater.UpdateStatus) {
		st.CheckedAt = nowStr
		st.Channel = channel
		applyPluginSourceMeta(st, prov)
		st.State = updater.UpdateStateAvailable
		st.Available = true
		st.LatestVersion = rel.TagName
		st.LatestPrerelease = isPre
		st.ReleaseName = strings.TrimSpace(rel.Name)
		st.ReleaseBody = releaseBody
		st.ReleaseURL = strings.TrimSpace(rel.HTMLURL)
		st.PublishedAt = strings.TrimSpace(rel.PublishedAt)
		st.Releases = releaseNotes
		st.CanSelfUpdate = canSelfUpdate
		st.UnsupportedReason = unsupportedReason
		st.WorkingTopics = nil
		if prov != nil {
			st.Progress = nil
		}
		st.Error = ""
	})
}

func applyPluginSourceMeta(st *updater.UpdateStatus, prov *plugins.ActiveAppUpdateProvider) {
	if prov == nil {
		return
	}
	st.SourceName = prov.EffectiveSourceName()
	st.AuthRequired = false
	st.AuthLabel = prov.EffectiveAuthLabel()
	st.AuthHint = ""
}

func (u *desktopUpdater) showInfoDialog(title, msg string) {
	if u.app == nil {
		return
	}
	dlg := u.app.Dialog.Info().SetTitle(title).SetMessage(msg)
	if u.mainWin != nil && u.mainWin.IsVisible() {
		dlg.AttachToWindow(u.mainWin)
	}
	dlg.Show()
}

func (u *desktopUpdater) showErrorDialog(title, msg string) {
	if u.app == nil {
		return
	}
	dlg := u.app.Dialog.Error().SetTitle(title).SetMessage(msg)
	if u.mainWin != nil && u.mainWin.IsVisible() {
		dlg.AttachToWindow(u.mainWin)
	}
	dlg.Show()
}
