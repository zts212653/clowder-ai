#!/usr/bin/env bash
set -euo pipefail

# Run native Windows `go test`, `go vet`, `go build`, and `web` `pnpm test` on a remote Windows host over SSH.
# Syncs current working tree sources (including uncommitted & untracked files, excluding
# deleted/ignored files and `node_modules`) into an isolated temp directory on Windows,
# caches `web/node_modules` by `pnpm-lock.yaml` hash via NTFS junction, runs tests with
# UTF-8 output, and cleans up temporary files on exit.
#
# Configuration precedence:
#   1. CLI flags: --host, --jump, --remote-dir
#   2. Env vars:  WIN_TEST_HOST, WIN_TEST_JUMP, WIN_TEST_REMOTE_DIR
#   3. Optional local config file: ~/.config/clowder/win-test.env
#      (e.g. WIN_TEST_HOST=my-win-box / WIN_TEST_JUMP=my-jump-host)

usage() {
  cat <<'EOF'
Usage:
  scripts/test-windows.sh [options] [--] [go test args / packages...]

Examples:
  scripts/test-windows.sh                                # Full CI parity: go vet + go test + go build + web pnpm test
  scripts/test-windows.sh ./internal/applog -v -count=1  # Fast targeted Go test on Windows (skips build & web)
  scripts/test-windows.sh --changed                      # Targeted Windows Go & web tests for changes vs main
  scripts/test-windows.sh --no-go --web                  # Run only native Windows web `pnpm test`
  scripts/test-windows.sh --host winbox --jump jumpbox   # Specify SSH host & ProxyJump explicitly

Options:
  --host <ssh-host>        Remote Windows SSH host (or env WIN_TEST_HOST)
  --jump <ssh-jump>        Optional SSH ProxyJump host (or env WIN_TEST_JUMP)
  --remote-dir <win-path>  Fixed remote Windows directory (default: ephemeral %TEMP%\clowder-win-test\run-<id>)
  --changed                Auto-select Go packages and web tests changed vs --base (including uncommitted/untracked files)
  --base <git-ref>         Base ref for --changed (default: main)
  --dry-run                Print resolved packages/command without connecting to Windows host
  --list-archive           Print archive file paths (one per line) without connecting to Windows host
  --build                  Force running `CGO_ENABLED=0 go build -trimpath ./cmd/clowder ./cmd/clowder-desktop`
  --no-build               Skip the Windows `go build` check
  --web                    Force running native Windows `web` `pnpm test`
  --no-web                 Skip native Windows `web` `pnpm test`
  --no-go                  Skip Go vet/test/build (useful with --web to run only Windows web tests)
  --keep                   Keep the remote source directory after running (for debugging)
  -h, --help               Show this help
EOF
}

CONFIG_FILE="${WIN_TEST_CONFIG:-${HOME}/.config/clowder/win-test.env}"
if [ -f "${CONFIG_FILE}" ]; then
  while IFS='=' read -r k v; do
    k="${k#"${k%%[![:space:]]*}"}"
    k="${k%"${k##*[![:space:]]*}"}"
    [ -z "${k}" ] && continue
    case "${k}" in \#*) continue ;; esac
    v="${v#"${v%%[![:space:]]*}"}"
    v="${v%"${v##*[![:space:]]*}"}"
    v="${v%\"}" ; v="${v#\"}"
    v="${v%\'}" ; v="${v#\'}"
    case "${k}" in
      WIN_TEST_HOST)       : "${WIN_TEST_HOST:=${v}}" ;;
      WIN_TEST_JUMP)       : "${WIN_TEST_JUMP:=${v}}" ;;
      WIN_TEST_REMOTE_DIR) : "${WIN_TEST_REMOTE_DIR:=${v}}" ;;
    esac
  done < "${CONFIG_FILE}"
fi

WIN_HOST="${WIN_TEST_HOST:-}"
WIN_JUMP="${WIN_TEST_JUMP:-}"
REMOTE_DIR="${WIN_TEST_REMOTE_DIR:-}"
BUILD_MODE="auto" # auto | always | never
WEB_MODE="auto"   # auto | always | never
NO_GO=0
KEEP_REMOTE=0
CHANGED_ONLY=0
BASE_REF="main"
DRY_RUN=0
LIST_ARCHIVE=0
GO_TEST_ARGS=()

while [ $# -gt 0 ]; do
  case "$1" in
    -h|--help)
      usage
      exit 0
      ;;
    --host)
      WIN_HOST="${2:?--host requires an SSH host}"
      shift 2
      ;;
    --jump)
      WIN_JUMP="${2:?--jump requires an SSH ProxyJump host}"
      shift 2
      ;;
    --remote-dir)
      REMOTE_DIR="${2:?--remote-dir requires a Windows directory path}"
      shift 2
      ;;
    --changed)
      CHANGED_ONLY=1
      shift
      ;;
    --base)
      BASE_REF="${2:?--base requires a git ref}"
      shift 2
      ;;
    --dry-run)
      DRY_RUN=1
      shift
      ;;
    --list-archive)
      LIST_ARCHIVE=1
      shift
      ;;
    --build)
      BUILD_MODE="always"
      shift
      ;;
    --no-build)
      BUILD_MODE="never"
      shift
      ;;
    --web)
      WEB_MODE="always"
      shift
      ;;
    --no-web)
      WEB_MODE="never"
      shift
      ;;
    --no-go)
      NO_GO=1
      shift
      ;;
    --keep)
      KEEP_REMOTE=1
      shift
      ;;
    --)
      shift
      while [ $# -gt 0 ]; do
        GO_TEST_ARGS+=("$1")
        shift
      done
      ;;
    *)
      GO_TEST_ARGS+=("$1")
      shift
      ;;
  esac
done

ROOT="$(git rev-parse --show-toplevel 2>/dev/null || (cd "$(dirname "$0")/.." && pwd))"
cd "${ROOT}"

WEB_FILES_COUNT=0
CHANGED_HAS_GO=0

if [ "${CHANGED_ONLY}" -eq 1 ]; then
  if ! git rev-parse --verify --quiet "${BASE_REF}^{commit}" >/dev/null; then
    printf 'Error: --base ref %q does not resolve to a valid git commit\n' "${BASE_REF}" >&2
    exit 2
  fi
  CHANGED_JSON="$(python3 - "${BASE_REF}" <<'PY'
import json, os, subprocess, sys

base_ref = sys.argv[1]

def git_nul_paths(*args):
    p = subprocess.run(["git", "-c", "core.quotePath=false", *args], stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    if p.returncode != 0:
        raise SystemExit(p.stderr.decode("utf-8", errors="replace").strip() or f"git {' '.join(args)} failed")
    return [item.decode("utf-8", errors="surrogateescape") for item in p.stdout.split(b"\0") if item]

merge_base = base_ref
p_mb = subprocess.run(["git", "merge-base", "HEAD", base_ref], stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
if p_mb.returncode == 0 and p_mb.stdout.strip():
    merge_base = p_mb.stdout.strip()

files = set()
files.update(git_nul_paths("diff", "--no-renames", "--name-only", "-z", merge_base, "HEAD"))
files.update(git_nul_paths("diff", "--no-renames", "--name-only", "-z", "--cached"))
files.update(git_nul_paths("diff", "--no-renames", "--name-only", "-z"))
files.update(git_nul_paths("ls-files", "--others", "--exclude-standard", "-z"))

all_go = False
go_pkgs = set()
web_test_files = []

for f in sorted(files):
    norm = f.replace("\\", "/")
    if norm in ("go.mod", "go.sum"):
        all_go = True
    if norm.startswith("web/"):
        web_test_files.append(norm)
    if not norm.endswith(".go"):
        continue
    d = os.path.dirname(norm)
    if not d:
        if os.path.isdir(".") and any(x.endswith(".go") for x in os.listdir(".")):
            go_pkgs.add(".")
        continue
    if d.startswith(("cmd/", "internal/", "scripts/")) and os.path.isdir(d):
        if any(x.endswith(".go") for x in os.listdir(d)):
            go_pkgs.add("./" + d)

if all_go:
    merged = {"./cmd/clowder", "./cmd/clowder-desktop", "./internal/..."}
    for pkg in go_pkgs:
        if pkg == "./internal" or pkg.startswith("./internal/"):
            continue
        merged.add(pkg)
    pkgs = sorted(merged)
else:
    pkgs = sorted(go_pkgs)

print(json.dumps({
    "base": base_ref,
    "mergeBase": merge_base[:12],
    "allGo": all_go,
    "pkgs": pkgs,
    "webFiles": web_test_files,
}))
PY
)"
  CHANGED_PKGS=()
  while IFS= read -r line; do
    [ -n "${line}" ] && CHANGED_PKGS+=("${line}")
  done < <(python3 -c 'import json, sys; d = json.loads(sys.argv[1]); print("\n".join(d["pkgs"]))' "${CHANGED_JSON}")

  WEB_FILES_COUNT="$(python3 -c 'import json, sys; print(len(json.loads(sys.argv[1])["webFiles"]))' "${CHANGED_JSON}")"
  if [ "${#CHANGED_PKGS[@]}" -gt 0 ]; then
    CHANGED_HAS_GO=1
    printf '[test-windows-changed] Selected %d Go package(s) vs %s: %s\n' "${#CHANGED_PKGS[@]}" "${BASE_REF}" "${CHANGED_PKGS[*]}"
    GO_TEST_ARGS+=("${CHANGED_PKGS[@]}")
  fi
  if [ "${WEB_FILES_COUNT}" -gt 0 ] && [ "${WEB_MODE}" != "never" ]; then
    printf '[test-windows-changed] Selected native Windows web tests (%d web file(s) changed vs %s).\n' "${WEB_FILES_COUNT}" "${BASE_REF}"
  fi
fi

if [ "${DRY_RUN}" -eq 0 ] && [ "${LIST_ARCHIVE}" -eq 0 ] && [ -z "${WIN_HOST}" ]; then
  cat >&2 <<EOF
Error: remote Windows SSH host is not configured.
Pass --host <ssh-host>, set WIN_TEST_HOST, or create ${CONFIG_FILE}:
  WIN_TEST_HOST=<ssh-host>
  WIN_TEST_JUMP=<optional-jump-host>
EOF
  exit 2
fi

HAS_CUSTOM_PKGS=0
if [ "${#GO_TEST_ARGS[@]}" -gt 0 ]; then
  for arg in "${GO_TEST_ARGS[@]}"; do
    [ -z "${arg}" ] && continue
    case "${arg}" in
      -*) ;;
      *) HAS_CUSTOM_PKGS=1 ;;
    esac
  done
fi

RUN_GO=1
if [ "${NO_GO}" -eq 1 ]; then
  RUN_GO=0
elif [ "${CHANGED_ONLY}" -eq 1 ] && [ "${CHANGED_HAS_GO}" -eq 0 ] && [ "${HAS_CUSTOM_PKGS}" -eq 0 ]; then
  RUN_GO=0
fi

RUN_WEB=0
case "${WEB_MODE}" in
  always) RUN_WEB=1 ;;
  never)  RUN_WEB=0 ;;
  auto)
    if [ "${CHANGED_ONLY}" -eq 1 ]; then
      if [ "${WEB_FILES_COUNT}" -gt 0 ]; then
        RUN_WEB=1
      fi
    elif [ "${HAS_CUSTOM_PKGS}" -eq 0 ] && [ "${RUN_GO}" -eq 1 ]; then
      RUN_WEB=1
    fi
    ;;
esac

RUN_BUILD=0
case "${BUILD_MODE}" in
  always) RUN_BUILD=1 ;;
  never)  RUN_BUILD=0 ;;
  auto)
    if [ "${CHANGED_ONLY}" -eq 0 ] && [ "${HAS_CUSTOM_PKGS}" -eq 0 ] && [ "${RUN_GO}" -eq 1 ]; then
      RUN_BUILD=1
    fi
    ;;
esac

RUN_VET=0
if [ "${CHANGED_ONLY}" -eq 0 ] && [ "${HAS_CUSTOM_PKGS}" -eq 0 ] && [ "${RUN_GO}" -eq 1 ]; then
  RUN_VET=1
fi

if [ "${CHANGED_ONLY}" -eq 1 ] && [ "${RUN_GO}" -eq 0 ] && [ "${RUN_WEB}" -eq 0 ] && [ "${RUN_BUILD}" -eq 0 ]; then
  printf '[test-windows-changed] No Go packages or web files changed relative to %s — skipping remote Windows tests.\n' "${BASE_REF}"
  exit 0
fi

if [ "${RUN_GO}" -eq 0 ] && [ "${RUN_WEB}" -eq 0 ] && [ "${RUN_BUILD}" -eq 0 ]; then
  printf 'Nothing to run (all targets skipped).\n'
  exit 0
fi

if [ "${RUN_GO}" -eq 1 ]; then
  if [ "${HAS_CUSTOM_PKGS}" -eq 0 ]; then
    GO_TEST_ARGS+=("./cmd/clowder" "./cmd/clowder-desktop" "./internal/...")
  fi

  HAS_TRIMPATH=0
  HAS_COUNT=0
  for arg in "${GO_TEST_ARGS[@]}"; do
    case "${arg}" in
      -trimpath|-trimpath=*) HAS_TRIMPATH=1 ;;
      -count|-count=*) HAS_COUNT=1 ;;
    esac
  done
  if [ "${HAS_COUNT}" -eq 0 ]; then
    GO_TEST_ARGS=("-count=1" "${GO_TEST_ARGS[@]}")
  fi
  if [ "${HAS_TRIMPATH}" -eq 0 ]; then
    GO_TEST_ARGS=("-trimpath" "${GO_TEST_ARGS[@]}")
  fi
fi

# Default to archiving all non-ignored repo files except large non-build dirs so newly added
# embedded or test assets (e.g. .agents/, build/) are synced automatically.
ARCHIVE_EXCLUDES=(site docs assets)

emit_archive_files() {
  local sep="${1:-nul}"
  local specs=()
  local filter_web_non_public=0
  if [ "${RUN_GO}" -eq 0 ] && [ "${RUN_BUILD}" -eq 0 ] && [ "${RUN_WEB}" -eq 1 ]; then
    # Web tests also scan scripts for Windows compatibility and exercise the relay dashboard.
    specs=(web scripts ':(glob)internal/**/*.html')
  else
    specs=(.)
    local dir
    for dir in "${ARCHIVE_EXCLUDES[@]}"; do
      specs+=(":(top,exclude)${dir}")
    done
    if [ "${RUN_WEB}" -eq 0 ]; then
      filter_web_non_public=1
    fi
  fi

  git ls-files -co --exclude-standard -z -- "${specs[@]}" \
    | python3 -c '
import os, sys
filter_web = sys.argv[1] == "1"
sep = b"\0" if sys.argv[2] == "nul" else b"\n"
out = sys.stdout.buffer
for p in sys.stdin.buffer.read().split(b"\0"):
    if not p or not os.path.exists(p):
        continue
    if filter_web and p.startswith(b"web/") and not p.startswith(b"web/public/"):
        continue
    out.write(p + sep)
' "${filter_web_non_public}" "${sep}"
}

if [ "${LIST_ARCHIVE}" -eq 1 ]; then
  emit_archive_files lines
  exit 0
fi

if [ "${DRY_RUN}" -eq 1 ]; then
  if [ "${RUN_GO}" -eq 1 ]; then
    printf '[dry-run] host=%s jump=%s run_vet=%d run_build=%d run_web=%d go test %s\n' \
      "${WIN_HOST:-<unset>}" "${WIN_JUMP:-<none>}" "${RUN_VET}" "${RUN_BUILD}" "${RUN_WEB}" "${GO_TEST_ARGS[*]}"
  else
    printf '[dry-run] host=%s jump=%s run_vet=%d run_build=%d run_web=%d (go test skipped)\n' \
      "${WIN_HOST:-<unset>}" "${WIN_JUMP:-<none>}" "${RUN_VET}" "${RUN_BUILD}" "${RUN_WEB}"
  fi
  exit 0
fi

SSH_ARGS=(-o BatchMode=yes -o ConnectTimeout=10)
SCP_ARGS=(-q -o BatchMode=yes -o ConnectTimeout=10)
if [ -n "${WIN_JUMP}" ]; then
  SSH_ARGS+=(-J "${WIN_JUMP}")
  SCP_ARGS+=(-o "ProxyJump=${WIN_JUMP}")
fi

RUN_ID="run-$(date +%Y%m%d-%H%M%S)-$$"
REMOTE_TAR_NAME=".clowder-win-test-${RUN_ID}.tar.gz"
LOCAL_TAR="$(mktemp "${TMPDIR:-/tmp}/clowder-win-test-${RUN_ID}.XXXXXX.tar.gz")"
cleanup() {
  rm -f "${LOCAL_TAR}"
}
trap cleanup EXIT

if [ -n "${REMOTE_DIR}" ]; then
  REMOTE_DIR_PS="${REMOTE_DIR}"
  KEEP_REMOTE=1
else
  REMOTE_DIR_PS="\$env:TEMP\\clowder-win-test\\${RUN_ID}"
fi

START_TS="$(date +%s)"
elapsed() {
  echo "$(( $(date +%s) - START_TS ))"
}

TAR_EXTRA=()
if tar --help 2>&1 | grep -q -- '--no-xattrs'; then
  TAR_EXTRA+=(--no-xattrs)
fi

emit_archive_files nul \
  | COPYFILE_DISABLE=1 tar ${TAR_EXTRA[@]+"${TAR_EXTRA[@]}"} --null -T - -czf "${LOCAL_TAR}"

TAR_KB="$(( ( $(wc -c < "${LOCAL_TAR}") + 1023 ) / 1024 ))"
printf '[%02ds] ==> Uploading sources (%d KB) to %s' "$(elapsed)" "${TAR_KB}" "${WIN_HOST}"
if [ -n "${WIN_JUMP}" ]; then
  printf ' (via %s)' "${WIN_JUMP}"
fi
printf '\n'

scp "${SCP_ARGS[@]}" "${LOCAL_TAR}" "${WIN_HOST}:${REMOTE_TAR_NAME}"

if [ "${RUN_GO}" -eq 1 ]; then
  printf '[%02ds] ==> Running native Windows go test: %s\n' "$(elapsed)" "${GO_TEST_ARGS[*]}"
fi
if [ "${RUN_WEB}" -eq 1 ]; then
  printf '[%02ds] ==> Running native Windows web tests: pnpm test\n' "$(elapsed)"
fi

if [ "${RUN_GO}" -eq 1 ]; then
  ARGS_JSON="$(python3 -c 'import json, sys; print(json.dumps(sys.argv[1:]))' "${GO_TEST_ARGS[@]}")"
else
  ARGS_JSON="[]"
fi
ENC_PS="$(python3 - "${REMOTE_DIR_PS}" "${REMOTE_TAR_NAME}" "${ARGS_JSON}" "${RUN_GO}" "${RUN_VET}" "${RUN_BUILD}" "${RUN_WEB}" "${KEEP_REMOTE}" "${RUN_ID}" <<'PY'
import base64, sys

remote_dir_expr, remote_tar_name, args_json, run_go, run_vet, run_build, run_web, keep_remote, run_id = sys.argv[1:10]
args_json_ps = args_json.replace("'", "''")
remote_tar_ps = remote_tar_name.replace("'", "''")
run_id_ps = run_id.replace("'", "''")

ps = f"""
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$OutputEncoding = [System.Text.Encoding]::UTF8
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$env:GOTOOLCHAIN = 'auto'

$srcDir = "{remote_dir_expr}"
$tarPath = Join-Path $env:USERPROFILE '{remote_tar_ps}'
$keep = {keep_remote} -eq 1
$runGo = {run_go} -eq 1
$runVet = {run_vet} -eq 1
$runBuild = {run_build} -eq 1
$runWeb = {run_web} -eq 1
$rawArgs = ConvertFrom-Json -InputObject '{args_json_ps}'
$testArgs = @($rawArgs)

$baseDir = Join-Path $env:TEMP 'clowder-win-test'
$goTmpDir = Join-Path $baseDir '{run_id_ps}-tmp'

function Remove-JunctionSafe([string]$dirPath) {{
  $nm = Join-Path $dirPath 'web\\node_modules'
  if (Test-Path -LiteralPath $nm) {{
    & cmd /c rmdir "$nm" 2>$null | Out-Null
  }}
}}

if (Test-Path -LiteralPath $baseDir) {{
  Get-ChildItem -LiteralPath $baseDir -Directory -Filter 'run-*' -ErrorAction SilentlyContinue |
    Where-Object {{ $_.FullName -ne $srcDir -and $_.FullName -ne $goTmpDir -and $_.LastWriteTime -lt (Get-Date).AddHours(-12) }} |
    ForEach-Object {{
      Remove-JunctionSafe $_.FullName
      Remove-Item -LiteralPath $_.FullName -Recurse -Force -ErrorAction SilentlyContinue
    }}
}}

$exitCode = 0
try {{
  if (Test-Path -LiteralPath $srcDir) {{
    Remove-JunctionSafe $srcDir
    Remove-Item -LiteralPath $srcDir -Recurse -Force
  }}
  New-Item -ItemType Directory -Path $srcDir -Force | Out-Null
  New-Item -ItemType Directory -Path $goTmpDir -Force | Out-Null
  $env:GOTMPDIR = $goTmpDir

  $ErrorActionPreference = 'Continue'
  & tar -xzf $tarPath -C $srcDir
  if ($LASTEXITCODE -ne 0) {{
    $exitCode = $LASTEXITCODE
  }}
  Remove-Item -LiteralPath $tarPath -Force -ErrorAction SilentlyContinue

  if ($exitCode -eq 0) {{
    Set-Location -LiteralPath $srcDir
    $hostInfo = "Windows host: $env:COMPUTERNAME | cores=$env:NUMBER_OF_PROCESSORS"
    if ($runGo -or $runBuild) {{
      $goVer = (& go version)
      $hostInfo = "$hostInfo | $goVer"
    }}
    if ($runWeb) {{
      $nodeVer = (& node --version)
      $pnpmVer = (& pnpm --version)
      $hostInfo = "$hostInfo | node $nodeVer | pnpm $pnpmVer"
    }}
    [Console]::WriteLine($hostInfo)
  }}

  if ($exitCode -eq 0 -and $runVet) {{
    [Console]::WriteLine('==> Running Windows go vet: ./cmd/clowder ./cmd/clowder-desktop ./internal/...')
    $env:CGO_ENABLED = '0'
    & go vet -trimpath ./cmd/clowder ./cmd/clowder-desktop ./internal/...
    if ($LASTEXITCODE -ne 0) {{
      $exitCode = $LASTEXITCODE
    }}
  }}

  if ($exitCode -eq 0 -and $runGo) {{
    $env:CGO_ENABLED = '0'
    $effectiveTestArgs = @($testArgs)
    $hasP = $false
    foreach ($a in $effectiveTestArgs) {{
      if ($a -eq '-p' -or $a -like '-p=*') {{ $hasP = $true; break }}
    }}
    if (-not $hasP -and ([int]$env:NUMBER_OF_PROCESSORS) -le 4) {{
      $effectiveTestArgs = @('-p', '2') + $effectiveTestArgs
    }}
    & go test @effectiveTestArgs
    if ($LASTEXITCODE -ne 0) {{
      $exitCode = $LASTEXITCODE
    }}
  }}

  if ($exitCode -eq 0 -and $runBuild) {{
    [Console]::WriteLine('==> Building Windows binaries (CGO_ENABLED=0): ./cmd/clowder ./cmd/clowder-desktop')
    $env:CGO_ENABLED = '0'
    & go build -trimpath ./cmd/clowder ./cmd/clowder-desktop
    if ($LASTEXITCODE -ne 0) {{
      $exitCode = $LASTEXITCODE
    }}
  }}

  if ($exitCode -eq 0 -and $runWeb) {{
    $webDir = Join-Path $srcDir 'web'
    $lockFile = Join-Path $webDir 'pnpm-lock.yaml'
    $lockHash = (Get-FileHash -LiteralPath $lockFile -Algorithm SHA256).Hash.Substring(0, 16).ToLower()
    $depsDir = Join-Path $baseDir "web-deps-$lockHash"
    $depsNm = Join-Path $depsDir 'node_modules'

    $depsReady = Join-Path $depsDir '.ready'
    if (-not (Test-Path -LiteralPath $depsReady)) {{
      $mtx = New-Object System.Threading.Mutex($false, "Local\ClowderWinWebDeps-$lockHash")
      $locked = $false
      try {{
        $locked = $mtx.WaitOne([TimeSpan]::FromMinutes(10))
        if (-not (Test-Path -LiteralPath $depsReady)) {{
          [Console]::WriteLine("==> Installing cached web dependencies (lock=$lockHash)...")
          if (Test-Path -LiteralPath $depsDir) {{ Remove-Item -LiteralPath $depsDir -Recurse -Force }}
          New-Item -ItemType Directory -Path $depsDir -Force | Out-Null
          Copy-Item -LiteralPath (Join-Path $webDir 'package.json') -Destination $depsDir
          Copy-Item -LiteralPath $lockFile -Destination $depsDir
          Push-Location -LiteralPath $depsDir
          & pnpm install --frozen-lockfile --ignore-scripts --config.node-linker=hoisted
          if ($LASTEXITCODE -ne 0) {{
            & pnpm install --ignore-scripts --config.node-linker=hoisted
          }}
          $installRc = $LASTEXITCODE
          Pop-Location
          if ($installRc -ne 0) {{
            Remove-Item -LiteralPath $depsDir -Recurse -Force -ErrorAction SilentlyContinue
            $exitCode = $installRc
          }} else {{
            Set-Content -LiteralPath $depsReady -Value 'ok'
          }}
        }}
      }} finally {{
        if ($locked) {{ $mtx.ReleaseMutex() }}
        $mtx.Dispose()
      }}
      Get-ChildItem -LiteralPath $baseDir -Directory -Filter 'web-deps-*' -ErrorAction SilentlyContinue |
        Where-Object {{ $_.FullName -ne $depsDir -and $_.LastWriteTime -lt (Get-Date).AddDays(-7) }} |
        Remove-Item -Recurse -Force -ErrorAction SilentlyContinue
    }}

    if ($exitCode -eq 0) {{
      $webNm = Join-Path $webDir 'node_modules'
      Remove-JunctionSafe $srcDir
      & cmd /c mklink /J "$webNm" "$depsNm" | Out-Null
      if ($LASTEXITCODE -ne 0) {{
        $exitCode = $LASTEXITCODE
      }} else {{
        [Console]::WriteLine('==> Running Windows native web tests: npm test')
        Push-Location -LiteralPath $webDir
        & npm test
        if ($LASTEXITCODE -ne 0) {{
          $exitCode = $LASTEXITCODE
        }}
        Pop-Location
      }}
    }}
  }}
}} finally {{
  Set-Location -LiteralPath $env:TEMP
  if (Test-Path -LiteralPath $tarPath) {{
    Remove-Item -LiteralPath $tarPath -Force -ErrorAction SilentlyContinue
  }}
  if (Test-Path -LiteralPath $goTmpDir) {{
    Remove-Item -LiteralPath $goTmpDir -Recurse -Force -ErrorAction SilentlyContinue
  }}
  if (-not $keep -and (Test-Path -LiteralPath $srcDir)) {{
    Remove-JunctionSafe $srcDir
    Remove-Item -LiteralPath $srcDir -Recurse -Force -ErrorAction SilentlyContinue
  }}
}}
exit $exitCode
"""

print(base64.b64encode(ps.encode("utf-16le")).decode("ascii"))
PY
)"

# Stream the base64 PowerShell payload over stdin instead of passing it directly on the SSH
# command line, because Windows OpenSSH defaults to cmd.exe (8191-char command-line limit).
LOADER_ENC="$(python3 -c 'import base64; s="& ([scriptblock]::Create([Text.Encoding]::Unicode.GetString([Convert]::FromBase64String([Console]::In.ReadToEnd().Trim()))))"; print(base64.b64encode(s.encode("utf-16le")).decode("ascii"))')"

set +e
printf '%s\n' "${ENC_PS}" \
  | ssh "${SSH_ARGS[@]}" "${WIN_HOST}" "powershell -NoProfile -OutputFormat Text -EncodedCommand ${LOADER_ENC}"
STATUS=$?
set -e

if [ "${STATUS}" -eq 0 ]; then
  printf '[%02ds] ==> Windows native tests PASSED\n' "$(elapsed)"
else
  printf '[%02ds] ==> Windows native tests FAILED (exit %d)\n' "$(elapsed)" "${STATUS}" >&2
fi
exit "${STATUS}"
