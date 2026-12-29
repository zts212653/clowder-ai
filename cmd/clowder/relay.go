package main

import (
	"context"
	"flag"
	"fmt"
	"io"
	"log"
	"net/http"
	"os"
	"os/signal"
	"path/filepath"
	"strings"
	"syscall"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/relay"
	"github.com/meow-club/clowder-ai-air/internal/server"
)

func runRelayCLI(args []string, out io.Writer) error {
	if len(args) > 0 && args[0] == "telemetry" {
		return runRelayTelemetryCLI(args[1:], out)
	}
	fs := flag.NewFlagSet("relay", flag.ContinueOnError)
	fs.SetOutput(out)
	addr := fs.String("addr", "127.0.0.1:8787", "HTTP listen address (put behind Nginx/Caddy HTTPS)")
	token := fs.String("token", "", "optional relay access token (or env CLOWDER_RELAY_TOKEN)")
	defaultRoomsDir := ""
	if home, err := os.UserHomeDir(); err == nil && strings.TrimSpace(home) != "" {
		defaultRoomsDir = filepath.Join(home, ".clowder-relay", "rooms")
	}
	roomsDir := fs.String("rooms-dir", defaultRoomsDir, "directory for encrypted group room SQLite & blob store (empty to disable)")
	maxFileBytes := fs.Int64("max-file-bytes", 0, "per-file plaintext size cap in bytes for relay room/peer blobs (0 = 20 MiB default, -1 = unlimited; or env CLOWDER_RELAY_MAX_FILE_BYTES)")
	maxTotalBlobBytes := fs.Int64("max-total-blob-bytes", 0, "global encrypted blob disk cap in bytes across all rooms and peer files (0 = 2 GiB default; or env CLOWDER_RELAY_MAX_TOTAL_BLOB_BYTES)")
	maxUploadPerIPDay := fs.Int64("max-upload-bytes-per-ip-day", 0, "per-IP daily relay upload quota in bytes (0 = 200 MiB default, -1 = unlimited; or env CLOWDER_RELAY_MAX_UPLOAD_BYTES_PER_IP_DAY)")
	maxConnsPerIP := fs.Int("max-conns-per-ip", 0, "concurrent WebSocket connections allowed per source IP (0 = 256 default, -1 = unlimited; or env CLOWDER_RELAY_MAX_CONNS_PER_IP); a reverse proxy must pass the real client IP in X-Forwarded-For for this to apply")
	telemetryDir := fs.String("telemetry-dir", "", "directory for anonymous usage telemetry SQLite store (default: sibling 'telemetry' dir beside rooms-dir; 'off' to disable)")
	telemetryToken := fs.String("telemetry-token", "", "optional admin token enabling /relay/telemetry web dashboard (or env CLOWDER_RELAY_TELEMETRY_TOKEN)")
	communityDir := fs.String("community-dir", "", "directory for Cat Social plaza SQLite store (default: sibling 'community' dir beside rooms-dir; 'off' to disable)")
	if err := fs.Parse(args); err != nil {
		return err
	}

	tok := strings.TrimSpace(*token)
	if tok == "" {
		tok = strings.TrimSpace(os.Getenv("CLOWDER_RELAY_TOKEN"))
	}
	rDir := strings.TrimSpace(*roomsDir)
	if envDir := strings.TrimSpace(os.Getenv("CLOWDER_RELAY_ROOMS_DIR")); envDir != "" {
		rDir = envDir
	}
	tDir := strings.TrimSpace(*telemetryDir)
	if tDir == "" {
		tDir = strings.TrimSpace(os.Getenv("CLOWDER_RELAY_TELEMETRY_DIR"))
	}
	if tDir == "" && rDir != "" {
		tDir = filepath.Join(filepath.Dir(rDir), "telemetry")
	}
	cDir := strings.TrimSpace(*communityDir)
	if cDir == "" {
		cDir = strings.TrimSpace(os.Getenv("CLOWDER_RELAY_COMMUNITY_DIR"))
	}
	if cDir == "" && rDir != "" {
		cDir = filepath.Join(filepath.Dir(rDir), "community")
	}

	webFS, err := server.EmbeddedWebFS()
	if err != nil {
		return fmt.Errorf("load embedded web assets: %w", err)
	}
	hub := relay.NewHub(tok, webFS, formatVersionString())
	if rDir != "" {
		var roomOpts relay.RoomStoreOptions
		perFile := *maxFileBytes
		if perFile == 0 {
			if raw := strings.TrimSpace(os.Getenv("CLOWDER_RELAY_MAX_FILE_BYTES")); raw != "" {
				_, _ = fmt.Sscanf(raw, "%d", &perFile)
			}
		}
		if perFile != 0 {
			roomOpts.MaxFileBytes = perFile
		}
		maxBytes := *maxTotalBlobBytes
		if maxBytes <= 0 {
			if raw := strings.TrimSpace(os.Getenv("CLOWDER_RELAY_MAX_TOTAL_BLOB_BYTES")); raw != "" {
				_, _ = fmt.Sscanf(raw, "%d", &maxBytes)
			}
		}
		if maxBytes > 0 {
			roomOpts.MaxTotalBlobBytes = maxBytes
		}
		if err := hub.EnableRooms(rDir, roomOpts); err != nil {
			return fmt.Errorf("enable relay rooms store (%s): %w", rDir, err)
		}
	}
	uploadDay := *maxUploadPerIPDay
	if uploadDay == 0 {
		if raw := strings.TrimSpace(os.Getenv("CLOWDER_RELAY_MAX_UPLOAD_BYTES_PER_IP_DAY")); raw != "" {
			_, _ = fmt.Sscanf(raw, "%d", &uploadDay)
		}
	}
	if uploadDay != 0 {
		hub.SetRoomRateLimits(relay.RoomRateLimitOptions{UploadBytesPerIP: uploadDay})
	}
	connsPerIP := *maxConnsPerIP
	if connsPerIP == 0 {
		if raw := strings.TrimSpace(os.Getenv("CLOWDER_RELAY_MAX_CONNS_PER_IP")); raw != "" {
			_, _ = fmt.Sscanf(raw, "%d", &connsPerIP)
		}
	}
	if connsPerIP != 0 {
		hub.SetMaxConnsPerIP(connsPerIP)
	}
	if tDir != "" && !strings.EqualFold(tDir, "off") && !strings.EqualFold(tDir, "false") && tDir != "0" {
		if err := hub.EnableTelemetry(tDir); err != nil {
			return fmt.Errorf("enable relay telemetry store (%s): %w", tDir, err)
		}
	}
	tTok := strings.TrimSpace(*telemetryToken)
	if tTok == "" {
		tTok = strings.TrimSpace(os.Getenv("CLOWDER_RELAY_TELEMETRY_TOKEN"))
	}
	if tTok != "" {
		hub.SetTelemetryAdminToken(tTok)
	}
	if cDir != "" && !strings.EqualFold(cDir, "off") && !strings.EqualFold(cDir, "false") && cDir != "0" {
		if err := hub.EnableCommunity(cDir); err != nil {
			return fmt.Errorf("enable relay community store (%s): %w", cDir, err)
		}
	}
	defer hub.Close()
	httpSrv := &http.Server{
		Addr:              strings.TrimSpace(*addr),
		Handler:           hub.Handler(),
		ReadHeaderTimeout: 10 * time.Second,
	}

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()

	errCh := make(chan error, 1)
	go func() {
		tokState := "off"
		if tok != "" {
			tokState = "enabled"
		}
		dashState := "off"
		if tTok != "" {
			dashState = "enabled"
		}
		log.Printf("Clowder Relay %s listening on %s (access-token: %s, telemetry-dashboard: %s, E2EE blind mode)", formatVersionString(), httpSrv.Addr, tokState, dashState)
		if err := httpSrv.ListenAndServe(); err != nil && err != http.ErrServerClosed {
			errCh <- err
		}
		close(errCh)
	}()

	select {
	case err := <-errCh:
		return err
	case <-ctx.Done():
		shutCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		_ = httpSrv.Shutdown(shutCtx)
		return nil
	}
}
