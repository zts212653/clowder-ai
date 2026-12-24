package server

import (
	"context"
	"errors"
	"fmt"
	goruntime "runtime"
	"strings"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/i18n"
	"github.com/meow-club/clowder-ai-air/internal/plugins"
	"github.com/meow-club/clowder-ai-air/internal/updater"
)

// ConvertPluginRelease converts a plugin app-update release payload into updater.Release.
func ConvertPluginRelease(src *plugins.AppUpdateRelease) *updater.Release {
	if src == nil {
		return nil
	}
	assets := make([]updater.Asset, 0, len(src.Assets))
	for _, a := range src.Assets {
		assets = append(assets, updater.Asset{
			ID:                 strings.TrimSpace(a.ID),
			Name:               strings.TrimSpace(a.Name),
			BrowserDownloadURL: strings.TrimSpace(a.BrowserDownloadURL),
			SHA256:             strings.TrimSpace(a.SHA256),
		})
	}
	return &updater.Release{
		ID:          strings.TrimSpace(src.ID),
		TagName:     strings.TrimSpace(src.TagName),
		Name:        strings.TrimSpace(src.Name),
		HTMLURL:     strings.TrimSpace(src.HTMLURL),
		Body:        strings.TrimSpace(src.Body),
		PublishedAt: strings.TrimSpace(src.PublishedAt),
		Draft:       src.Draft,
		Prerelease:  src.Prerelease,
		Assets:      assets,
	}
}

// ConvertUpdaterReleaseToPlugin converts updater.Release back to plugins.AppUpdateRelease.
func ConvertUpdaterReleaseToPlugin(src *updater.Release) plugins.AppUpdateRelease {
	if src == nil {
		return plugins.AppUpdateRelease{}
	}
	assets := make([]plugins.AppUpdateAsset, 0, len(src.Assets))
	for _, a := range src.Assets {
		assets = append(assets, ConvertUpdaterAssetToPlugin(&a))
	}
	return plugins.AppUpdateRelease{
		ID:          src.ID,
		TagName:     src.TagName,
		Name:        src.Name,
		HTMLURL:     src.HTMLURL,
		Body:        src.Body,
		PublishedAt: src.PublishedAt,
		Draft:       src.Draft,
		Prerelease:  src.Prerelease,
		Assets:      assets,
	}
}

// ConvertUpdaterAssetToPlugin converts updater.Asset back to plugins.AppUpdateAsset.
func ConvertUpdaterAssetToPlugin(src *updater.Asset) plugins.AppUpdateAsset {
	if src == nil {
		return plugins.AppUpdateAsset{}
	}
	return plugins.AppUpdateAsset{
		ID:                 src.ID,
		Name:               src.Name,
		BrowserDownloadURL: src.BrowserDownloadURL,
		SHA256:             src.SHA256,
	}
}

// BuildPluginReleaseNotes constructs release body and history notes from plugin release entries.
func BuildPluginReleaseNotes(rel *updater.Release, history []plugins.AppUpdateRelease) (string, []updater.UpdateReleaseNote) {
	if rel == nil {
		return "", nil
	}
	rels := make([]updater.Release, 0, len(history))
	for i := range history {
		if converted := ConvertPluginRelease(&history[i]); converted != nil && converted.TagName != "" {
			rels = append(rels, *converted)
		}
	}
	if len(rels) == 0 {
		rels = []updater.Release{*rel}
	}
	return strings.TrimSpace(rel.Body), updater.ReleaseNotesFromHistory(rels)
}

// NewPluginAssetDownloader creates a shared updater.AssetDownloadFunc backed by a plugin provider.
// When onAuthRequired is non-nil, an auth-required error triggers one interactive auth capture and retry.
func NewPluginAssetDownloader(
	prov plugins.ActiveAppUpdateProvider,
	runtimeKind, goos, goarch string,
	onAuthRequired func(ctx context.Context, prov plugins.ActiveAppUpdateProvider) (*plugins.AppUpdateAuthSession, error),
) updater.AssetDownloadFunc {
	return func(rel *updater.Release, asset *updater.Asset, destPath string) (string, error) {
		ctx, cancel := context.WithTimeout(context.Background(), 10*time.Minute)
		defer cancel()
		req := plugins.AppUpdateDownloadRequest{
			Release:     ConvertUpdaterReleaseToPlugin(rel),
			Asset:       ConvertUpdaterAssetToPlugin(asset),
			DestPath:    destPath,
			RuntimeKind: runtimeKind,
			GOOS:        goos,
			GOARCH:      goarch,
		}
		res, err := prov.Download(ctx, req)
		var authErr *plugins.ErrAppUpdateAuthRequired
		if onAuthRequired != nil && errors.As(err, &authErr) {
			sess, capErr := onAuthRequired(ctx, prov)
			if capErr != nil {
				if errors.Is(capErr, plugins.ErrAppUpdateAuthCancelled) {
					_ = prov.ClearAuthSession()
					return "", authErr
				}
				return "", capErr
			}
			if saveErr := prov.SaveAuthSession(sess); saveErr != nil {
				return "", saveErr
			}
			res, err = prov.Download(ctx, req)
		}
		if errors.As(err, &authErr) {
			_ = prov.ClearAuthSession()
		}
		if err != nil {
			return "", err
		}
		return res.SHA256, nil
	}
}

func (s *Server) checkWithPluginProvider(
	ctx context.Context,
	mgr *serverUpdateManager,
	prov plugins.ActiveAppUpdateProvider,
	curVer string,
	channel updater.ReleaseChannel,
) updater.UpdateStatus {
	res, err := prov.Check(ctx, plugins.AppUpdateCheckRequest{
		CurrentVersion: curVer,
		Channel:        string(channel),
		RuntimeKind:    "server",
		GOOS:           goruntime.GOOS,
		GOARCH:         goruntime.GOARCH,
	})
	nowStr := time.Now().UTC().Format(time.RFC3339)
	var authErr *plugins.ErrAppUpdateAuthRequired
	if errors.As(err, &authErr) {
		return s.recordUpdateCheckAuthRequired(mgr, prov, channel, nowStr, authErr.Error())
	}
	if err != nil {
		return s.recordUpdateCheckError(mgr, nowStr, err)
	}
	rel := ConvertPluginRelease(res.Release)
	if rel == nil || rel.TagName == "" {
		return s.recordUpdateCheckError(mgr, nowStr, fmt.Errorf("更新源 %s 未返回有效版本信息", prov.EffectiveSourceName()))
	}
	loc := s.store.GetResolvedLocale(ctx)
	return s.recordPluginUpdateCheckSuccess(mgr, prov, loc, curVer, channel, nowStr, rel, res.Releases)
}

func (s *Server) recordUpdateCheckAuthRequired(
	mgr *serverUpdateManager,
	prov plugins.ActiveAppUpdateProvider,
	channel updater.ReleaseChannel,
	nowStr, hint string,
) updater.UpdateStatus {
	mgr.mu.Lock()
	mgr.status.CheckedAt = nowStr
	mgr.status.Channel = channel
	mgr.status.SourceName = prov.EffectiveSourceName()
	mgr.status.State = updater.UpdateStateAuthRequired
	mgr.status.AuthRequired = true
	mgr.status.AuthLabel = prov.EffectiveAuthLabel()
	mgr.status.AuthHint = strings.TrimSpace(hint)
	mgr.status.Available = false
	mgr.status.ReleaseURL = strings.TrimSpace(prov.Spec.ReleaseURL)
	mgr.status.Progress = nil
	mgr.status.Error = ""
	snap := copyUpdateStatus(mgr.status)
	mgr.mu.Unlock()
	s.publishUpdateState(snap)
	return snap
}

func (s *Server) recordUpdateDownloadAuthRequired(
	mgr *serverUpdateManager,
	prov plugins.ActiveAppUpdateProvider,
	hint string,
) updater.UpdateStatus {
	mgr.mu.Lock()
	mgr.status.SourceName = prov.EffectiveSourceName()
	mgr.status.State = updater.UpdateStateAuthRequired
	mgr.status.AuthRequired = true
	mgr.status.AuthLabel = prov.EffectiveAuthLabel()
	mgr.status.AuthHint = strings.TrimSpace(hint)
	if mgr.status.ReleaseURL == "" {
		mgr.status.ReleaseURL = strings.TrimSpace(prov.Spec.ReleaseURL)
	}
	mgr.status.Progress = nil
	mgr.status.Error = ""
	snap := copyUpdateStatus(mgr.status)
	mgr.mu.Unlock()
	s.publishUpdateState(snap)
	return snap
}

func (s *Server) recordPluginUpdateCheckSuccess(
	mgr *serverUpdateManager,
	prov plugins.ActiveAppUpdateProvider,
	loc i18n.Locale,
	curVer string,
	channel updater.ReleaseChannel,
	nowStr string,
	rel *updater.Release,
	history []plugins.AppUpdateRelease,
) updater.UpdateStatus {
	releaseBody, releaseNotes := BuildPluginReleaseNotes(rel, history)
	return s.applyUpdateCheckSuccess(mgr, &prov, loc, curVer, channel, nowStr, rel, releaseBody, releaseNotes, false)
}
