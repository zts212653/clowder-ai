package main

import (
	"context"
	"errors"
	"fmt"

	"github.com/meow-club/clowder-ai-air/internal/plugins"
	"github.com/meow-club/clowder-ai-air/internal/server"
	"github.com/meow-club/clowder-ai-air/internal/updater"
)

func formatCLIPluginAuthError(prov plugins.ActiveAppUpdateProvider, authErr *plugins.ErrAppUpdateAuthRequired) error {
	return fmt.Errorf(
		"%s（请在桌面端点击「%s」，或设置对应凭据环境变量后重试）",
		authErr.Error(),
		prov.EffectiveAuthLabel(),
	)
}

func checkCLIPluginUpdate(opts updateOptions, ch updater.ReleaseChannel) (*updater.Release, updater.AssetDownloadFunc, string, error) {
	if opts.Repo != releaseRepo || opts.APIBase != updater.DefaultAPIBase {
		return nil, nil, "", nil
	}
	prov, ok := plugins.LoadActiveAppUpdateProvider(opts.DataPath)
	if !ok {
		return nil, nil, "", nil
	}
	res, err := prov.Check(context.Background(), plugins.AppUpdateCheckRequest{
		CurrentVersion: currentVersion(),
		TargetVersion:  opts.Version,
		Channel:        string(ch),
		RuntimeKind:    "cli",
		GOOS:           opts.GOOS,
		GOARCH:         opts.GOARCH,
	})
	var authErr *plugins.ErrAppUpdateAuthRequired
	if errors.As(err, &authErr) {
		return nil, nil, "", formatCLIPluginAuthError(prov, authErr)
	}
	if err != nil {
		return nil, nil, "", err
	}
	rel := server.ConvertPluginRelease(res.Release)
	if rel == nil || rel.TagName == "" {
		return nil, nil, "", fmt.Errorf("更新源 %s 未返回有效版本信息", prov.EffectiveSourceName())
	}
	baseDL := server.NewPluginAssetDownloader(prov, "cli", opts.GOOS, opts.GOARCH, nil)
	dl := func(r *updater.Release, asset *updater.Asset, destPath string) (string, error) {
		sum, dlErr := baseDL(r, asset, destPath)
		var dlAuthErr *plugins.ErrAppUpdateAuthRequired
		if errors.As(dlErr, &dlAuthErr) {
			return "", formatCLIPluginAuthError(prov, dlAuthErr)
		}
		return sum, dlErr
	}
	return rel, dl, "，更新源：" + prov.EffectiveSourceName(), nil
}
