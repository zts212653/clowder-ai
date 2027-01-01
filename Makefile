.PHONY: test test-fmt test-web test-windows-compile test-windows test-windows-changed build build-web install run dev desktop-macos install-desktop-macos desktop-windows desktop-windows-binaries desktop-linux android-sync-web android-test android-apk android-install release-local verify-release deploy-relay telemetry health-check health-hotspots health-ratchet health-setup-merge health-report bench bench-compare bench-runtime bench-web bench-web-compare bench-record

VERSION ?= $(shell git describe --tags --always --dirty 2>/dev/null || echo dev)
APP_VERSION ?= $(shell echo "$(VERSION)" | grep -Eo '^[vV]?[0-9]+\.[0-9]+\.[0-9]+' | sed 's/^[vV]//' | grep . || echo 2.0.0)
COMMIT  ?= $(shell git rev-parse --short HEAD 2>/dev/null || echo none)
DATE    ?= $(shell date -u +%Y-%m-%dT%H:%M:%SZ)
LDFLAGS := -s -w -X main.version=$(VERSION) -X main.commit=$(COMMIT) -X main.buildDate=$(DATE)
INSTALL_DIR ?= $(HOME)/.local/bin
WAILS3  ?= $(or $(shell command -v wails3 2>/dev/null),$(wildcard $(shell go env GOPATH)/bin/wails3),go run github.com/wailsapp/wails/v3/cmd/wails3@v3.1.0)
SKIP_WEB_BUILD ?= 0
TEST_BUDGET_ENFORCE ?= 1
WEB_BUILD_DEP := $(if $(filter 1 true yes,$(SKIP_WEB_BUILD)),,build-web)
HOST_ARCH := $(shell go env GOARCH)
MAC_ARCH ?= $(HOST_ARCH)
MAC_CLANG_ARCH := $(if $(filter amd64,$(MAC_ARCH)),x86_64,$(MAC_ARCH))
CODESIGN_IDENTITY ?= $(CLOWDER_CODESIGN_IDENTITY)
WIN_ARCH ?= amd64
LINUX_ARCH ?= amd64

test: health-check test-fmt test-web test-windows-compile
	bash scripts/test-build.sh
	node --test internal/runtime/dsh-turn-bridge.test.mjs scripts/bench/contract.test.mjs scripts/gen-changelog.test.mjs scripts/health/health_scripts.test.mjs scripts/release-local.test.mjs scripts/test-windows.test.mjs scripts/rsi/render_report.test.mjs scripts/test-budget.test.mjs
	node --test scripts/verify-public-release.test.mjs
	go vet ./cmd/clowder ./internal/...
	@prebuilt="$${CLOWDER_TEST_PREBUILT_BIN:-}"; \
	tmp=""; \
	cleanup() { if [ -n "$$tmp" ]; then rm -rf "$$tmp"; fi; }; \
	trap cleanup EXIT; \
	trap 'cleanup; exit 130' INT; \
	trap 'cleanup; exit 143' TERM; \
	if [ -z "$$prebuilt" ] || [ ! -f "$$prebuilt" ]; then \
		base="$${TMPDIR:-/tmp}"; \
		tmp=$$(mktemp -d "$${base%/}/clowder-testbin.XXXXXX") || exit 1; \
		prebuilt="$$tmp/clowder-testbin$$(go env GOEXE)"; \
		go build -tags testversion -trimpath -o "$$prebuilt" ./cmd/clowder || exit 1; \
	fi; \
	CLOWDER_TEST_PREBUILT_BIN="$$prebuilt" node scripts/test-budget.mjs go --profile local $(if $(filter 1 true yes,$(TEST_BUDGET_ENFORCE)),--enforce) -- -trimpath -race -parallel 4 ./...

test-fmt:
	@unformatted=$$(gofmt -l *.go ./cmd ./internal ./scripts); \
	if [ -n "$$unformatted" ]; then \
		echo "[gofmt] FAIL · 以下 Go 文件未通过 gofmt 检查，请运行 gofmt -w *.go ./cmd ./internal ./scripts："; \
		printf '  %s\n' $$unformatted; \
		exit 1; \
	fi
	@echo "[gofmt] PASS"

test-web:
	cd web && pnpm lint && node ../scripts/test-budget.mjs web --profile local $(if $(filter 1 true yes,$(TEST_BUDGET_ENFORCE)),--enforce) -- tests/*.test.ts && pnpm build

test-windows-compile:
	CGO_ENABLED=0 GOOS=windows GOARCH=amd64 go build -trimpath ./cmd/clowder ./cmd/clowder-desktop ./internal/...

# Run native Windows `go test` (and optional build) on a remote Windows host via SSH.
# Usage: make test-windows [PKGS="./internal/applog"] [FLAGS="-v -count=1"] [WIN_TEST_HOST=...] [WIN_TEST_JUMP=...]
test-windows:
	bash scripts/test-windows.sh $(FLAGS) $(PKGS)

# Run targeted native Windows `go test` only for Go packages changed relative to BASE (default: main),
# including uncommitted and untracked changes. Skips cleanly when no Go packages changed.
# Usage: make test-windows-changed [BASE=main] [FLAGS="-v -count=1"] [WIN_TEST_HOST=...] [WIN_TEST_JUMP=...]
test-windows-changed:
	bash scripts/test-windows.sh --changed $(if $(BASE),--base "$(BASE)") $(FLAGS)

build-web:
	cd web && pnpm install && pnpm build
	node scripts/sync-webdist.mjs

# Never truncate a live executable (macOS can kill subsequent launches).
# The producer writes $$tmp beside the target, so mv only renames a complete file.
define atomic
(target="$(1)"; stage=$$(mktemp -d "$$target.XXXXXX") || exit 1; \
 trap 'rm -rf "$$stage"' EXIT; \
 tmp="$$stage/$${target##*/}"; \
 $(2) && mv -f "$$tmp" "$$target")
endef

build: build-web
	mkdir -p bin
	$(call atomic,bin/clowder,go build -trimpath -ldflags "$(LDFLAGS)" -o "$$tmp" ./cmd/clowder)

install: build
	mkdir -p "$(INSTALL_DIR)"
	$(call atomic,$(INSTALL_DIR)/clowder,install -m 0755 bin/clowder "$$tmp")
	@echo "Installed $(VERSION) to $(INSTALL_DIR)/clowder"

run:
	go run ./cmd/clowder

MAC_APP := bin/dmg-stage/Clowder AI.app
MAC_DESKTOP := $(MAC_APP)/Contents/MacOS/clowder-desktop
MAC_CLI := $(MAC_APP)/Contents/Resources/bin/clowder

desktop-macos: $(WEB_BUILD_DEP)
	@test -f internal/server/webdist/index.html || (echo "missing internal/server/webdist/index.html (run build-web first)" >&2; exit 1)
	rm -rf "bin/dmg-stage"
	mkdir -p "$(MAC_APP)/Contents/MacOS" "$(MAC_APP)/Contents/Resources/bin"
	MACOSX_DEPLOYMENT_TARGET=13.0 CGO_ENABLED=1 GOOS=darwin GOARCH=$(MAC_ARCH) \
		CGO_CFLAGS="-mmacosx-version-min=13.0 -arch $(MAC_CLANG_ARCH)" \
		CGO_LDFLAGS="-mmacosx-version-min=13.0 -arch $(MAC_CLANG_ARCH)" \
		go build -tags production -trimpath -ldflags "$(LDFLAGS)" -o "$(MAC_DESKTOP)" ./cmd/clowder-desktop
ifneq ($(PREBUILT_CLI),)
	cp "$(PREBUILT_CLI)" "$(MAC_CLI)"
else
	CGO_ENABLED=0 GOOS=darwin GOARCH=$(MAC_ARCH) go build -trimpath -ldflags "$(LDFLAGS)" -o "$(MAC_CLI)" ./cmd/clowder
	$(call atomic,bin/clowder,install -m 0755 "$(MAC_CLI)" "$$tmp")
	$(call atomic,bin/clowder-desktop,install -m 0755 "$(MAC_DESKTOP)" "$$tmp")
endif
	sed 's/__VERSION__/$(APP_VERSION)/g' build/desktop/darwin/Info.plist > "$(MAC_APP)/Contents/Info.plist"
	cp build/desktop/darwin/icons.icns "$(MAC_APP)/Contents/Resources/icons.icns"
	chmod 0755 "$(MAC_DESKTOP)" "$(MAC_CLI)"
	xattr -cr "$(MAC_APP)"
	@SIGN_ID="$(CODESIGN_IDENTITY)"; \
	if [ -z "$$SIGN_ID" ]; then \
		SIGN_ID=$$(security find-identity -p codesigning 2>/dev/null | awk '/Valid identities only/{exit} /"Clowder AI Local"/{if ($$0 !~ /EXPIRED|REVOKED|NOT_VALID_YET/) {if ($$0 !~ /\(CSSMERR_/) {best=$$2; exit} if (!fb) fb=$$2}} END{print (best ? best : fb)}'); \
	fi; \
	if [ -z "$$SIGN_ID" ]; then SIGN_ID="-"; fi; \
	echo "Signing $(MAC_APP) with identity: $$SIGN_ID"; \
	codesign --force --sign "$$SIGN_ID" --identifier "com.clowder-ai.cli" "$(MAC_CLI)" && \
	codesign --force --sign "$$SIGN_ID" "$(MAC_APP)"
	ln -s /Applications "bin/dmg-stage/Applications"
	hdiutil create -volname "Clowder AI" -srcfolder "bin/dmg-stage" -ov -format UDZO "bin/Clowder-AI-darwin-$(MAC_ARCH).dmg"
	rm -rf "bin/Clowder AI.app"
	mv "$(MAC_APP)" "bin/Clowder AI.app"
	rm -rf "bin/dmg-stage"
	@echo "Built bin/Clowder AI.app and bin/Clowder-AI-darwin-$(MAC_ARCH).dmg"

install-desktop-macos: desktop-macos
	rm -rf "/Applications/.Clowder AI.app.new"
	cp -R "bin/Clowder AI.app" "/Applications/.Clowder AI.app.new"
	xattr -cr "/Applications/.Clowder AI.app.new"
	rm -rf "/Applications/Clowder AI.app"
	mv "/Applications/.Clowder AI.app.new" "/Applications/Clowder AI.app"
	@echo "Installed /Applications/Clowder AI.app"

desktop-windows-binaries: $(WEB_BUILD_DEP)
	@test -f internal/server/webdist/index.html || (echo "missing internal/server/webdist/index.html (run build-web first)" >&2; exit 1)
	mkdir -p "bin/windows-$(WIN_ARCH)"
	$(WAILS3) generate syso -arch $(WIN_ARCH) \
		-icon build/desktop/windows/icon.ico \
		-manifest build/desktop/windows/wails.exe.manifest \
		-info build/desktop/windows/info.json \
		-out "cmd/clowder-desktop/rsrc_windows_$(WIN_ARCH).syso"
	$(call atomic,bin/windows-$(WIN_ARCH)/clowder-desktop.exe,CGO_ENABLED=0 GOOS=windows GOARCH=$(WIN_ARCH) \
		go build -tags production -trimpath -ldflags "$(LDFLAGS) -H windowsgui" -o "$$tmp" ./cmd/clowder-desktop); \
		status=$$?; rm -f "cmd/clowder-desktop/rsrc_windows_$(WIN_ARCH).syso"; exit $$status
ifneq ($(PREBUILT_CLI),)
	$(call atomic,bin/windows-$(WIN_ARCH)/clowder.exe,install -m 0755 "$(PREBUILT_CLI)" "$$tmp")
else
	$(call atomic,bin/windows-$(WIN_ARCH)/clowder.exe,CGO_ENABLED=0 GOOS=windows GOARCH=$(WIN_ARCH) \
		go build -trimpath -ldflags "$(LDFLAGS)" -o "$$tmp" ./cmd/clowder)
endif

desktop-windows: desktop-windows-binaries
	@(cd "bin/windows-$(WIN_ARCH)" && \
		if command -v zip >/dev/null 2>&1; then \
			zip -q "../Clowder-AI-windows-$(WIN_ARCH).zip" clowder-desktop.exe clowder.exe; \
		elif command -v 7z >/dev/null 2>&1; then \
			7z a -tzip -bso0 "../Clowder-AI-windows-$(WIN_ARCH).zip" clowder-desktop.exe clowder.exe; \
		else \
			powershell.exe -NoProfile -Command "Compress-Archive -Path 'clowder-desktop.exe','clowder.exe' -DestinationPath '../Clowder-AI-windows-$(WIN_ARCH).zip' -Force"; \
		fi)
	@MAKENSIS_BIN="$$(command -v makensis 2>/dev/null || true)"; \
	if [ -z "$$MAKENSIS_BIN" ] && [ -x "/c/Program Files (x86)/NSIS/makensis.exe" ]; then \
		MAKENSIS_BIN="/c/Program Files (x86)/NSIS/makensis.exe"; \
	fi; \
	if [ -z "$$MAKENSIS_BIN" ] && [ -n "$${LOCALAPPDATA:-}" ] && [ -x "$${LOCALAPPDATA}/Programs/NSIS/makensis.exe" ]; then \
		MAKENSIS_BIN="$${LOCALAPPDATA}/Programs/NSIS/makensis.exe"; \
	fi; \
	if [ -n "$$MAKENSIS_BIN" ]; then \
		SKIP_WV2=""; \
		if [ ! -f build/desktop/windows/nsis/MicrosoftEdgeWebview2Setup.exe ]; then SKIP_WV2="-DWAILS_SKIP_WEBVIEW2"; fi; \
		BUNDLED_ARG=""; \
		if [ -n "$(BUNDLED_PLUGINS_DIR)" ]; then BUNDLED_ARG="-DARG_BUNDLED_PLUGINS_DIR=$(BUNDLED_PLUGINS_DIR)"; fi; \
		ARCH_UPPER=$$(echo "$(WIN_ARCH)" | tr 'a-z' 'A-Z'); \
		case "$$(uname -s 2>/dev/null || echo Windows)" in \
			MINGW*|MSYS*|CYGWIN*|Windows*) \
				ROOT_DIR=$$(cygpath -w "$$(pwd)" 2>/dev/null || pwd -W 2>/dev/null | tr '/' '\\' || pwd); \
				SEP="\\";; \
			*) \
				ROOT_DIR="$$(pwd)"; \
				SEP="/";; \
		esac; \
		NSIS_ENV=""; \
		case "$${LC_ALL:-$${LC_CTYPE:-$${LANG:-}}}" in \
			*[Uu][Tt][Ff]-8*|*[Uu][Tt][Ff]8*) ;; \
			*) \
				for loc in C.UTF-8 en_US.UTF-8 UTF-8; do \
					if locale -a 2>/dev/null | grep -qx "$$loc"; then \
						NSIS_ENV="LC_ALL=$$loc LANG=$$loc"; \
						break; \
					fi; \
				done ;; \
		esac; \
		$(call atomic,bin/Clowder-AI-windows-$(WIN_ARCH)-installer.exe,env $$NSIS_ENV "$$MAKENSIS_BIN" -INPUTCHARSET UTF8 $$SKIP_WV2 $$BUNDLED_ARG \
			-DINFO_PRODUCTVERSION="$(APP_VERSION)" \
			-DARG_WAILS_$${ARCH_UPPER}_BINARY="$${ROOT_DIR}$${SEP}bin$${SEP}windows-$(WIN_ARCH)$${SEP}clowder-desktop.exe" \
			-DARG_CLI_BINARY="$${ROOT_DIR}$${SEP}bin$${SEP}windows-$(WIN_ARCH)$${SEP}clowder.exe" \
			-DARG_OUTFILE="$${ROOT_DIR}$${SEP}bin$${SEP}$${stage##*/}$${SEP}$${tmp##*/}" \
			build/desktop/windows/nsis/project.nsi) && \
		echo "Built bin/Clowder-AI-windows-$(WIN_ARCH)-installer.exe"; \
	else \
		echo "Built bin/Clowder-AI-windows-$(WIN_ARCH).zip (install makensis to also generate NSIS installer .exe)"; \
	fi

desktop-linux: $(WEB_BUILD_DEP)
	@test -f internal/server/webdist/index.html || (echo "missing internal/server/webdist/index.html (run build-web first)" >&2; exit 1)
	mkdir -p bin/linux
	@if [ "$$(go env GOOS)" = "linux" ] && [ "$$(go env GOARCH)" = "$(LINUX_ARCH)" ]; then \
		$(call atomic,bin/linux/clowder-desktop,go build -tags production -trimpath -ldflags "$(LDFLAGS)" -o "$$tmp" ./cmd/clowder-desktop); \
	else \
		$(call atomic,bin/linux/clowder-desktop,CGO_ENABLED=0 GOOS=linux GOARCH=$(LINUX_ARCH) \
			go build -tags "production purego" -trimpath -ldflags "$(LDFLAGS)" -o "$$tmp" ./cmd/clowder-desktop); \
	fi
	$(call atomic,bin/linux/clowder,CGO_ENABLED=0 GOOS=linux GOARCH=$(LINUX_ARCH) \
		go build -trimpath -ldflags "$(LDFLAGS)" -o "$$tmp" ./cmd/clowder)
	sed -e 's/__ARCH__/$(LINUX_ARCH)/g' -e 's/__VERSION__/$(APP_VERSION)/g' build/desktop/linux/nfpm/nfpm.yaml > bin/linux/nfpm.yaml
	tar -C bin/linux -czf "bin/Clowder-AI-linux-$(LINUX_ARCH).tar.gz" clowder-desktop clowder
	$(WAILS3) tool package -format deb -name "Clowder-AI-linux-$(LINUX_ARCH)" -config bin/linux/nfpm.yaml -out bin
	$(WAILS3) tool package -format rpm -name "Clowder-AI-linux-$(LINUX_ARCH)" -config bin/linux/nfpm.yaml -out bin
	@echo "Built bin/Clowder-AI-linux-$(LINUX_ARCH).tar.gz, .deb and .rpm"

ANDROID_JAVA_HOME ?= $(firstword $(wildcard $(JAVA_HOME) $(shell mise where java@temurin-17 2>/dev/null) /opt/homebrew/opt/openjdk@17/libexec/openjdk.jdk/Contents/Home /usr/local/opt/openjdk@17/libexec/openjdk.jdk/Contents/Home))
ANDROID_SDK_DIR ?= $(firstword $(wildcard $(ANDROID_SDK_ROOT) $(ANDROID_HOME) /opt/homebrew/share/android-commandlinetools $(HOME)/Library/Android/sdk))
ANDROID_GRADLE ?= $(if $(wildcard android/gradlew),./gradlew,$(firstword $(wildcard $(shell mise where gradle@8.11.1 2>/dev/null)/bin/gradle $(shell mise where gradle@8.11.1 2>/dev/null)/gradle-*/bin/gradle) gradle))
ANDROID_SIGNING_ENV ?= $(HOME)/.config/clowder/android-signing.env
ANDROID_VARIANT ?= debug
ANDROID_VERSION_NAME ?=
ANDROID_REQUIRE_SIGNING ?= 0

android-sync-web: $(WEB_BUILD_DEP)
	@test -f web/dist/index.html || (echo "missing web/dist/index.html (run build-web first)" >&2; exit 1)
	rm -rf android/app/src/main/assets/web
	mkdir -p android/app/src/main/assets/web
	cp -R web/dist/. android/app/src/main/assets/web/

android-test:
	@test -n "$(ANDROID_SDK_DIR)" || (echo "Android SDK not found; set ANDROID_SDK_ROOT or install android-commandlinetools" >&2; exit 1)
	cd android && JAVA_HOME="$(ANDROID_JAVA_HOME)" ANDROID_SDK_ROOT="$(ANDROID_SDK_DIR)" ANDROID_HOME="$(ANDROID_SDK_DIR)" \
		$(ANDROID_GRADLE) --no-daemon testDebugUnitTest

android-apk: android-sync-web
	@test -n "$(ANDROID_SDK_DIR)" || (echo "Android SDK not found; set ANDROID_SDK_ROOT or install android-commandlinetools" >&2; exit 1)
	@set -euo pipefail; \
	if [ -z "$${CLOWDER_ANDROID_KEYSTORE:-}" ] && [ -f "$(ANDROID_SIGNING_ENV)" ]; then \
		set -a; . "$(ANDROID_SIGNING_ENV)"; set +a; \
	fi; \
	extra_props=""; \
	if [ -n "$(ANDROID_VERSION_NAME)" ]; then extra_props="$$extra_props -PclowderVersionName=$(ANDROID_VERSION_NAME)"; fi; \
	if [ "$(ANDROID_REQUIRE_SIGNING)" = "1" ]; then extra_props="$$extra_props -PclowderRequireReleaseSigning=true"; fi; \
	(cd android && JAVA_HOME="$(ANDROID_JAVA_HOME)" ANDROID_SDK_ROOT="$(ANDROID_SDK_DIR)" ANDROID_HOME="$(ANDROID_SDK_DIR)" \
		$(ANDROID_GRADLE) --no-daemon $$extra_props $(if $(filter release,$(ANDROID_VARIANT)),assembleRelease,assembleDebug))
	mkdir -p bin
	@src=$$(if [ "$(ANDROID_VARIANT)" = "release" ]; then echo "android/app/build/outputs/apk/release/app-release.apk"; else echo "android/app/build/outputs/apk/debug/app-debug.apk"; fi); \
	out="bin/Clowder-AI-android-$(ANDROID_VARIANT).apk"; \
	cp "$$src" "$$out" && echo "Built $$out ($$(du -h "$$out" | cut -f1))"

android-install: android-apk
	adb install -r "bin/Clowder-AI-android-$(ANDROID_VARIANT).apk"

# Fast single-machine local multi-platform release (macOS + Windows + Linux + Android + 4 CLI binaries -> GitHub Release).
# Reads release notes from changelog.json automatically. Tags with '-' suffix (e.g. v2.1.0-beta.1) publish as Pre-release.
# Usage: make release-local TAG=v2.1.0 | TAG=v2.1.0-beta.1 [FLAGS="--skip-bump --skip-tests --deploy-relay relay-host"]
release-local:
	@test -n "$(TAG)" || (echo "usage: make release-local TAG=v2.0.6 [FLAGS='--dry-run']" >&2; exit 1)
	bash scripts/release-local.sh "$(TAG)" $(if $(NOTES_FILE),--notes-file "$(NOTES_FILE)") $(FLAGS)

# Verify a published GitHub Release anonymously (checksums + isolated install/serve/restart persistence).
# Usage: make verify-release [TAG=v2.0.47]   (omit TAG to verify the latest public release)
verify-release:
	node scripts/verify-public-release.mjs $(if $(TAG),--tag "$(TAG)")

# Cross-compile linux/amd64 clowder (with embedded webdist) and deploy to the official relay host.
# Pass PREBUILT_BIN=path/to/clowder to reuse an already built linux/amd64 binary without rebuilding web or Go.
# Usage: make deploy-relay RELAY_HOST=relay-host [SKIP_WEB_BUILD=1] [PREBUILT_BIN=path/to/clowder]
RELAY_HOST ?=
PREBUILT_BIN ?=
RELAY_BUILD_DEP := $(if $(PREBUILT_BIN),,$(WEB_BUILD_DEP))
deploy-relay: $(RELAY_BUILD_DEP)
	@test -n "$(RELAY_HOST)" || (echo "Set RELAY_HOST to the relay SSH host" >&2; exit 1)
ifneq ($(PREBUILT_BIN),)
	@test -s "$(PREBUILT_BIN)" || (echo "missing or empty PREBUILT_BIN: $(PREBUILT_BIN)" >&2; exit 1)
	@info=$$(go version -m "$(PREBUILT_BIN)" 2>/dev/null || true); \
	printf '%s\n' "$$info" | grep -Eq '^[[:space:]]+build[[:space:]]+GOOS=linux$$' && \
	printf '%s\n' "$$info" | grep -Eq '^[[:space:]]+build[[:space:]]+GOARCH=amd64$$' || \
	(echo "PREBUILT_BIN must be a linux/amd64 Go binary: $(PREBUILT_BIN)" >&2; exit 1)
	scp "$(PREBUILT_BIN)" "$(RELAY_HOST):/tmp/clowder-linux-amd64"
else
	@test -f internal/server/webdist/index.html || (echo "missing internal/server/webdist/index.html (run build-web first)" >&2; exit 1)
	mkdir -p bin
	$(call atomic,bin/clowder-linux-amd64,CGO_ENABLED=0 GOOS=linux GOARCH=amd64 go build -trimpath -ldflags "$(LDFLAGS)" -o "$$tmp" ./cmd/clowder)
	scp bin/clowder-linux-amd64 "$(RELAY_HOST):/tmp/clowder-linux-amd64"
	rm -f bin/clowder-linux-amd64
endif
	ssh "$(RELAY_HOST)" 'set -euo pipefail; sudo install -m 0755 /tmp/clowder-linux-amd64 /usr/local/bin/.clowder.tmp; sudo mv -f /usr/local/bin/.clowder.tmp /usr/local/bin/clowder; rm -f /tmp/clowder-linux-amd64; sudo systemctl restart clowder-relay.service; sleep 1; sudo systemctl is-active clowder-relay.service; curl -fsS http://127.0.0.1:8787/relay/health; echo ""'

# Query anonymous usage telemetry on the official relay host.
# Usage: make telemetry RELAY_HOST=relay-host [FLAGS="--days 14 --limit 0 --include-test --json --prune-test"]
telemetry:
	@test -n "$(RELAY_HOST)" || (echo "Set RELAY_HOST to the relay SSH host" >&2; exit 1)
	ssh "$(RELAY_HOST)" 'sudo env CLOWDER_LOCALE=$(or $(CLOWDER_LOCALE),zh) TZ=$(or $(TZ),Asia/Shanghai) /usr/local/bin/clowder relay telemetry --dir /var/lib/clowder-relay/telemetry --health-url http://127.0.0.1:8787/relay/health $(FLAGS)'

# Run fast AST anti-rot ratchet guard via CatScoop (hard-fail on new bloat/regression).
health-check:
	node scripts/catscoop.mjs check
	@node scripts/health/review_warn.mjs

# Print Top N AST complexity hotspots, monoliths, and package hubs for refactoring discovery.
# Usage: make health-hotspots [TOP=15] [FLAGS="--lang go --json"]
health-hotspots:
	node scripts/catscoop.mjs hotspots --top $(if $(TOP),$(TOP),15) $(FLAGS)

# Strictly one-way tighten .catscoop.ratchet.json downward (ordinary PRs keep it read-only; main CI auto-tightens).
health-ratchet:
	node scripts/catscoop.mjs ratchet

# Enable local zero-conflict Git 3-way monotonic merge driver for .catscoop.ratchet.json.
health-setup-merge:
	node scripts/catscoop.mjs ratchet install-driver

# Export offline anti-rot dashboard (single self-contained HTML by default; pass OUT=dist/health for a sliced static site).
# Usage: make health-report [OUT=dist/health.html]
health-report:
	node scripts/catscoop.mjs export . --out "$(if $(OUT),$(OUT),dist/health.html)" --name clowder-ai --limit 240 --bench-file "$(HOME)/.cache/clowder-health/bench-history.json" --ci-cache "$(HOME)/.cache/clowder-health/ci-cache.json"

# Run Go hot-path benchmarks (CPU/op, B/op, allocs/op) across core packages.
# Usage: make bench [COUNT=5] [BENCH=.] [BENCHTIME=500ms] [SAVE=before.txt]
bench:
	node scripts/bench/run.mjs $(if $(COUNT),--count $(COUNT)) $(if $(BENCH),--bench "$(BENCH)") $(if $(BENCHTIME),--benchtime "$(BENCHTIME)") $(if $(SAVE),--save "$(SAVE)")

# Compare two saved benchmark snapshots (Magpie/benchstat style delta table).
# Usage: make bench-compare BEFORE=before.txt AFTER=after.txt
bench-compare:
	@test -n "$(BEFORE)" && test -n "$(AFTER)" || (echo "usage: make bench-compare BEFORE=before.txt AFTER=after.txt" >&2; exit 1)
	node scripts/bench/run.mjs --compare "$(BEFORE)" "$(AFTER)"

# Profile isolated background server startup, idle CPU/RSS/threads, 10x SSE wait, and MCP subprocess tax.
# Usage: make bench-runtime [FLAGS="--inspect-live"]
bench-runtime:
	node scripts/bench/runtime_profile.mjs $(FLAGS)

# Run real-browser frontend feel & rendering benchmarks (boot, heavy switch, scroll, 4-way stream, idle) via Chrome CDP.
# Usage: make bench-web [DIST=web/dist] [SAVE=web-before.json]
bench-web:
	node scripts/bench/web_perf.mjs $(if $(DIST),--dist "$(DIST)") $(if $(SAVE),--save "$(SAVE)") $(FLAGS)

# Compare two saved frontend benchmark JSON snapshots.
# Usage: make bench-web-compare BEFORE=web-before.json AFTER=web-after.json
bench-web-compare:
	@test -n "$(BEFORE)" && test -n "$(AFTER)" || (echo "usage: make bench-web-compare BEFORE=web-before.json AFTER=web-after.json" >&2; exit 1)
	node scripts/bench/web_perf.mjs --compare "$(BEFORE)" "$(AFTER)"

# Record current HEAD Go (and optional RUN_WEB=1 Chrome CDP) benchmarks into the health dashboard history.
# Usage: make bench-record [RUN_WEB=1] [HISTORY=~/.cache/clowder-health/bench-history.json]
bench-record:
	node scripts/bench/record.mjs --history "$(if $(HISTORY),$(HISTORY),$(HOME)/.cache/clowder-health/bench-history.json)" --run-go $(if $(RUN_WEB),--run-web) $(FLAGS)
