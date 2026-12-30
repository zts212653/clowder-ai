#!/usr/bin/env bash
set -euo pipefail

# Ensure a UTF-8 locale in non-interactive shells (e.g. makensis rejects UTF-8 .nsi files under LC_CTYPE=C).
case "${LC_ALL:-${LC_CTYPE:-${LANG:-}}}" in
  *[Uu][Tt][Ff]-8*|*[Uu][Tt][Ff]8*) ;;
  *)
    for _loc in C.UTF-8 en_US.UTF-8 UTF-8; do
      if locale -a 2>/dev/null | grep -qx "${_loc}"; then
        export LC_ALL="${_loc}" LANG="${_loc}"
        break
      fi
    done
    unset _loc
    ;;
esac

# Fast single-machine multi-platform release script for Clowder AI (macOS host).
# Builds all 13 release assets in parallel locally:
#   - 4 CLI archives + checksums.txt (darwin/arm64, linux/amd64, linux/arm64, windows/amd64)
#   - macOS Apple Silicon desktop .dmg + .sha256 (arm64)
#   - Windows desktop .zip + NSIS -installer.exe + .sha256 (amd64)
#   - Android signed release .apk + .sha256
# Never modifies or restarts the developer's locally installed clowder / .app.

usage() {
  cat <<'EOF'
Usage:
  scripts/release-local.sh <vX.Y.Z|vX.Y.Z-beta.N> [options]

Options:
  --prerelease               Force marking the GitHub Release as a Pre-release (auto-enabled for tags with '-' suffix, e.g. v2.1.0-beta.1)
  --keep-prereleases         Do not automatically retire matching vX.Y.Z-* GitHub Pre-releases after publishing stable vX.Y.Z
  --notes-file <path>        Optional Markdown override (defaults to reading <TAG> from changelog.json)
  --notes <markdown>         Optional inline Markdown override (defaults to changelog.json)
  --render-notes-only        Render and validate the full release body (from changelog.json or override) to stdout and exit
  --dry-run                  Build and verify all 13 assets locally without committing, tagging, pushing, or publishing
  --skip-tests               Skip pre-release Go & web unit tests
  --skip-bump                Use current HEAD without bumping versions or pushing main
  --repo <owner/repo>        GitHub repository (default: derived from git remote 'origin')
  --upload-jobs <N>          Parallel GitHub Release asset upload concurrency (default: 6)
  --win-smoke-host <host>    Optional SSH Windows host (e.g. windows-host) to run live static-UI smoke test on clowder.exe
  --win-smoke-jump <host>    Optional SSH ProxyJump host (e.g. relay-host) for --win-smoke-host
  -h, --help                 Show this help
EOF
}

if [ $# -lt 1 ]; then
  usage >&2
  exit 1
fi

TAG=""
DRY_RUN=0
SKIP_TESTS=0
SKIP_BUMP=0
RENDER_NOTES_ONLY=0
FORCE_PRERELEASE=0
KEEP_PRERELEASES=0
NOTES_FILE=""
NOTES_INLINE=""
REPO=""
UPLOAD_JOBS=6
WIN_SMOKE_HOST=""
WIN_SMOKE_JUMP=""

while [ $# -gt 0 ]; do
  case "$1" in
    -h|--help)
      usage
      exit 0
      ;;
    --prerelease)
      FORCE_PRERELEASE=1
      shift
      ;;
    --keep-prereleases)
      KEEP_PRERELEASES=1
      shift
      ;;
    --notes-file)
      NOTES_FILE="${2:?--notes-file requires a path}"
      shift 2
      ;;
    --notes)
      NOTES_INLINE="${2:?--notes requires markdown content}"
      shift 2
      ;;
    --render-notes-only)
      RENDER_NOTES_ONLY=1
      shift
      ;;
    --dry-run)
      DRY_RUN=1
      shift
      ;;
    --skip-tests)
      SKIP_TESTS=1
      shift
      ;;
    --skip-bump)
      SKIP_BUMP=1
      shift
      ;;
    --repo)
      REPO="${2:?--repo requires owner/repo}"
      shift 2
      ;;
    --upload-jobs)
      UPLOAD_JOBS="${2:?--upload-jobs requires a positive integer}"
      shift 2
      ;;
    --win-smoke-host)
      WIN_SMOKE_HOST="${2:?--win-smoke-host requires SSH host}"
      shift 2
      ;;
    --win-smoke-jump)
      WIN_SMOKE_JUMP="${2:?--win-smoke-jump requires jump host}"
      shift 2
      ;;
    -*)
      echo "Unknown option: $1" >&2
      usage >&2
      exit 1
      ;;
    *)
      if [ -z "${TAG}" ]; then
        TAG="$1"
        shift
      else
        echo "Unexpected argument: $1" >&2
        usage >&2
        exit 1
      fi
      ;;
  esac
done

if ! [[ "${UPLOAD_JOBS}" =~ ^[1-9][0-9]*$ ]]; then
  echo "Invalid --upload-jobs '${UPLOAD_JOBS}' (expected positive integer)" >&2
  exit 1
fi

if [[ ! "${TAG}" =~ ^v[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?$ ]]; then
  echo "Invalid release tag '${TAG}' (expected vX.Y.Z or vX.Y.Z-beta.N)" >&2
  exit 1
fi
APP_VER="${TAG#v}"
BASE_VER="$(echo "${APP_VER}" | sed -E 's/^([0-9]+\.[0-9]+\.[0-9]+).*/\1/')"
IS_PRERELEASE="${FORCE_PRERELEASE}"
if [[ "${APP_VER}" == *-* ]]; then
  IS_PRERELEASE=1
fi

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "${ROOT}"

if [ "$(uname -s)" != "Darwin" ]; then
  echo "scripts/release-local.sh is designed to run on macOS (for native macOS .dmg + cross-compiled Windows/Linux)." >&2
  exit 1
fi

# Resolve toolchains.
GOPATH_BIN="$(go env GOPATH)/bin"
export PATH="${GOPATH_BIN}:/opt/homebrew/bin:/usr/local/bin:${PATH}"

for tool in go pnpm zip tar shasum makensis wails3; do
  if ! command -v "${tool}" >/dev/null 2>&1; then
    echo "Missing required tool '${tool}' in PATH." >&2
    case "${tool}" in
      makensis) echo "  Install with: brew install makensis" >&2 ;;
      wails3)   echo "  Install with: go install github.com/wailsapp/wails/v3/cmd/wails3@v3.1.0" >&2 ;;
    esac
    exit 1
  fi
done
if [ "${DRY_RUN}" -eq 0 ] && ! command -v gh >/dev/null 2>&1; then
  echo "Missing required tool 'gh' (GitHub CLI) for publishing release." >&2
  exit 1
fi

# Load local Android release signing config (~/.config/clowder/android-signing.env) when not already in env.
ANDROID_SIGNING_ENV="${CLOWDER_ANDROID_SIGNING_ENV:-${HOME}/.config/clowder/android-signing.env}"
if [ -z "${CLOWDER_ANDROID_KEYSTORE:-}" ] && [ -f "${ANDROID_SIGNING_ENV}" ]; then
  set -a
  # shellcheck disable=SC1090
  . "${ANDROID_SIGNING_ENV}"
  set +a
fi
if [ -z "${CLOWDER_ANDROID_KEYSTORE:-}" ] || [ ! -f "${CLOWDER_ANDROID_KEYSTORE}" ]; then
  echo "Missing Android release signing keystore (set CLOWDER_ANDROID_KEYSTORE or configure ${ANDROID_SIGNING_ENV})." >&2
  exit 1
fi

if [ -z "${REPO}" ]; then
  ORIGIN_URL="$(git remote get-url origin 2>/dev/null || true)"
  REPO="$(echo "${ORIGIN_URL}" | sed -E 's#^(https?://github\.com/|git@github\.com:)##; s#\.git$##')"
fi
if [ -z "${REPO}" ]; then
  REPO="zts212653/clowder-ai"
fi

# Assemble and strictly validate user-facing Chinese release notes (HeiNote style:
# reads changelog.json via scripts/gen-changelog.mjs by default, or accepts --notes-file/--notes override).
RENDERED_NOTES_TMP=""
prepare_release_notes() {
  if [ -n "${NOTES_FILE}" ] && [ -n "${NOTES_INLINE}" ]; then
    echo "Specify only one of --notes-file or --notes." >&2
    exit 1
  fi

  RENDERED_NOTES_TMP="$(mktemp "${TMPDIR:-/tmp}/clowder-release-notes-${TAG}.XXXXXX.md")"

  if [ -z "${NOTES_FILE}" ] && [ -z "${NOTES_INLINE}" ]; then
    if ! command -v node >/dev/null 2>&1; then
      echo "Missing required tool 'node' to render release notes from changelog.json." >&2
      exit 1
    fi
    node scripts/gen-changelog.mjs --release-notes "${TAG}" --repo "${REPO}" --strict > "${RENDERED_NOTES_TMP}"
    return 0
  fi

  local raw=""
  if [ -n "${NOTES_FILE}" ]; then
    if [ ! -f "${NOTES_FILE}" ]; then
      echo "Release notes file not found: ${NOTES_FILE}" >&2
      exit 1
    fi
    raw="$(cat "${NOTES_FILE}")"
  else
    raw="${NOTES_INLINE}"
  fi

  if [ -z "$(printf '%s' "${raw}" | tr -d '[:space:]')" ]; then
    echo "Release notes cannot be empty. Update changelog.json or pass concrete Chinese notes." >&2
    exit 1
  fi

  if printf '%s' "${raw}" | grep -qiE 'full[[:space:]]+changelog'; then
    echo "Refusing release notes containing 'Full Changelog'; write concrete user-facing Chinese changes instead." >&2
    exit 1
  fi

  if ! printf '%s' "${raw}" | grep -qE '^###[[:space:]]+(新功能|改进|修复)'; then
    echo "Release notes must include at least one section heading: '### 新功能', '### 改进', or '### 修复'." >&2
    exit 1
  fi

  if ! printf '%s' "${raw}" | grep -qE '^[[:space:]]*-[[:space:]]+.+'; then
    echo "Release notes must include at least one concrete bullet item ('- ...')." >&2
    exit 1
  fi

  local base_dl="https://github.com/${REPO}/releases/download/${TAG}"
  if printf '%s' "${raw}" | grep -qE '^### (桌面)?客户端下载'; then
    printf '%s\n' "${raw}" > "${RENDERED_NOTES_TMP}"
  else
    cat > "${RENDERED_NOTES_TMP}" <<EOF
### 客户端下载

| 平台 | 安装包 | 说明 |
| --- | --- | --- |
| **Windows**（推荐） | [Clowder-AI_${TAG}_windows_amd64-installer.exe](${base_dl}/Clowder-AI_${TAG}_windows_amd64-installer.exe) | 安装器（桌面端 + 内置 CLI） |
| **Windows 便携版** | [Clowder-AI_${TAG}_windows_amd64.zip](${base_dl}/Clowder-AI_${TAG}_windows_amd64.zip) | 解压即用，无需管理员权限 |
| **macOS（Apple Silicon）** | [Clowder-AI_${TAG}_darwin_arm64.dmg](${base_dl}/Clowder-AI_${TAG}_darwin_arm64.dmg) | M1 / M2 / M3 / M4 芯片 |
| **Android** | [Clowder-AI_${TAG}_android.apk](${base_dl}/Clowder-AI_${TAG}_android.apk) | 安卓客户端（Android 8.0+，直连局域网 / E2EE 中继） |

> Linux（\`amd64\` / \`arm64\`）及其他命令行用户请下载下方 \`clowder_${TAG}_*\` 独立 CLI 二进制（或使用 \`scripts/install.sh\`）；\`checksums.txt\` 与 \`.sha256\` 为应用内自动更新校验使用，普通用户无需手动下载。

${raw}
EOF
  fi
}

if [ "${RENDER_NOTES_ONLY}" -eq 1 ]; then
  prepare_release_notes
  cat "${RENDERED_NOTES_TMP}"
  rm -f "${RENDERED_NOTES_TMP}"
  exit 0
fi

if [ "${DRY_RUN}" -eq 0 ] || [ -n "${NOTES_FILE}" ] || [ -n "${NOTES_INLINE}" ]; then
  prepare_release_notes
fi

if [ "${DRY_RUN}" -eq 0 ]; then
  if [ -n "$(git status --porcelain)" ]; then
    echo "Working tree is not clean. Commit or stash changes before releasing." >&2
    git status -s >&2
    exit 1
  fi
  CUR_BRANCH="$(git branch --show-current)"
  if [ "${CUR_BRANCH}" != "main" ]; then
    echo "Refusing to publish from branch '${CUR_BRANCH}' (expected 'main')." >&2
    exit 1
  fi
  if git rev-parse -q --verify "refs/tags/${TAG}" >/dev/null; then
    echo "Tag '${TAG}' already exists locally." >&2
    exit 1
  fi
fi

START_TS="$(date +%s)"
log_step() {
  local elapsed=$(( $(date +%s) - START_TS ))
  printf '\n[%02ds] ==> %s\n' "${elapsed}" "$1"
}

WV2_BOOTSTRAPPER="build/desktop/windows/nsis/MicrosoftEdgeWebview2Setup.exe"
HAD_WV2=0
if [ -f "${WV2_BOOTSTRAPPER}" ]; then
  HAD_WV2=1
fi
cleanup() {
  if [ "${HAD_WV2}" -eq 0 ] && [ -f "${WV2_BOOTSTRAPPER}" ]; then
    rm -f "${WV2_BOOTSTRAPPER}"
  fi
  if [ -n "${RENDERED_NOTES_TMP}" ] && [ -f "${RENDERED_NOTES_TMP}" ]; then
    rm -f "${RENDERED_NOTES_TMP}"
  fi
}
trap cleanup EXIT

# 1. Pre-release tests
if [ "${SKIP_TESTS}" -eq 0 ]; then
  log_step "Running pre-release tests (make test)"
  make test
elif [ "${DRY_RUN}" -eq 0 ]; then
  HEAD_SHA="$(git rev-parse HEAD)"
  log_step "Verifying remote main push CI success for ${HEAD_SHA} (--skip-tests)"
  if ! command -v gh >/dev/null 2>&1; then
    echo "Missing required tool 'gh' to verify CI before --skip-tests." >&2
    exit 1
  fi
  if [ "$(gh run list --repo "${REPO}" --workflow ci.yml --event push --branch main --commit "${HEAD_SHA}" --limit 1 --json conclusion --jq '.[0].conclusion')" != "success" ]; then
    echo "Refusing --skip-tests: HEAD ${HEAD_SHA} has no successful push CI run on main in ${REPO}." >&2
    exit 1
  fi
fi

# 2. Bump static version metadata (5 files) and commit on main
if [ "${DRY_RUN}" -eq 0 ] && [ "${SKIP_BUMP}" -eq 0 ]; then
  log_step "Bumping static version metadata to ${BASE_VER}"
  python3 - "${BASE_VER}" <<'PY'
import json, re, sys
from pathlib import Path

ver = sys.argv[1]

# 1) build/desktop/windows/info.json
p = Path("build/desktop/windows/info.json")
s = p.read_text(encoding="utf-8")
s = re.sub(r'("(?:file_version|product_version|FileVersion|ProductVersion)"\s*:\s*")[^"]+(")', rf'\g<1>{ver}\g<2>', s)
p.write_text(s, encoding="utf-8")

# 2) build/desktop/windows/nsis/project.nsi & wails_tools.nsh
for rel in ("build/desktop/windows/nsis/project.nsi", "build/desktop/windows/nsis/wails_tools.nsh"):
    fp = Path(rel)
    txt = fp.read_text(encoding="utf-8")
    txt = re.sub(r'(!define\s+INFO_PRODUCTVERSION\s+")[^"]+(")', rf'\g<1>{ver}\g<2>', txt)
    fp.write_text(txt, encoding="utf-8")

# 3) build/desktop/windows/wails.exe.manifest
mp = Path("build/desktop/windows/wails.exe.manifest")
mtxt = mp.read_text(encoding="utf-8")
mtxt = re.sub(r'(name="com\.clowder-ai\.desktop"\s+version=")[^"]+(")', rf'\g<1>{ver}.0\g<2>', mtxt)
mp.write_text(mtxt, encoding="utf-8")

# 4) web/package.json
wp = Path("web/package.json")
wtxt = wp.read_text(encoding="utf-8")
wtxt = re.sub(r'("version"\s*:\s*")[^"]+(")', rf'\g<1>{ver}\g<2>', wtxt, count=1)
wp.write_text(wtxt, encoding="utf-8")
PY

  if [ -n "$(git status --porcelain)" ]; then
    git add \
      build/desktop/windows/info.json \
      build/desktop/windows/nsis/project.nsi \
      build/desktop/windows/nsis/wails_tools.nsh \
      build/desktop/windows/wails.exe.manifest \
      web/package.json
    git commit -m "chore(release): bump static version metadata to ${BASE_VER} [skip ci]"
  fi
fi

SHORT_SHA="$(git rev-parse --short=7 HEAD)"
BUILD_DATE="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
LDFLAGS="-s -w -X main.version=${TAG} -X main.commit=${SHORT_SHA} -X main.buildDate=${BUILD_DATE}"
OUT_DIR="${ROOT}/dist/release-${TAG}"
CLI_STAGE_DIR="${OUT_DIR}/.cli-bins"
rm -rf "${OUT_DIR}"
mkdir -p "${OUT_DIR}" "${CLI_STAGE_DIR}"

# 3. Sync embedded web UI (reuse fresh web/dist produced by make test when available)
if [ "${SKIP_TESTS}" -eq 0 ] && [ -f "web/dist/index.html" ]; then
  log_step "Syncing prebuilt web/dist into internal/server/webdist (reusing make test build)"
  node scripts/sync-webdist.mjs
else
  log_step "Building embedded web UI"
  make build-web
fi

# 4. Cross-compile 4 CLI binaries in parallel (darwin/arm64, linux/amd64, linux/arm64, windows/amd64)
log_step "Cross-compiling 4 CLI binaries in parallel"
CLI_PIDS=()
for target in darwin/arm64 linux/amd64 linux/arm64 windows/amd64; do
  (
    set -euo pipefail
    GOOS="${target%/*}"
    GOARCH="${target#*/}"
    STAGE="${CLI_STAGE_DIR}/${GOOS}_${GOARCH}"
    mkdir -p "${STAGE}"
    if [ "${GOOS}" = "windows" ]; then
      BIN_NAME="clowder.exe"
    else
      BIN_NAME="clowder"
    fi
    CGO_ENABLED=0 GOOS="${GOOS}" GOARCH="${GOARCH}" \
      go build -trimpath -ldflags "${LDFLAGS}" -o "${STAGE}/${BIN_NAME}" ./cmd/clowder
    chmod 0755 "${STAGE}/${BIN_NAME}"
    if [ "${GOOS}" = "windows" ]; then
      (cd "${STAGE}" && zip -q "${OUT_DIR}/clowder_${TAG}_${GOOS}_${GOARCH}.zip" "${BIN_NAME}")
    else
      tar -C "${STAGE}" -czf "${OUT_DIR}/clowder_${TAG}_${GOOS}_${GOARCH}.tar.gz" "${BIN_NAME}"
    fi
  ) &
  CLI_PIDS+=($!)
done
for pid in "${CLI_PIDS[@]}"; do
  wait "${pid}"
done
(cd "${OUT_DIR}" && shasum -a 256 clowder_*.tar.gz clowder_*.zip > checksums.txt)

# 5. Package macOS (arm64), Windows (amd64), and signed Android APK in parallel, reusing prebuilt CLI & web assets
log_step "Packaging macOS (arm64) + Windows (amd64) + Android release APK in parallel"
# Finish the temporary .syso in cmd/clowder-desktop before Go indexes that directory for macOS.
make desktop-windows-binaries SKIP_WEB_BUILD=1 PREBUILT_CLI="${CLI_STAGE_DIR}/windows_amd64/clowder.exe" \
  WAILS3="$(command -v wails3)" VERSION="${TAG}" APP_VERSION="${BASE_VER}" COMMIT="${SHORT_SHA}" \
  WIN_ARCH="amd64"
wails3 generate webview2bootstrapper -dir build/desktop/windows/nsis

(
  set -euo pipefail
  make desktop-macos SKIP_WEB_BUILD=1 PREBUILT_CLI="${CLI_STAGE_DIR}/darwin_arm64/clowder" \
    VERSION="${TAG}" APP_VERSION="${BASE_VER}" COMMIT="${SHORT_SHA}" \
    MAC_ARCH="arm64" CODESIGN_IDENTITY="${CLOWDER_CODESIGN_IDENTITY:--}"
  DMG_NAME="Clowder-AI_${TAG}_darwin_arm64.dmg"
  mv "bin/Clowder-AI-darwin-arm64.dmg" "${OUT_DIR}/${DMG_NAME}"
  (cd "${OUT_DIR}" && shasum -a 256 "${DMG_NAME}" > "${DMG_NAME}.sha256")
) &
MAC_PID=$!

(
  set -euo pipefail
  make -o desktop-windows-binaries desktop-windows WIN_ARCH=amd64 APP_VERSION="${BASE_VER}"
  WIN_ZIP="Clowder-AI_${TAG}_windows_amd64.zip"
  WIN_EXE="Clowder-AI_${TAG}_windows_amd64-installer.exe"
  mv "bin/Clowder-AI-windows-amd64.zip" "${OUT_DIR}/${WIN_ZIP}"
  mv "bin/Clowder-AI-windows-amd64-installer.exe" "${OUT_DIR}/${WIN_EXE}"
  (cd "${OUT_DIR}" && shasum -a 256 "${WIN_ZIP}" > "${WIN_ZIP}.sha256" && shasum -a 256 "${WIN_EXE}" > "${WIN_EXE}.sha256")
) &
WIN_PID=$!

(
  set -euo pipefail
  make android-apk SKIP_WEB_BUILD=1 ANDROID_VARIANT=release ANDROID_REQUIRE_SIGNING=1 ANDROID_VERSION_NAME="${APP_VER}"
  APK_NAME="Clowder-AI_${TAG}_android.apk"
  mv "bin/Clowder-AI-android-release.apk" "${OUT_DIR}/${APK_NAME}"
  APKSIGNER="$(ls -1 /opt/homebrew/share/android-commandlinetools/build-tools/*/apksigner "${ANDROID_SDK_ROOT:-/nonexistent}"/build-tools/*/apksigner 2>/dev/null | sort -V | tail -n 1 || true)"
  if [ -n "${APKSIGNER}" ]; then
    ANDROID_JDK="${JAVA_HOME:-$(mise where java@temurin-17 2>/dev/null || true)}"
    CERT_INFO="$(JAVA_HOME="${ANDROID_JDK}" "${APKSIGNER}" verify --print-certs "${OUT_DIR}/${APK_NAME}")"
    if printf '%s' "${CERT_INFO}" | grep -q "CN=Android Debug"; then
      echo "Refusing release APK signed with Android Debug key." >&2
      exit 1
    fi
  fi
  (cd "${OUT_DIR}" && shasum -a 256 "${APK_NAME}" > "${APK_NAME}.sha256")
) &
ANDROID_PID=$!

wait "${MAC_PID}"
wait "${WIN_PID}"
wait "${ANDROID_PID}"
rm -rf "${CLI_STAGE_DIR}"

# 8. Optional Windows live smoke test on a remote Windows host (e.g. windows-host)
if [ -n "${WIN_SMOKE_HOST}" ]; then
  log_step "Running live Windows static-UI smoke test on ${WIN_SMOKE_HOST}"
  SSH_ARGS=(-o BatchMode=yes -o ConnectTimeout=10)
  if [ -n "${WIN_SMOKE_JUMP}" ]; then
    SSH_ARGS+=(-o "ProxyJump=${WIN_SMOKE_JUMP}")
  fi
  # A PowerShell login shell may not forward SSH stdin to the nested PowerShell process.
  REMOTE_CLI=".clowder-smoke-$(uuidgen).exe"
  scp -q "${SSH_ARGS[@]}" bin/windows-amd64/clowder.exe "${WIN_SMOKE_HOST}:${REMOTE_CLI}"
  PS_SMOKE='
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$ErrorActionPreference = "Stop"
$ProgressPreference = "SilentlyContinue"
$smokeDir = Join-Path $env:TEMP ("clowder-smoke-" + [guid]::NewGuid().ToString("N"))
New-Item -ItemType Directory -Path $smokeDir | Out-Null
$proc = $null
try {
  $exe = Join-Path $smokeDir "clowder.exe"
  Move-Item -LiteralPath (Join-Path $HOME "__REMOTE_CLI__") -Destination $exe
  $db = Join-Path $smokeDir "smoke.db"
  $port = 18394
  $env:DO_NOT_TRACK = "1"
  $proc = Start-Process -FilePath $exe -ArgumentList @("serve", "--addr", "127.0.0.1:$port", "--data", """$db""") -PassThru -WindowStyle Hidden
  $ready = $false
  for ($i = 0; $i -lt 30; $i++) {
    Start-Sleep -Milliseconds 300
    try {
      $h = Invoke-WebRequest -UseBasicParsing -Uri "http://127.0.0.1:$port/api/v1/health" -TimeoutSec 2
      if ($h.StatusCode -eq 200) { $ready = $true; break }
    } catch {}
  }
  if (-not $ready) { throw "clowder.exe serve failed health check on Windows" }
  $root = Invoke-WebRequest -UseBasicParsing -Uri "http://127.0.0.1:$port/" -TimeoutSec 5
  if ($root.Content -notmatch "src=""(/assets/[^""]+\.js)""") { throw "index.html missing bundled JS asset tag" }
  $jsPath = $Matches[1]
  $js = Invoke-WebRequest -UseBasicParsing -Uri "http://127.0.0.1:$port$jsPath" -TimeoutSec 5
  $jsCT = [string]$js.Headers["Content-Type"]
  if ($js.StatusCode -ne 200 -or $jsCT -match "text/html") { throw "Invalid JS Content-Type: $jsCT" }
  Write-Output "WINDOWS_SMOKE_OK $jsPath ($jsCT)"
} finally {
  if ($proc -and -not $proc.HasExited) { Stop-Process -InputObject $proc -Force }
  if ($proc) { $proc.WaitForExit(); $proc.Dispose() }
  Remove-Item -LiteralPath $smokeDir -Recurse -Force
}
'
  ENC="$(python3 -c 'import base64,sys; print(base64.b64encode(sys.argv[1].encode("utf-16le")).decode())' "${PS_SMOKE/__REMOTE_CLI__/$REMOTE_CLI}")"
  ssh -T "${SSH_ARGS[@]}" "${WIN_SMOKE_HOST}" "powershell -NoProfile -NonInteractive -EncodedCommand ${ENC}"
fi

# 7. Verify all 13 release assets exist and are non-empty
log_step "Verifying all 13 release assets in ${OUT_DIR}"
EXPECTED_ASSETS=(
  "checksums.txt"
  "clowder_${TAG}_darwin_arm64.tar.gz"
  "clowder_${TAG}_linux_amd64.tar.gz"
  "clowder_${TAG}_linux_arm64.tar.gz"
  "clowder_${TAG}_windows_amd64.zip"
  "Clowder-AI_${TAG}_darwin_arm64.dmg"
  "Clowder-AI_${TAG}_darwin_arm64.dmg.sha256"
  "Clowder-AI_${TAG}_windows_amd64.zip"
  "Clowder-AI_${TAG}_windows_amd64.zip.sha256"
  "Clowder-AI_${TAG}_windows_amd64-installer.exe"
  "Clowder-AI_${TAG}_windows_amd64-installer.exe.sha256"
  "Clowder-AI_${TAG}_android.apk"
  "Clowder-AI_${TAG}_android.apk.sha256"
)

ASSET_PATHS=()
for name in "${EXPECTED_ASSETS[@]}"; do
  fp="${OUT_DIR}/${name}"
  if [ ! -s "${fp}" ]; then
    echo "Missing or empty release asset: ${fp}" >&2
    exit 1
  fi
  ASSET_PATHS+=("${fp}")
done
ls -lh "${OUT_DIR}"

if [ "${DRY_RUN}" -eq 1 ]; then
  TOTAL_SEC=$(( $(date +%s) - START_TS ))
  echo ""
  echo "DRY RUN SUCCESS: built and verified all ${#ASSET_PATHS[@]} assets for ${TAG} in ${TOTAL_SEC}s (${OUT_DIR})"
  exit 0
fi

# 10. Tag, push branch + tag, and publish GitHub Release atomically via Draft + parallel upload
log_step "Tagging ${TAG}, pushing to origin, and uploading ${#ASSET_PATHS[@]} assets (${UPLOAD_JOBS}x parallel) to ${REPO}"
if ! git rev-parse -q --verify "refs/tags/${TAG}" >/dev/null; then
  git tag -a "${TAG}" -m "Release ${TAG}"
fi
if [ "${SKIP_BUMP}" -eq 0 ]; then
  git push origin main
fi
git push origin "${TAG}"

CREATED_DRAFT=0
PRERELEASE_FLAG="--prerelease=false"
if [ "${IS_PRERELEASE}" -eq 1 ]; then
  PRERELEASE_FLAG="--prerelease"
fi
if gh release view "${TAG}" -R "${REPO}" >/dev/null 2>&1; then
  gh release edit "${TAG}" --title "Clowder AI ${TAG}" --notes-file "${RENDERED_NOTES_TMP}" "${PRERELEASE_FLAG}" -R "${REPO}"
else
  CREATE_ARGS=(
    "${TAG}"
    --draft
    -R "${REPO}"
    --title "Clowder AI ${TAG}"
    --notes-file "${RENDERED_NOTES_TMP}"
  )
  if [ "${IS_PRERELEASE}" -eq 1 ]; then
    CREATE_ARGS+=(--prerelease)
  fi
  gh release create "${CREATE_ARGS[@]}"
  CREATED_DRAFT=1
fi

# Sort assets largest-first so large installers/DMGs start immediately without tail stragglers.
SORTED_ASSETS=()
while IFS= read -r line; do
  [ -n "${line}" ] && SORTED_ASSETS+=("${line}")
done < <(python3 - "${ASSET_PATHS[@]}" <<'PY'
import os, sys
paths = sorted(sys.argv[1:], key=lambda p: os.path.getsize(p), reverse=True)
for p in paths:
    print(p)
PY
)

UPLOAD_START="$(date +%s)"
printf '%s\0' "${SORTED_ASSETS[@]}" | xargs -0 -P "${UPLOAD_JOBS}" -n 1 bash -c '
  set -euo pipefail
  tag="$1"
  repo="$2"
  fp="$3"
  name="$(basename "$fp")"
  for attempt in 1 2 3; do
    if gh release upload "$tag" "$fp" --clobber -R "$repo" >/dev/null 2>&1; then
      printf "  ✓ uploaded %s\n" "$name"
      exit 0
    fi
    if [ "$attempt" -lt 3 ]; then
      printf "  ↻ retry (%d/3) %s...\n" "$((attempt + 1))" "$name" >&2
      sleep $((attempt * 2))
    fi
  done
  printf "  ✗ failed to upload %s after 3 attempts\n" "$name" >&2
  exit 1
' _ "${TAG}" "${REPO}"

UPLOAD_SEC=$(( $(date +%s) - UPLOAD_START ))
REMOTE_COUNT="$(gh release view "${TAG}" -R "${REPO}" --json assets --jq '.assets | length')"
if [ "${REMOTE_COUNT}" -lt "${#ASSET_PATHS[@]}" ]; then
  echo "Expected at least ${#ASSET_PATHS[@]} uploaded assets on ${TAG}, found ${REMOTE_COUNT}." >&2
  exit 1
fi

if [ "${CREATED_DRAFT}" -eq 1 ]; then
  gh release edit "${TAG}" --draft=false "${PRERELEASE_FLAG}" -R "${REPO}"
fi

# Auto-retire superseded GitHub Pre-releases for the same X.Y.Z once the stable release is public.
# Keeps underlying git tags intact; clients still on vX.Y.Z-beta.* upgrade directly to the new stable release.
if [ "${IS_PRERELEASE}" -eq 0 ] && [ "${KEEP_PRERELEASES}" -eq 0 ]; then
  STALE_PRE_TAGS="$(gh release list -R "${REPO}" --limit 50 --json tagName,isPrerelease \
    --jq ".[] | select(.isPrerelease and (.tagName | startswith(\"v${BASE_VER}-\"))) | .tagName" 2>/dev/null || true)"
  if [ -n "${STALE_PRE_TAGS}" ]; then
    log_step "Retiring superseded Pre-releases for v${BASE_VER}"
    while IFS= read -r pre_tag; do
      [ -z "${pre_tag}" ] && continue
      if gh release delete "${pre_tag}" --yes -R "${REPO}" >/dev/null 2>&1; then
        printf '  ✓ retired prerelease %s\n' "${pre_tag}"
      else
        printf '  ! warning: failed to retire prerelease %s (stable %s is already live)\n' "${pre_tag}" "${TAG}" >&2
      fi
    done <<< "${STALE_PRE_TAGS}"
  fi
fi

# Remove local dist/release-* staging directories once assets are verified on GitHub Release.
rm -rf "${OUT_DIR}" "${ROOT}"/dist/release-*

TOTAL_SEC=$(( $(date +%s) - START_TS ))
CHANNEL_LABEL="stable"
if [ "${IS_PRERELEASE}" -eq 1 ]; then
  CHANNEL_LABEL="beta/prerelease"
fi
echo ""
echo "RELEASE PUBLISHED (${CHANNEL_LABEL}): ${TAG} (${REMOTE_COUNT} assets, upload ${UPLOAD_SEC}s, total ${TOTAL_SEC}s) -> https://github.com/${REPO}/releases/tag/${TAG}"
echo "Post-release anonymous verification: node scripts/verify-public-release.mjs --tag ${TAG}"
