package main

import (
	"encoding/xml"
	"flag"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/procutil"
)

const (
	darwinLaunchAgentLabel = "com.clowder-ai.server"
	linuxSystemdUnitName   = "clowder.service"
)

type installedOSService struct {
	Manager  string // "launchd" or "systemd"
	FilePath string
	ExePath  string
	Addr     string
	DataPath string
}

func runServiceCLI(args []string, defaultDB string, out io.Writer) error {
	const usage = "usage: clowder service <install|uninstall|status> [flags]"
	if len(args) == 0 || isHelpFlag(args[0]) || args[0] == "help" {
		fmt.Fprintln(out, usage)
		return nil
	}
	sub := args[0]
	rest := args[1:]
	switch sub {
	case "install":
		fs := flag.NewFlagSet("service install", flag.ContinueOnError)
		fs.SetOutput(out)
		addr := fs.String("addr", defaultListenAddr, "HTTP listen address")
		dataPath := fs.String("data", defaultDB, "SQLite database path")
		if err := fs.Parse(rest); err != nil {
			return err
		}
		absData, err := filepath.Abs(*dataPath)
		if err != nil {
			return err
		}
		return installOSService(*addr, absData, out)
	case "uninstall":
		fs := flag.NewFlagSet("service uninstall", flag.ContinueOnError)
		fs.SetOutput(out)
		if err := fs.Parse(rest); err != nil {
			return err
		}
		return uninstallOSService(out)
	case "status":
		fs := flag.NewFlagSet("service status", flag.ContinueOnError)
		fs.SetOutput(out)
		if err := fs.Parse(rest); err != nil {
			return err
		}
		if svc, ok := detectInstalledOSService(); ok {
			fmt.Fprintf(out, "开机自启服务已安装（%s）\n配置：%s\n程序：%s\n地址：%s\n数据：%s\n",
				svc.Manager, svc.FilePath, svc.ExePath, svc.Addr, svc.DataPath)
		} else {
			fmt.Fprintln(out, "尚未安装开机自启服务（可用 clowder service install 安装）")
		}
		return nil
	default:
		return fmt.Errorf("unknown service command %q (expected install, uninstall, or status)", sub)
	}
}

func serviceConfigPath() (manager, path string, err error) {
	home := procutil.HostHomeDir()
	if home == "" {
		return "", "", fmt.Errorf("failed to resolve user home directory")
	}
	switch runtime.GOOS {
	case "darwin":
		return "launchd", filepath.Join(home, "Library", "LaunchAgents", darwinLaunchAgentLabel+".plist"), nil
	case "linux":
		return "systemd", filepath.Join(home, ".config", "systemd", "user", linuxSystemdUnitName), nil
	default:
		return "", "", fmt.Errorf("OS autostart service is not supported on %s", runtime.GOOS)
	}
}

func detectInstalledOSService() (installedOSService, bool) {
	manager, path, err := serviceConfigPath()
	if err != nil {
		return installedOSService{}, false
	}
	b, err := os.ReadFile(path)
	if err != nil {
		return installedOSService{}, false
	}
	svc := installedOSService{
		Manager:  manager,
		FilePath: path,
		Addr:     defaultListenAddr,
	}
	parseServiceConfig(manager, string(b), &svc)
	return svc, true
}

func parseServiceConfig(manager, content string, svc *installedOSService) {
	switch manager {
	case "launchd":
		// Extract <string> elements inside ProgramArguments.
		lines := strings.Split(content, "\n")
		var args []string
		inArgs := false
		for _, line := range lines {
			trimmed := strings.TrimSpace(line)
			if strings.Contains(trimmed, "<key>ProgramArguments</key>") {
				inArgs = true
				continue
			}
			if inArgs && strings.Contains(trimmed, "</array>") {
				break
			}
			if inArgs && strings.HasPrefix(trimmed, "<string>") && strings.HasSuffix(trimmed, "</string>") {
				val := strings.TrimSuffix(strings.TrimPrefix(trimmed, "<string>"), "</string>")
				args = append(args, val)
			}
		}
		extractServeArgs(args, svc)
	case "systemd":
		for _, line := range strings.Split(content, "\n") {
			trimmed := strings.TrimSpace(line)
			if strings.HasPrefix(trimmed, "ExecStart=") {
				raw := strings.TrimPrefix(trimmed, "ExecStart=")
				extractServeArgs(splitSimpleArgs(raw), svc)
				break
			}
		}
	}
}

func extractServeArgs(args []string, svc *installedOSService) {
	if len(args) > 0 {
		svc.ExePath = args[0]
	}
	for i := 0; i < len(args)-1; i++ {
		switch args[i] {
		case "--addr":
			svc.Addr = args[i+1]
		case "--data":
			svc.DataPath = args[i+1]
		}
	}
}

func splitSimpleArgs(raw string) []string {
	var out []string
	var cur strings.Builder
	inQuote := false
	for i := 0; i < len(raw); i++ {
		ch := raw[i]
		switch {
		case ch == '"':
			inQuote = !inQuote
		case ch == ' ' && !inQuote:
			if cur.Len() > 0 {
				out = append(out, cur.String())
				cur.Reset()
			}
		default:
			cur.WriteByte(ch)
		}
	}
	if cur.Len() > 0 {
		out = append(out, cur.String())
	}
	return out
}

func effectiveServicePATH() string {
	cur := strings.TrimSpace(os.Getenv("PATH"))
	defaults := []string{"/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin", "/usr/sbin", "/sbin"}
	if home := procutil.HostHomeDir(); home != "" {
		defaults = append([]string{filepath.Join(home, ".local", "bin")}, defaults...)
	}
	if cur == "" {
		return strings.Join(defaults, ":")
	}
	seen := map[string]bool{}
	var parts []string
	for _, p := range strings.Split(cur, ":") {
		if p != "" && !seen[p] {
			seen[p] = true
			parts = append(parts, p)
		}
	}
	for _, p := range defaults {
		if !seen[p] {
			seen[p] = true
			parts = append(parts, p)
		}
	}
	return strings.Join(parts, ":")
}

func xmlEscape(s string) string {
	var b strings.Builder
	_ = xml.EscapeText(&b, []byte(s))
	return b.String()
}

func renderLaunchdPlist(exePath, addr, dataPath, logPath, pathEnv string) string {
	return fmt.Sprintf(`<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>%s</string>
  <key>ProgramArguments</key>
  <array>
    <string>%s</string>
    <string>serve</string>
    <string>--addr</string>
    <string>%s</string>
    <string>--data</string>
    <string>%s</string>
  </array>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <dict>
    <key>SuccessfulExit</key>
    <false/>
  </dict>
  <key>StandardOutPath</key>
  <string>%s</string>
  <key>StandardErrorPath</key>
  <string>%s</string>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key>
    <string>%s</string>
  </dict>
</dict>
</plist>
`,
		xmlEscape(darwinLaunchAgentLabel),
		xmlEscape(exePath),
		xmlEscape(addr),
		xmlEscape(dataPath),
		xmlEscape(logPath),
		xmlEscape(logPath),
		xmlEscape(pathEnv),
	)
}

func renderSystemdUnit(exePath, addr, dataPath, pathEnv string) string {
	return fmt.Sprintf(`[Unit]
Description=Clowder AI Local Collaboration Server
After=network.target

[Service]
Type=simple
ExecStart="%s" serve --addr "%s" --data "%s"
Restart=on-failure
RestartSec=2
Environment="PATH=%s"

[Install]
WantedBy=default.target
`, exePath, addr, dataPath, pathEnv)
}

func installOSService(addr, absData string, out io.Writer) error {
	manager, cfgPath, err := serviceConfigPath()
	if err != nil {
		return err
	}
	exe, err := resolveExecutablePath()
	if err != nil {
		return err
	}
	logPath := serverLogPath(absData)
	if err := os.MkdirAll(filepath.Dir(logPath), 0o755); err != nil {
		return err
	}
	if err := os.MkdirAll(filepath.Dir(cfgPath), 0o755); err != nil {
		return err
	}

	// Stop any standalone PID-managed instance first so the port is free.
	_, _, _ = stopRunningServer(absData, false, nil)

	pathEnv := effectiveServicePATH()
	var content string
	switch manager {
	case "launchd":
		content = renderLaunchdPlist(exe, addr, absData, logPath, pathEnv)
	case "systemd":
		content = renderSystemdUnit(exe, addr, absData, pathEnv)
	}
	if err := os.WriteFile(cfgPath, []byte(content), 0o644); err != nil {
		return fmt.Errorf("write service config: %w", err)
	}

	svc := installedOSService{
		Manager:  manager,
		FilePath: cfgPath,
		ExePath:  exe,
		Addr:     addr,
		DataPath: absData,
	}
	switch manager {
	case "launchd":
		domain := "gui/" + strconv.Itoa(os.Getuid())
		_ = exec.Command("launchctl", "bootout", domain, cfgPath).Run()
		if outBytes, err := exec.Command("launchctl", "bootstrap", domain, cfgPath).CombinedOutput(); err != nil {
			return fmt.Errorf("launchctl bootstrap: %v (%s)", err, strings.TrimSpace(string(outBytes)))
		}
		_ = exec.Command("launchctl", "kickstart", "-k", domain+"/"+darwinLaunchAgentLabel).Run()
	case "systemd":
		if outBytes, err := exec.Command("systemctl", "--user", "daemon-reload").CombinedOutput(); err != nil {
			return fmt.Errorf("systemctl daemon-reload: %v (%s)", err, strings.TrimSpace(string(outBytes)))
		}
		if outBytes, err := exec.Command("systemctl", "--user", "enable", "--now", linuxSystemdUnitName).CombinedOutput(); err != nil {
			return fmt.Errorf("systemctl enable: %v (%s)", err, strings.TrimSpace(string(outBytes)))
		}
	}

	if _, ok := waitForHealthy(addr, 8*time.Second); !ok {
		return fmt.Errorf("开机自启服务已写入 %s，但健康检查超时，请查看日志：%s", cfgPath, logPath)
	}
	fmt.Fprintf(out, "已安装并启动开机自启服务（%s）：%s\n", svc.Manager, normalizeLoopbackURL(addr))
	fmt.Fprintf(out, "配置：%s\n日志：%s\n", cfgPath, logPath)
	return nil
}

func uninstallOSService(out io.Writer) error {
	svc, ok := detectInstalledOSService()
	if !ok {
		fmt.Fprintln(out, "未检测到已安装的开机自启服务")
		return nil
	}
	switch svc.Manager {
	case "launchd":
		domain := "gui/" + strconv.Itoa(os.Getuid())
		_ = exec.Command("launchctl", "bootout", domain, svc.FilePath).Run()
	case "systemd":
		_ = exec.Command("systemctl", "--user", "disable", "--now", linuxSystemdUnitName).Run()
	}
	if err := procutil.Remove(svc.FilePath); err != nil && !os.IsNotExist(err) {
		return err
	}
	if svc.Manager == "systemd" {
		_ = exec.Command("systemctl", "--user", "daemon-reload").Run()
	}
	fmt.Fprintf(out, "已卸载开机自启服务（%s）\n", svc.Manager)
	return nil
}

func startOSService(svc installedOSService, out io.Writer) error {
	switch svc.Manager {
	case "launchd":
		domain := "gui/" + strconv.Itoa(os.Getuid())
		_ = exec.Command("launchctl", "bootstrap", domain, svc.FilePath).Run()
		if outBytes, err := exec.Command("launchctl", "kickstart", "-k", domain+"/"+darwinLaunchAgentLabel).CombinedOutput(); err != nil {
			return fmt.Errorf("launchctl kickstart: %v (%s)", err, strings.TrimSpace(string(outBytes)))
		}
	case "systemd":
		if outBytes, err := exec.Command("systemctl", "--user", "start", linuxSystemdUnitName).CombinedOutput(); err != nil {
			return fmt.Errorf("systemctl start: %v (%s)", err, strings.TrimSpace(string(outBytes)))
		}
	}
	if _, ok := waitForHealthy(svc.Addr, 8*time.Second); !ok {
		return fmt.Errorf("服务启动超时，请查看日志：%s", serverLogPath(svc.DataPath))
	}
	fmt.Fprintf(out, "已通过 %s 启动 Clowder AI (%s)\n", svc.Manager, normalizeLoopbackURL(svc.Addr))
	return nil
}

func stopOSService(svc installedOSService, out io.Writer) error {
	switch svc.Manager {
	case "launchd":
		domain := "gui/" + strconv.Itoa(os.Getuid())
		_ = exec.Command("launchctl", "bootout", domain, svc.FilePath).Run()
	case "systemd":
		if outBytes, err := exec.Command("systemctl", "--user", "stop", linuxSystemdUnitName).CombinedOutput(); err != nil {
			return fmt.Errorf("systemctl stop: %v (%s)", err, strings.TrimSpace(string(outBytes)))
		}
	}
	if svc.DataPath != "" {
		_ = procutil.Remove(serverStatePath(svc.DataPath))
	}
	fmt.Fprintf(out, "已停止 Clowder AI（%s）\n", svc.Manager)
	return nil
}

func restartOSService(svc installedOSService, targetAddr string, out io.Writer) error {
	switch svc.Manager {
	case "launchd":
		domain := "gui/" + strconv.Itoa(os.Getuid())
		if outBytes, err := exec.Command("launchctl", "kickstart", "-k", domain+"/"+darwinLaunchAgentLabel).CombinedOutput(); err != nil {
			// If service was booted out earlier, bootstrap it back in.
			if bOut, bErr := exec.Command("launchctl", "bootstrap", domain, svc.FilePath).CombinedOutput(); bErr != nil {
				return fmt.Errorf("launchctl restart: %v (%s / %s)", err, strings.TrimSpace(string(outBytes)), strings.TrimSpace(string(bOut)))
			}
		}
	case "systemd":
		if outBytes, err := exec.Command("systemctl", "--user", "restart", linuxSystemdUnitName).CombinedOutput(); err != nil {
			return fmt.Errorf("systemctl restart: %v (%s)", err, strings.TrimSpace(string(outBytes)))
		}
	}
	if _, ok := waitForHealthy(targetAddr, 8*time.Second); !ok {
		return fmt.Errorf("服务重启超时，请查看日志：%s", serverLogPath(svc.DataPath))
	}
	fmt.Fprintf(out, "已通过 %s 重启 Clowder AI (%s)\n", svc.Manager, normalizeLoopbackURL(targetAddr))
	return nil
}
