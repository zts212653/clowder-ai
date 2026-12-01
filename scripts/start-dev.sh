#!/bin/bash

# Clowder AI 启动脚本（底层实现）
# 用户入口:
#   pnpm start                         — runtime worktree 稳定启动（由 runtime-worktree.sh 注入 --prod-web）
#   pnpm start:direct                 — 当前目录稳定启动（package.json 注入 --prod-web + --profile=opensource + 非 watch API + 优先当前 .env 端口）
#   pnpm dev:direct                   — 当前目录开发模式 (next dev + 热重载，package.json 注入 --profile=opensource)
#
# 直接调用脚本:
#   ./scripts/start-dev.sh            — 开发模式 (next dev + Redis 持久化)
#   ./scripts/start-dev.sh --prod-web — API 非 watch + 前端 production build + next start
#   ./scripts/start-dev.sh --quick    — 仅跳过重复构建；不改变 dev/prod 模式
#   ./scripts/start-dev.sh --memory   — 使用内存存储 (重启丢数据)
#   ./scripts/start-dev.sh --no-redis — 同 --memory
#   ./scripts/start-dev.sh --daemon   — 后台运行 (日志输出到 cat-cafe-daemon.log)
#   ./scripts/start-dev.sh --stop     — 停止后台 daemon
#   ./scripts/start-dev.sh --status   — 查看 daemon 状态
#   ./scripts/start-dev.sh --profile=dev          — 家里开发默认值 (proxy ON, sidecar ON)
#   ./scripts/start-dev.sh --profile=production   — 日常生产 (proxy OFF, sidecar OFF, TTL=永久)
#   ./scripts/start-dev.sh --profile=opensource   — 开源演示 (proxy OFF, sidecar OFF, TTL=永久)
#   ./scripts/start-dev.sh -- --npm-registry=URL --pip-index-url=URL --hf-endpoint=URL
#                                               — 显式指定安装/模型下载镜像（仅手动 override）
#
# Profile 说明:
#   dev        — proxy ON, ASR/TTS/LLM ON, TTL=永久, redis-dev
#   production — proxy OFF, ASR/TTS/LLM OFF, TTL=永久, redis-opensource (日常生产)
#   opensource — proxy OFF, ASR/TTS/LLM OFF, TTL=永久, redis-opensource (开源演示)
#   (无)       — 保持原有行为（各项 ENABLED 默认 0）
#
# .env 中的显式值覆盖 profile 默认值。启动摘要标注每个值的来源。
#
# --prod-web 模式 (runtime-worktree.sh 自动传入):
#   - next build + next start（非 next dev）
#   - PWA / Service Worker 启用
#   - Tailscale / 局域网手机访问正常
#   - --quick 时复用上次的 .next 产物
#
# Redis 数据目录 (可通过 env 覆盖):
#   REDIS_PORT=6399
#   REDIS_PROFILE=dev
#   REDIS_DATA_DIR=~/.cat-cafe/redis-dev
#   REDIS_BACKUP_DIR=~/.cat-cafe/redis-backups/dev
# Linked / offset previews default to checkout-local .cat-cafe/redis-{profile}-{port}.
# Explicit directories without an offset retain their existing reuse behavior.

set -e
set -o pipefail

print_start_dev_usage() {
    printf '%s\n' \
        'Usage:' \
        '  ./scripts/start-dev.sh [--quick] [--memory|--no-redis] [--prod-web] [--debug]' \
        '                         [--profile=dev|production|opensource] [--daemon|-d]' \
        '                         [--allow-account-regression] (accept new account unavailability)' \
        '                         [--] [--npm-registry=URL] [--pip-index-url=URL] [--hf-endpoint=URL]' \
        '  ./scripts/start-dev.sh --stop|stop' \
        '  ./scripts/start-dev.sh --status|status' \
        '  ./scripts/start-dev.sh --help|-h|help'
}

case "${1:-}" in
    --help|-h|help)
        print_start_dev_usage
        exit 0
        ;;
esac

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROJECT_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
source "$SCRIPT_DIR/lib/node-runtime-guard.sh"
if [[ "${1:-}" != "--source-only" ]]; then
    ensure_supported_node_runtime "$0" "$@"
fi
source "$SCRIPT_DIR/lib/redis-rdb-first.sh"
source "$SCRIPT_DIR/download-source-overrides.sh"
cd "$PROJECT_DIR"

STARTUP_DISPLAY_NAME="$(node "$SCRIPT_DIR/read-deployment-default.mjs" brand.displayName)"
printf '🐱 %s 启动\n' "$STARTUP_DISPLAY_NAME"
echo "================"

# 颜色定义
RED='\033[0;31m'
GREEN='\033[0;32m'
YELLOW='\033[1;33m'
CYAN='\033[0;36m'
NC='\033[0m' # No Color

# 解析参数
QUICK_MODE=false
USE_REDIS=true
PROD_WEB=false
DEBUG_MODE=false
PROFILE=""
DAEMON_MODE=false
ALLOW_ACCOUNT_REGRESSION=false
for arg in "$@"; do
    case $arg in
        --quick|-q) QUICK_MODE=true ;;
        --memory|--no-redis) USE_REDIS=false ;;
        --prod-web) PROD_WEB=true ;;
        --debug) DEBUG_MODE=true ;;
        --profile=*) PROFILE="${arg#*=}" ;;
        --daemon|-d) DAEMON_MODE=true ;;
        --allow-account-regression) ALLOW_ACCOUNT_REGRESSION=true ;;
        --cat-cafe-daemon-token=*) ;;
        *)
            parse_manual_download_source_arg "$arg" || true
            ;;
    esac
done

# 加载环境变量 (放最前面，后续函数需要端口号)
# 优先级 (#603 .local convention):
#   .env.local source 后覆盖 .env 同名键。
#   对于 managed startup keys（端口等）：
#     默认模式: CLI env > .env.local > .env（CLI 值在 source 后恢复）
#     RESPECT_DOTENV_PORTS 模式: .env.local > .env（CLI 端口值不恢复）
#   对于其他键: .env.local > .env（无 CLI 恢复机制）
#   例外：CAT_CAFE_PROVISION_GLOBAL_SIDECAR 是 machine-global sidecar
#   owner marker，只能来自 wrapper/CLI 环境；dotenv 不得授予 ownership。
#   安全注意: .env.local 全量 source。
CLI_FRONTEND_PORT_OVERRIDE="${FRONTEND_PORT-}"
CLI_API_SERVER_PORT_OVERRIDE="${API_SERVER_PORT-}"
CLI_REDIS_PORT_OVERRIDE="${REDIS_PORT-}"
CLI_REDIS_KEY_PREFIX_OVERRIDE="${REDIS_KEY_PREFIX-}"
CLI_REDIS_DATA_DIR_OVERRIDE="${REDIS_DATA_DIR-}"
CLI_REDIS_BACKUP_DIR_OVERRIDE="${REDIS_BACKUP_DIR-}"
CLI_NEXT_PUBLIC_API_URL_OVERRIDE="${NEXT_PUBLIC_API_URL-}"
CLI_PREVIEW_GATEWAY_PORT_OVERRIDE="${PREVIEW_GATEWAY_PORT-}"
CLI_ANTHROPIC_PROXY_PORT_OVERRIDE="${ANTHROPIC_PROXY_PORT-}"
CLI_WHISPER_PORT_OVERRIDE="${WHISPER_PORT-}"
CLI_TTS_PORT_OVERRIDE="${TTS_PORT-}"
CLI_LLM_POSTPROCESS_PORT_OVERRIDE="${LLM_POSTPROCESS_PORT-}"
CLI_WORKTREE_PORT_OFFSET_OVERRIDE="${WORKTREE_PORT_OFFSET-}"
CLI_CAT_CAFE_RESPECT_DOTENV_PORTS_OVERRIDE="${CAT_CAFE_RESPECT_DOTENV_PORTS-}"
CLI_CAT_CAFE_PROVISION_GLOBAL_SIDECAR_OVERRIDE="${CAT_CAFE_PROVISION_GLOBAL_SIDECAR-}"
CLI_CAT_CAFE_RUNTIME_ROOT_OVERRIDE="${CAT_CAFE_RUNTIME_ROOT-}"
CLI_CAT_CAFE_WORKSPACE_ROOT_OVERRIDE="${CAT_CAFE_WORKSPACE_ROOT-}"
CLI_CAT_CAFE_MCP_SERVER_PATH_OVERRIDE="${CAT_CAFE_MCP_SERVER_PATH-}"
CLI_CAT_CAFE_DEPLOYMENT_ID_OVERRIDE="${CAT_CAFE_DEPLOYMENT_ID-}"
CLI_CAT_CAFE_ALPHA_COORDINATES_OVERRIDE="${CAT_CAFE_ALPHA_COORDINATES-}"
CLI_PREVIEW_EXPIRES_AT_OVERRIDE="${CAT_CAFE_PREVIEW_EXPIRES_AT-}"
CLI_PREVIEW_CLEANUP_RESULT="${CAT_CAFE_PREVIEW_CLEANUP_RESULT-}"
export -n CLI_PREVIEW_CLEANUP_RESULT
unset CAT_CAFE_PREVIEW_CLEANUP_RESULT
CLI_CAT_CAFE_ALPHA_ALLOW_EMPTY_REDIS_OVERRIDE="${CAT_CAFE_ALPHA_ALLOW_EMPTY_REDIS-}"
CLI_CAT_CAFE_RUNTIME_ARTIFACTS_VERIFIED_OVERRIDE="${CAT_CAFE_RUNTIME_ARTIFACTS_VERIFIED-}"
export -n CLI_CAT_CAFE_RUNTIME_ARTIFACTS_VERIFIED_OVERRIDE
unset CAT_CAFE_RUNTIME_ARTIFACTS_VERIFIED

clear_inherited_profile_env() {
    [ "${CAT_CAFE_STRICT_PROFILE_DEFAULTS:-0}" = "1" ] || return 0
    [ -n "$PROFILE" ] || return 0

    # Public direct-launch wrappers should honor the requested profile rather
    # than ambient Clowder AI shell exports leaked from another checkout.
    unset ANTHROPIC_PROXY_ENABLED ASR_ENABLED TTS_ENABLED LLM_POSTPROCESS_ENABLED EMBED_ENABLED AUDIO_SERVICE_ENABLED
    unset MESSAGE_TTL_SECONDS THREAD_TTL_SECONDS TASK_TTL_SECONDS SUMMARY_TTL_SECONDS
    unset REDIS_PROFILE
}

clear_inherited_profile_env

if [ -f .env ]; then
    set -a
    source .env
    set +a
fi

if [ -f .env.local ]; then
    set -a
    source .env.local
    set +a
fi

# This launcher-only proof must never be inherited by the API or an agent
# command it spawns. Dotenv cannot grant it; only the pre-dotenv wrapper can.
unset CAT_CAFE_RUNTIME_ARTIFACTS_VERIFIED
# Only this launcher can report cleanup; neither dotenv nor its children can
# claim the supervisor's per-launch result path.
unset CAT_CAFE_PREVIEW_CLEANUP_RESULT

PREFER_DOTENV_PORTS="${CLI_CAT_CAFE_RESPECT_DOTENV_PORTS_OVERRIDE:-${CAT_CAFE_RESPECT_DOTENV_PORTS:-0}}"

restore_cli_override() {
    local name="$1"
    local value="$2"
    [ -n "$value" ] || return 0
    export "$name=$value"
}

if [ "$PREFER_DOTENV_PORTS" != "1" ]; then
    restore_cli_override "FRONTEND_PORT" "$CLI_FRONTEND_PORT_OVERRIDE"
    restore_cli_override "API_SERVER_PORT" "$CLI_API_SERVER_PORT_OVERRIDE"
    restore_cli_override "REDIS_PORT" "$CLI_REDIS_PORT_OVERRIDE"
    restore_cli_override "REDIS_DATA_DIR" "$CLI_REDIS_DATA_DIR_OVERRIDE"
    restore_cli_override "REDIS_BACKUP_DIR" "$CLI_REDIS_BACKUP_DIR_OVERRIDE"
    restore_cli_override "NEXT_PUBLIC_API_URL" "$CLI_NEXT_PUBLIC_API_URL_OVERRIDE"
    restore_cli_override "PREVIEW_GATEWAY_PORT" "$CLI_PREVIEW_GATEWAY_PORT_OVERRIDE"
    restore_cli_override "ANTHROPIC_PROXY_PORT" "$CLI_ANTHROPIC_PROXY_PORT_OVERRIDE"
    restore_cli_override "WHISPER_PORT" "$CLI_WHISPER_PORT_OVERRIDE"
    restore_cli_override "TTS_PORT" "$CLI_TTS_PORT_OVERRIDE"
    restore_cli_override "LLM_POSTPROCESS_PORT" "$CLI_LLM_POSTPROCESS_PORT_OVERRIDE"
    restore_cli_override "WORKTREE_PORT_OFFSET" "$CLI_WORKTREE_PORT_OFFSET_OVERRIDE"
fi
if [ "$CLI_CAT_CAFE_DEPLOYMENT_ID_OVERRIDE" = "alpha" ]; then
    restore_cli_override "REDIS_KEY_PREFIX" "$CLI_REDIS_KEY_PREFIX_OVERRIDE"
fi

if [ -n "$CLI_CAT_CAFE_PROVISION_GLOBAL_SIDECAR_OVERRIDE" ]; then
    export CAT_CAFE_PROVISION_GLOBAL_SIDECAR="$CLI_CAT_CAFE_PROVISION_GLOBAL_SIDECAR_OVERRIDE"
else
    unset CAT_CAFE_PROVISION_GLOBAL_SIDECAR
fi

# Runtime binary/workspace ownership belongs to the launching entrypoint. A
# checkout's dotenv may provide defaults, but must not redirect an explicit
# alpha/runtime wrapper back into another checkout after startup begins.
restore_cli_override "CAT_CAFE_RUNTIME_ROOT" "$CLI_CAT_CAFE_RUNTIME_ROOT_OVERRIDE"
restore_cli_override "CAT_CAFE_WORKSPACE_ROOT" "$CLI_CAT_CAFE_WORKSPACE_ROOT_OVERRIDE"
restore_cli_override "CAT_CAFE_MCP_SERVER_PATH" "$CLI_CAT_CAFE_MCP_SERVER_PATH_OVERRIDE"
if [ -n "$CLI_CAT_CAFE_DEPLOYMENT_ID_OVERRIDE" ]; then
    export CAT_CAFE_DEPLOYMENT_ID="$CLI_CAT_CAFE_DEPLOYMENT_ID_OVERRIDE"
else
    unset CAT_CAFE_DEPLOYMENT_ID
fi
# Only the entrypoint may make an explicit empty-Alpha-data decision. A stale
# checkout dotenv must not turn a guarded migration into an empty launch.
if [ -n "$CLI_CAT_CAFE_ALPHA_ALLOW_EMPTY_REDIS_OVERRIDE" ]; then
    export CAT_CAFE_ALPHA_ALLOW_EMPTY_REDIS="$CLI_CAT_CAFE_ALPHA_ALLOW_EMPTY_REDIS_OVERRIDE"
else
    unset CAT_CAFE_ALPHA_ALLOW_EMPTY_REDIS
fi

# A named Alpha tuple belongs to the pre-dotenv canonical launcher. Dotenv
# cannot mint one or redirect its current build, roots, ports or disabled sidecars.
if [ -n "$CLI_CAT_CAFE_ALPHA_COORDINATES_OVERRIDE" ]; then
    NAMED_ALPHA_EXPORTS="$(node "$SCRIPT_DIR/lib/alpha-coordinates.mjs" env \
        --record "$CLI_CAT_CAFE_ALPHA_COORDINATES_OVERRIDE" --installation-root "$PROJECT_DIR")" || exit 2
    while IFS=$'\t' read -r coordinate_key coordinate_value; do
        export "$coordinate_key=$coordinate_value"
    done <<< "$NAMED_ALPHA_EXPORTS"
    unset NAMED_ALPHA_EXPORTS
else
    unset CAT_CAFE_ALPHA_COORDINATES
fi

is_linked_git_worktree() {
    local git_dir common_dir
    git_dir="$(git -C "$PROJECT_DIR" rev-parse --absolute-git-dir 2>/dev/null)" || return 1
    common_dir="$(git -C "$PROJECT_DIR" rev-parse --path-format=absolute --git-common-dir 2>/dev/null)" || return 1
    [ "$git_dir" != "$common_dir" ]
}

is_official_runtime_data_owner() {
    [ "$PROD_WEB" = "true" ] || return 1
    if [ -n "$CLI_CAT_CAFE_DEPLOYMENT_ID_OVERRIDE" ] && [ "$CLI_CAT_CAFE_DEPLOYMENT_ID_OVERRIDE" != "runtime" ]; then
        return 1
    fi
    [ -n "$CLI_CAT_CAFE_RUNTIME_ROOT_OVERRIDE" ] || return 1

    local runtime_root project_root
    runtime_root="$(cd "$CLI_CAT_CAFE_RUNTIME_ROOT_OVERRIDE" 2>/dev/null && pwd -P)" || return 1
    project_root="$(cd "$PROJECT_DIR" 2>/dev/null && pwd -P)" || return 1
    [ "$runtime_root" = "$project_root" ]
}

# Runtime-launched tools inherit its environment, not its deployment identity.
# Use the same launch ownership check as data isolation before daemon identity,
# Redis owner registration and API children consume this value.
if [ "${CAT_CAFE_DEPLOYMENT_ID:-}" = "runtime" ] && ! is_official_runtime_data_owner; then
    unset CAT_CAFE_DEPLOYMENT_ID
fi

DEVELOPMENT_DATA_ROOT_ISOLATED=false
apply_development_data_root_isolation() {
    # The official runtime is itself a linked worktree, but it owns the user's
    # canonical data root. Every other linked/offset development checkout must
    # replace ambient shell state with checkout-local persistence before any
    # service starts, so a managed runner cannot join production SQLite files.
    is_official_runtime_data_owner && return 0

    if is_linked_git_worktree || [ "${WORKTREE_PORT_OFFSET:-0}" != "0" ]; then
        local isolated_root="$PROJECT_DIR/.cat-cafe"
        if [ -L "$isolated_root" ]; then
            echo "[start-dev] checkout-local data root must not be a symlink: $isolated_root" >&2
            return 2
        fi
        export CAT_CAFE_DATA_DIR="$isolated_root"
        DEVELOPMENT_DATA_ROOT_ISOLATED=true
    fi
}

apply_development_data_root_isolation

# Named Alpha already validates its fixed process/directory identity before
# every Redis command. Preserve that owner instead of adding a second reader.
PREVIEW_REDIS_DIRECTORY_CHECK=false
PREVIEW_REDIS_SOCKET=""
PREVIEW_REDIS_ENDPOINT_MODE=""
if [ "$DEVELOPMENT_DATA_ROOT_ISOLATED" = true ] && [ -z "${CAT_CAFE_ALPHA_COORDINATES:-}" ]; then
    PREVIEW_REDIS_DIRECTORY_CHECK=true
fi

# === F182 大赛 / 多 worktree 并发：WORKTREE_PORT_OFFSET 派生 + 主动覆盖 ===
# 砚砚 review: cat-cafe/docs/plans/2026-04-30-worktree-port-offset.md
# OFFSET 非 0 时主动覆盖（不是检查）：
#   - 端口派生值优先级高于 .env.local + CAT_CAFE_RESPECT_DOTENV_PORTS
#   - Sidecar **强制 export 0**（不依赖用户配置 — 否则 profile=dev 会重置回 1，砚砚 review P1-1）
#   - REDIS_DATA_DIR / REDIS_BACKUP_DIR **unset** 让后续 default_redis_*_dir 用新 port 重派生（P1-2）
apply_worktree_port_offset() {
    local offset="${WORKTREE_PORT_OFFSET:-0}"
    [ "$offset" = "0" ] && return 0

    local script_dir
    script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
    # 云端 Codex P1（双重）：
    #   1. stderr 不能合并进 eval 输入（Node warning / NODE_OPTIONS 输出会被当 shell 代码）
    #   2. set -e 下命令替换非零退出会立即 shell exit，不让后续 if 检查到 — 必须用
    #      `if ! cmd` 包裹（if 内部不触发 set -e exit），不能用 `cmd; status=$?` 两步
    local derive_stdout derive_stderr_file
    # 云端 Codex P1：BSD/macOS mktemp 要求 X 必须在末尾，`.XXXXXX.stderr` 会被拒
    # （too few X's in template）。用完整路径写法两边兼容。
    derive_stderr_file="$(mktemp "${TMPDIR:-/tmp}/derive-worktree-ports.XXXXXX")"
    if ! derive_stdout="$(node "$script_dir/derive-worktree-ports.mjs" "$offset" 2>"$derive_stderr_file")"; then
        local derive_stderr
        derive_stderr="$(cat "$derive_stderr_file")"
        rm -f "$derive_stderr_file"
        echo "[start-dev] WORKTREE_PORT_OFFSET=$offset 派生失败: ${derive_stderr:-<no stderr>}" >&2
        exit 2
    fi
    # 透传 stderr（Node warning 等让用户看见，但不进 eval）
    if [ -s "$derive_stderr_file" ]; then
        cat "$derive_stderr_file" >&2
    fi
    rm -f "$derive_stderr_file"

    # 派生值压过 .env.local 任何残留（LL-015 防回归）
    # 只 eval stdout，stderr 已分离（防命令注入）
    eval "$derive_stdout"
    export REDIS_URL="redis://localhost:${REDIS_PORT}"

    # 圣域防御（defense-in-depth — derive-worktree-ports.mjs 已挡）
    if [ "$REDIS_PORT" = "6399" ]; then
        echo "[start-dev] 拒绝使用 production data boundary 6399！" >&2
        exit 2
    fi

    # === 主动 export sidecar 禁用（砚砚 review P1-1）===
    # resolve_config (line 274) 优先级：env_val > _PROF_ > 默认。
    # 主动 export 0 → resolve_config 看到非空 env_val → 保留 0，不被 profile=dev 重置回 1
    # EMBED_ENABLED + EMBED_MODE 双保险（derive_embed_enabled line 333 的两条派生路径）
    export ANTHROPIC_PROXY_ENABLED=0
    export ASR_ENABLED=0
    export TTS_ENABLED=0
    export LLM_POSTPROCESS_ENABLED=0
    export EMBED_ENABLED=0
    export EMBED_MODE=off
    export AUDIO_SERVICE_ENABLED=0
    # PREVIEW_GATEWAY_PORT=0 让 kill_managed_ports (line 619) 不去碰 4100 端口
    export PREVIEW_GATEWAY_PORT=0

    # === Redis data/backup dir 重派生（砚砚 review P1-2）===
    # unset 让 line 380/388 的 default_redis_*_dir(profile, port) 用新派生的 REDIS_PORT 重派生
    # 同时 unset CLI_*_OVERRIDE 防 line 377/385 复活 .env.local 旧值
    unset REDIS_DATA_DIR REDIS_BACKUP_DIR
    unset CLI_REDIS_DATA_DIR_OVERRIDE CLI_REDIS_BACKUP_DIR_OVERRIDE

    echo "[start-dev] WORKTREE_PORT_OFFSET=$offset → REDIS_PORT=$REDIS_PORT REDIS_URL=$REDIS_URL API=$API_SERVER_PORT WEB=$FRONTEND_PORT API_URL=$NEXT_PUBLIC_API_URL"
    echo "[start-dev] WORKTREE_PORT_OFFSET=$offset → sidecar 全禁用 + Redis dir 待 default_redis_*_dir 重派生"
}

apply_worktree_port_offset

apply_manual_download_source_overrides

default_redis_port() {
    if [ "$PROD_WEB" = true ] && [ "$DEVELOPMENT_DATA_ROOT_ISOLATED" != true ]; then
        echo "6399"
    else
        echo "6398"
    fi
}

normalize_raw_dev_redis_defaults() {
    [ "$USE_REDIS" = true ] || return 0
    [ "$PROD_WEB" = false ] || return 0
    [ "$PREFER_DOTENV_PORTS" = "1" ] && return 0
    [ -n "$CLI_REDIS_PORT_OVERRIDE" ] && return 0
    [ "${REDIS_PORT:-}" = "6399" ] || return 0

    REDIS_PORT="6398"
    case "${REDIS_URL:-}" in
        ""|"redis://127.0.0.1:6399"|"redis://localhost:6399")
            REDIS_URL="redis://127.0.0.1:6398"
            ;;
    esac
}

# Profile 默认值（env 变量优先，profile 作 fallback）
apply_profile_defaults() {
    local profile="${1:-unprofiled}"
    # Clear previous profile state
    unset _PROF_ANTHROPIC_PROXY_ENABLED _PROF_ASR_ENABLED _PROF_TTS_ENABLED
    unset _PROF_LLM_POSTPROCESS_ENABLED _PROF_AUDIO_SERVICE_ENABLED _PROF_REDIS_PROFILE
    unset _PROF_MESSAGE_TTL_SECONDS _PROF_THREAD_TTL_SECONDS
    unset _PROF_TASK_TTL_SECONDS _PROF_SUMMARY_TTL_SECONDS
    local defaults key value
    defaults="$(node "$SCRIPT_DIR/read-deployment-default.mjs" --startup-profile "$profile" posix --shell)" || return 1
    while IFS='=' read -r key value; do
        printf -v "_PROF_${key}" '%s' "$value"
    done <<< "$defaults"
}

apply_profile_defaults "$PROFILE" || exit 1

# resolve_config: env override > profile default (sets var + _SRC_ annotation)
# Usage: resolve_config "VAR_NAME" — sets VAR_NAME and _SRC_VAR_NAME in current shell
resolve_config() {
    local var_name="$1"
    local prof_var="_PROF_${var_name}"
    local env_val="${!var_name}"
    local prof_val="${!prof_var}"
    if [ -n "$env_val" ]; then
        eval "_SRC_${var_name}=\".env override\""
    elif [ -n "$prof_val" ]; then
        if [ -n "$PROFILE" ]; then
            eval "_SRC_${var_name}=\"profile default ($PROFILE)\""
        else
            eval "_SRC_${var_name}=\"built-in default\""
        fi
        eval "${var_name}=\"${prof_val}\""
    else
        eval "_SRC_${var_name}=\"built-in default\""
    fi
}

# print_config_summary: display each profile-aware config with its source
print_config_summary() {
    echo "  配置来源："
    local key src_var val source
    for key in ANTHROPIC_PROXY_ENABLED ASR_ENABLED TTS_ENABLED LLM_POSTPROCESS_ENABLED \
               EMBED_ENABLED AUDIO_SERVICE_ENABLED \
               MESSAGE_TTL_SECONDS THREAD_TTL_SECONDS TASK_TTL_SECONDS SUMMARY_TTL_SECONDS \
               REDIS_PROFILE; do
        val="${!key}"
        src_var="_SRC_${key}"
        source="${!src_var:-built-in default}"
        printf "    %-30s = %-10s ← %s\n" "$key" "$val" "$source"
    done
}

# Deployment defaults; explicit environment values retain precedence.
DEFAULT_API_PORT="$(node "$SCRIPT_DIR/read-deployment-default.mjs" apiPort)"
DEFAULT_WEB_PORT="$(node "$SCRIPT_DIR/read-deployment-default.mjs" webPort)"
API_PORT=${API_SERVER_PORT:-$DEFAULT_API_PORT}
WEB_PORT=${FRONTEND_PORT:-$DEFAULT_WEB_PORT}
export CAT_CAFE_RUNTIME_WEB_PORT="$WEB_PORT"
REDIS_PORT=${REDIS_PORT:-$(default_redis_port)}
normalize_raw_dev_redis_defaults
if [ "$USE_REDIS" = true ] && [ "$DEVELOPMENT_DATA_ROOT_ISOLATED" = true ] && [ "$REDIS_PORT" = "6399" ]; then
    echo '[start-dev] preview Redis cannot use production port 6399; choose a development port or WORKTREE_PORT_OFFSET' >&2
    exit 2
fi
if [ "$REDIS_PORT" = "6397" ] && [ "${CAT_CAFE_DEPLOYMENT_ID:-}" != "alpha" ]; then
    echo "[start-dev] Alpha Redis port 6397 is reserved for the Alpha deployment" >&2
    exit 2
fi

# Profile-aware config resolution
resolve_config "ANTHROPIC_PROXY_ENABLED"
resolve_config "ASR_ENABLED"
resolve_config "TTS_ENABLED"
resolve_config "LLM_POSTPROCESS_ENABLED"
resolve_config "AUDIO_SERVICE_ENABLED"
resolve_config "MESSAGE_TTL_SECONDS"
resolve_config "THREAD_TTL_SECONDS"
resolve_config "TASK_TTL_SECONDS"
resolve_config "SUMMARY_TTL_SECONDS"
resolve_config "REDIS_PROFILE"

# The unprofiled fallback values are resolved from the same deployment artifact.

derive_embed_enabled() {
    # EMBED_MODE controls the API in-process embedding mode (off/shadow/on).
    # The embedding sidecar is now managed by the API service lifecycle, so
    # start-dev no longer derives EMBED_ENABLED=1 from EMBED_MODE.
    local explicit="${EMBED_ENABLED-}"
    if [ -n "$explicit" ]; then
        _SRC_EMBED_ENABLED=".env override"
        return
    fi
    EMBED_ENABLED=0
    _SRC_EMBED_ENABLED="default 0 (sidecar managed by API lifecycle)"
}

derive_embed_enabled

preserve_explicit_service_flag_for_api() {
    local source_var="$1"
    local api_var="$2"
    local src_meta="_SRC_${source_var}"
    if [ "${!src_meta:-}" = ".env override" ] && [ -n "${!source_var:-}" ]; then
        export "${api_var}=${!source_var}"
    fi
}

if [ "${ASR_ENABLED:-0}" = "1" ] || [ "${TTS_ENABLED:-0}" = "1" ] \
   || [ "${LLM_POSTPROCESS_ENABLED:-0}" = "1" ] || [ "${EMBED_ENABLED:-0}" = "1" ] \
   || [ "${AUDIO_SERVICE_ENABLED:-0}" = "1" ]; then
    echo "[start-dev] *_ENABLED detected — transferring to API service flags; sidecar lifecycle is owned by the API startup reconciler."
fi
preserve_explicit_service_flag_for_api "ASR_ENABLED" "CAT_CAFE_SERVICE_ASR_ENABLED"
preserve_explicit_service_flag_for_api "TTS_ENABLED" "CAT_CAFE_SERVICE_TTS_ENABLED"
preserve_explicit_service_flag_for_api "LLM_POSTPROCESS_ENABLED" "CAT_CAFE_SERVICE_LLM_POSTPROCESS_ENABLED"
preserve_explicit_service_flag_for_api "EMBED_ENABLED" "CAT_CAFE_SERVICE_EMBED_ENABLED"
preserve_explicit_service_flag_for_api "AUDIO_SERVICE_ENABLED" "CAT_CAFE_SERVICE_AUDIO_ENABLED"
ASR_ENABLED=0
TTS_ENABLED=0
LLM_POSTPROCESS_ENABLED=0
EMBED_ENABLED=0
AUDIO_SERVICE_ENABLED=0

default_redis_storage_key() {
    local profile="${1:-$REDIS_PROFILE}"
    local port="${2:-$REDIS_PORT}"
    local default_port="${3:-6399}"
    if [ "$port" = "$default_port" ]; then
        printf '%s' "$profile"
    else
        printf '%s-%s' "$profile" "$port"
    fi
}

default_redis_data_dir() {
    local key root="${HOME}/.cat-cafe"
    if [ "$DEVELOPMENT_DATA_ROOT_ISOLATED" = true ]; then root="$CAT_CAFE_DATA_DIR"; fi
    key=$(default_redis_storage_key "${1:-$REDIS_PROFILE}" "${2:-$REDIS_PORT}")
    printf '%s/redis-%s' "$root" "$key"
}

default_redis_backup_dir() {
    local key root="${HOME}/.cat-cafe"
    if [ "$DEVELOPMENT_DATA_ROOT_ISOLATED" = true ]; then root="$CAT_CAFE_DATA_DIR"; fi
    key=$(default_redis_storage_key "${1:-$REDIS_PROFILE}" "${2:-$REDIS_PORT}")
    printf '%s/redis-backups/%s' "$root" "$key"
}

REDIS_STORAGE_KEY=$(default_redis_storage_key "$REDIS_PROFILE" "$REDIS_PORT")
if [ -n "$CLI_REDIS_DATA_DIR_OVERRIDE" ]; then
    REDIS_DATA_DIR="$CLI_REDIS_DATA_DIR_OVERRIDE"
elif [ -n "$CLI_REDIS_PORT_OVERRIDE" ]; then
    REDIS_DATA_DIR="$(default_redis_data_dir "$REDIS_PROFILE" "$REDIS_PORT")"
else
    REDIS_DATA_DIR=${REDIS_DATA_DIR:-"$(default_redis_data_dir "$REDIS_PROFILE" "$REDIS_PORT")"}
fi

if [ -n "$CLI_REDIS_BACKUP_DIR_OVERRIDE" ]; then
    REDIS_BACKUP_DIR="$CLI_REDIS_BACKUP_DIR_OVERRIDE"
elif [ -n "$CLI_REDIS_PORT_OVERRIDE" ]; then
    REDIS_BACKUP_DIR="$(default_redis_backup_dir "$REDIS_PROFILE" "$REDIS_PORT")"
else
    REDIS_BACKUP_DIR=${REDIS_BACKUP_DIR:-"$(default_redis_backup_dir "$REDIS_PROFILE" "$REDIS_PORT")"}
fi
if [ "$USE_REDIS" = true ] && [ "$DEVELOPMENT_DATA_ROOT_ISOLATED" = true ]; then
    printf '[start-dev] preview Redis data directory: %s\n' "$REDIS_DATA_DIR"
    printf '[start-dev] preview Redis backup directory: %s\n' "$REDIS_BACKUP_DIR"
    echo '[start-dev] same-checkout restarts reuse these paths; explicit REDIS_DATA_DIR/REDIS_BACKUP_DIR + REDIS_PORT without WORKTREE_PORT_OFFSET retain configured reuse'
fi
REDIS_DBFILE=${REDIS_DBFILE:-dump.rdb}
REDIS_PIDFILE="${REDIS_DATA_DIR}/redis-${REDIS_PORT}.pid"
REDIS_LOGFILE="${REDIS_DATA_DIR}/redis-${REDIS_PORT}.log"
STARTED_REDIS=false
REDIS_STARTUP_DATA_UNVERIFIED=false
REDIS_STARTUP_READINESS_FAILED=false
NAMED_ALPHA_REDIS_IDENTITY=""
NAMED_ALPHA_REDIS_LEASE_FILE=""
F247_CLOUD_OWNER_FILE=""
REDIS_DEV_LEASE_FILE=""
CLEANUP_RUNNING=false
MANAGED_PIDS=()
REDIS_LEASE_HELPER="$PROJECT_DIR/packages/api/scripts/redis-test-lease-cli.mjs"
# The API shutdown path closes Fastify hooks, including active audio capture
# finalization. One second was too short once Redis/telemetry cleanup preceded
# app.close(), so managed children get a bounded graceful window before KILL.
MANAGED_SHUTDOWN_GRACE_SECONDS="${MANAGED_SHUTDOWN_GRACE_SECONDS:-8}"
DAEMON_DEPLOYMENT_ID="${CAT_CAFE_DEPLOYMENT_ID:-worktree}"
DAEMON_STATE_HELPER="$SCRIPT_DIR/daemon-state.mjs"
DAEMON_LOG_FILE="${PROJECT_DIR}/cat-cafe-daemon.log"
LEGACY_DAEMON_PID_FILE="${HOME}/.cat-cafe/daemon.pid"
LEGACY_DAEMON_LOG_PATH_FILE="${HOME}/.cat-cafe/daemon.log-path"

export MESSAGE_TTL_SECONDS THREAD_TTL_SECONDS TASK_TTL_SECONDS SUMMARY_TTL_SECONDS

daemon_state() {
    local command="$1"
    shift
    node "$DAEMON_STATE_HELPER" "$command" "$@" \
        --home "$HOME" \
        --project-root "$PROJECT_DIR" \
        --deployment-id "$DAEMON_DEPLOYMENT_ID"
}

maybe_migrate_legacy_daemon_state() {
    [ "$DAEMON_DEPLOYMENT_ID" = "runtime" ] || return 0
    daemon_state migrate-legacy \
        --legacy-pid-file "$LEGACY_DAEMON_PID_FILE" \
        --legacy-log-path-file "$LEGACY_DAEMON_LOG_PATH_FILE"
}

daemon_stop_hint() {
    case "$DAEMON_DEPLOYMENT_ID" in
        runtime) printf '%s' "pnpm runtime:stop" ;;
        alpha) printf '%s' "pnpm alpha:stop" ;;
        *) printf '%s' "pnpm dev:stop" ;;
    esac
}

register_managed_pid() {
    local pid="${1:-}"
    local existing
    [ -n "$pid" ] || return 0
    for existing in "${MANAGED_PIDS[@]}"; do
        [ "$existing" = "$pid" ] && return 0
    done
    MANAGED_PIDS+=("$pid")
}

probe_port_with_lsof() {
    local port=$1
    lsof -nP -i ":$port" -sTCP:LISTEN -t >/dev/null 2>&1
}

probe_port_with_ss() {
    local port=$1
    ss -ltn "( sport = :$port )" 2>/dev/null | awk 'NR > 1 { found = 1; exit } END { exit found ? 0 : 1 }'
}

probe_port_with_nc() {
    local port=$1
    if command -v timeout >/dev/null 2>&1; then
        timeout 1 nc -z 127.0.0.1 "$port" >/dev/null 2>&1 || timeout 1 nc -z localhost "$port" >/dev/null 2>&1
    else
        nc -z 127.0.0.1 "$port" >/dev/null 2>&1 || nc -z localhost "$port" >/dev/null 2>&1
    fi
}

# Safe redis-cli ping: use timeout when available, plain redis-cli otherwise.
# macOS / minimal images may not have `timeout` (coreutils); without the guard,
# `timeout` returns 127 and healthy Redis is incorrectly seen as down.
redis_ping() {
    named_alpha_redis_is_owned || return 1
    if [ "${PREVIEW_REDIS_DIRECTORY_CHECK:-false}" = true ]; then
        [ -n "$PREVIEW_REDIS_SOCKET" ] || return 1
        [ "$(cat_cafe_redis_ping_command -s "$PREVIEW_REDIS_SOCKET" --raw ping 2>/dev/null)" = PONG ]
        return $?
    fi
    if command -v timeout >/dev/null 2>&1; then
        timeout 2 redis-cli -p "$REDIS_PORT" ping &> /dev/null
    else
        redis-cli -p "$REDIS_PORT" ping &> /dev/null
    fi
}

named_alpha_redis_is_owned() {
    [ -n "${CAT_CAFE_ALPHA_COORDINATES:-}" ] || return 0
    [ -n "$NAMED_ALPHA_REDIS_IDENTITY" ] || return 1
    node "$SCRIPT_DIR/lib/alpha-redis-process.mjs" verify \
        "$CAT_CAFE_ALPHA_COORDINATES" "$NAMED_ALPHA_REDIS_IDENTITY" >/dev/null
}

redis_startup_ping() {
    if [ -n "${CAT_CAFE_ALPHA_COORDINATES:-}" ]; then
        node "$SCRIPT_DIR/lib/alpha-redis-process.mjs" ping-ready \
            "$CAT_CAFE_ALPHA_COORDINATES" "$NAMED_ALPHA_REDIS_IDENTITY"
    else
        sleep 1
        redis_ping
    fi
}

named_alpha_capture_redis_identity() {
    [ -n "${CAT_CAFE_ALPHA_COORDINATES:-}" ] &&
        [ "$1" = "$REDIS_PORT" ] && [ "$2" = "$REDIS_DATA_DIR" ] && [ "$3" = "$REDIS_PIDFILE" ] || return 1
    NAMED_ALPHA_REDIS_IDENTITY="$(node "$SCRIPT_DIR/lib/alpha-redis-process.mjs" capture \
        "$CAT_CAFE_ALPHA_COORDINATES")" || return 1
    # Cleanup owns this proven process even if PING/AOF setup subsequently fails.
    STARTED_REDIS=true
    NAMED_ALPHA_REDIS_LEASE_FILE="$(node "$SCRIPT_DIR/lib/alpha-redis-leases.mjs" register \
        "$CAT_CAFE_ALPHA_COORDINATES" "$NAMED_ALPHA_REDIS_IDENTITY" "$$" \
        "$CLI_PREVIEW_EXPIRES_AT_OVERRIDE")" || return 1
}

remove_named_alpha_redis_lease() {
    [ -n "$NAMED_ALPHA_REDIS_LEASE_FILE" ] || return 0
    node "$SCRIPT_DIR/lib/alpha-redis-leases.mjs" remove "$NAMED_ALPHA_REDIS_LEASE_FILE" "$$" || return 1
    NAMED_ALPHA_REDIS_LEASE_FILE=""
}

# All named-Alpha Redis commands revalidate the same OS incarnation first.
# The wrapper is shell-local: it does not grant Redis access to descendants.
if [ -n "${CAT_CAFE_ALPHA_COORDINATES:-}" ]; then
    redis-cli() {
        named_alpha_redis_is_owned || { echo "[start-dev] refusing unproven named Alpha Redis command" >&2; return 1; }
        case "${@: -1}" in
            ping|PING) cat_cafe_redis_ping_command "$@" ;;
            *) command redis-cli "$@" ;;
        esac
    }
elif [ "$PREVIEW_REDIS_DIRECTORY_CHECK" = true ]; then
    redis-cli() {
        [ -n "$PREVIEW_REDIS_SOCKET" ] || { echo '[start-dev] private Redis endpoint not selected' >&2; return 1; }
        case "${@: -1}" in
            ping|PING) cat_cafe_redis_ping_command -s "$PREVIEW_REDIS_SOCKET" "$@" ;;
            *) command redis-cli -s "$PREVIEW_REDIS_SOCKET" "$@" ;;
        esac
    }
fi

register_redis_dev_lease() {
    [ "$USE_REDIS" = true ] || return 0
    case "$DAEMON_DEPLOYMENT_ID" in
        runtime|alpha) return 0 ;;
    esac
    case "$REDIS_PORT" in
        6099|6397|6398|6399|6401) return 0 ;;
    esac

    local redis_pid
    redis_pid="$(redis-cli -p "$REDIS_PORT" INFO server 2>/dev/null | tr -d '\r' | awk -F: '$1 == "process_id" { print $2; exit }')"
    if [[ ! "$redis_pid" =~ ^[0-9]+$ ]]; then
        echo -e "${RED}  ✗ 无法确认 Redis (端口 $REDIS_PORT) 的进程身份，拒绝留下无 owner 的 dev 实例${NC}" >&2
        return 1
    fi
    if ! REDIS_DEV_LEASE_FILE="$(node "$REDIS_LEASE_HELPER" register-dev --port "$REDIS_PORT" --redis-pid "$redis_pid" --data-dir "$REDIS_DATA_DIR" --owner-pid "$$" --project-root "$PROJECT_DIR")"; then
        REDIS_DEV_LEASE_FILE=""
        echo -e "${RED}  ✗ 无法登记 Redis dev owner lease，拒绝继续启动${NC}" >&2
        return 1
    fi
    echo "  ✓ Redis dev owner 已登记 (端口 $REDIS_PORT, pid $redis_pid)"
}

remove_redis_dev_lease() {
    [ -n "$REDIS_DEV_LEASE_FILE" ] || return 0
    node "$REDIS_LEASE_HELPER" remove-dev --lease-file "$REDIS_DEV_LEASE_FILE" 2>/dev/null || true
    REDIS_DEV_LEASE_FILE=""
}

probe_port_with_dev_tcp() {
    local port=$1
    # Bash-only: requires net redirections support (enabled in most mainstream builds).
    # timeout prevents WSL hangs on closed ports (no built-in /dev/tcp timeout).
    # Positional param avoids interpolating $port into bash -c command string.
    # When timeout is unavailable (stock macOS, minimal images), fall back to bare /dev/tcp.
    local timeout_cmd=""
    if command -v timeout >/dev/null 2>&1; then
        timeout_cmd="timeout 1"
    fi
    ${timeout_cmd} bash -c 'exec 3<>/dev/tcp/127.0.0.1/$1' probe "$port" >/dev/null 2>&1 \
        || ${timeout_cmd} bash -c 'exec 3<>/dev/tcp/localhost/$1' probe "$port" >/dev/null 2>&1
}

port_listen_pids() {
    local port=$1
    local pids=""

    if command -v lsof >/dev/null 2>&1; then
        pids=$(lsof -nP -i ":$port" -sTCP:LISTEN -t 2>/dev/null || true)
        if [ -n "$pids" ]; then
            printf '%s\n' "$pids"
            return 0
        fi
    fi

    if command -v ss >/dev/null 2>&1; then
        pids=$(ss -ltnp "( sport = :$port )" 2>/dev/null | awk '
            {
                while (match($0, /pid=[0-9]+/)) {
                    print substr($0, RSTART + 4, RLENGTH - 4)
                    $0 = substr($0, RSTART + RLENGTH)
                }
            }
        ' | sort -u || true)
        if [ -n "$pids" ]; then
            printf '%s\n' "$pids"
            return 0
        fi
    fi

    if command -v fuser >/dev/null 2>&1; then
        pids=$(fuser -n tcp "$port" 2>&1 | sed 's#^[^:]*:##' | grep -oE '[0-9]+' | sort -u || true)
        if [ -n "$pids" ]; then
            printf '%s\n' "$pids"
            return 0
        fi
    fi

    return 1
}

pid_cwd() {
    local pid=$1
    local cwd=""

    if [ -L "/proc/$pid/cwd" ]; then
        cwd=$(readlink "/proc/$pid/cwd" 2>/dev/null || true)
    fi

    if [ -z "$cwd" ] && command -v lsof >/dev/null 2>&1; then
        cwd=$(lsof -a -p "$pid" -d cwd -Fn 2>/dev/null | awk '/^n/ {print substr($0, 2); exit }')
    fi

    [ -n "$cwd" ] || return 1
    printf '%s\n' "$cwd"
}

path_is_within_project() {
    local path="$1"
    case "$path" in
        "$PROJECT_DIR"|"$PROJECT_DIR"/*) return 0 ;;
        *) return 1 ;;
    esac
}

guard_port_kill_ownership() {
    local port="$1"
    local name="$2"
    local pids="$3"
    local pid cwd
    local foreign=()
    local entry

    while IFS= read -r pid; do
        [ -n "$pid" ] || continue
        cwd=$(pid_cwd "$pid" || true)
        if [ -n "$cwd" ] && path_is_within_project "$cwd"; then
            continue
        fi

        if [ -n "$cwd" ]; then
            foreign+=("${pid}:${cwd}")
        else
            foreign+=("${pid}:<unknown-cwd>")
        fi
    done <<< "$pids"

    [ "${#foreign[@]}" -eq 0 ] && return 0

    echo -e "${RED}  ✗ 端口 $port ($name) 被跨 worktree 进程占用，已拒绝终止：${NC}"
    for entry in "${foreign[@]}"; do
        echo "    - $entry"
    done
    echo "  为避免误杀 runtime/alpha，请改用隔离端口（例如 3201/3202）或先停止其真实 owner。"
    return 1
}

port_is_listening() {
    local port=$1

    if command -v lsof >/dev/null 2>&1 && probe_port_with_lsof "$port"; then
        return 0
    fi
    if command -v ss >/dev/null 2>&1 && probe_port_with_ss "$port"; then
        return 0
    fi
    if command -v nc >/dev/null 2>&1 && probe_port_with_nc "$port"; then
        return 0
    fi
    if probe_port_with_dev_tcp "$port"; then
        return 0
    fi

    return 1
}

list_child_pids() {
    local pid=$1
    command -v pgrep >/dev/null 2>&1 || return 0
    pgrep -P "$pid" 2>/dev/null || true
}

terminate_pid_tree_with_signal() {
    local signal="$1"
    local pid="$2"
    local child

    [ -n "$pid" ] || return 0
    kill -0 "$pid" 2>/dev/null || return 0

    while IFS= read -r child; do
        [ -n "$child" ] || continue
        terminate_pid_tree_with_signal "$signal" "$child"
    done < <(list_child_pids "$pid")

    kill "-$signal" "$pid" 2>/dev/null || true
}

process_started_at() {
    ps -p "$1" -o lstart= 2>/dev/null | awk '{ $1 = $1; print }' || true
}

# "<pid> <start time>" for every descendant of the given roots, from one read of the process table so
# TERM is not delayed per process; the start time keeps a pid recycled during the grace from being signalled.
list_descendant_identities() {
    ps -A -o pid=,ppid=,lstart= 2>/dev/null | awk -v roots="$*" '
        {
            pid = $1
            parent = $2
            $1 = ""
            $2 = ""
            $0 = $0
            $1 = $1
            started[pid] = $0
            children[parent] = children[parent] " " pid
        }
        END {
            count = split(roots, queue, " ")
            for (head = 1; head <= count; head++) {
                found = split(children[queue[head]], kids, " ")
                for (i = 1; i <= found; i++) {
                    if (kids[i] in seen) continue
                    seen[kids[i]] = 1
                    print kids[i] " " started[kids[i]]
                    queue[++count] = kids[i]
                }
            }
        }
    ' || true
}

terminate_managed_pids() {
    local pid
    local started
    local entry
    local signaled=false
    local descendants=()
    if [ "${#MANAGED_PIDS[@]}" -gt 0 ]; then
        while IFS= read -r entry; do
            descendants+=("$entry")
        done < <(list_descendant_identities "${MANAGED_PIDS[@]}")
    fi
    for pid in "${MANAGED_PIDS[@]}"; do
        if kill -0 "$pid" 2>/dev/null; then
            signaled=true
        fi
        terminate_pid_tree_with_signal TERM "$pid"
    done
    if [ "$signaled" = true ]; then
        sleep "$MANAGED_SHUTDOWN_GRACE_SECONDS"
    fi
    for pid in "${MANAGED_PIDS[@]}"; do
        if kill -0 "$pid" 2>/dev/null; then
            terminate_pid_tree_with_signal KILL "$pid"
        fi
    done
    # A child still draining (next-server waiting on open browser connections) outlives a parent
    # that exited on TERM; reparented to init, the walk above no longer reaches it.
    for entry in ${descendants[@]+"${descendants[@]}"}; do
        pid=${entry%% *}
        started=${entry#* }
        if [ "$(process_started_at "$pid")" = "$started" ]; then
            terminate_pid_tree_with_signal KILL "$pid"
        fi
    done
    MANAGED_PIDS=()
}

# 杀掉占用端口的进程
kill_port() {
    local port=$1
    local name=$2
    local pids
    pids=$(port_listen_pids "$port" || true)
    if [ -n "$pids" ]; then
        if [ "$DAEMON_DEPLOYMENT_ID" = "runtime" ] || [ -n "${CAT_CAFE_ALPHA_COORDINATES:-}" ]; then
            echo -e "${RED}  ✗ 端口 $port ($name) 已被进程占用；runtime 入口没有该进程的受管归属，已拒绝终止：${NC}"
            echo "$pids" | sed 's/^/    - pid /'
            echo "  请先确认占用来源；受管实例请使用 pnpm runtime:restart。"
            return 1
        fi
        guard_port_kill_ownership "$port" "$name" "$pids" || return 1
        echo -e "${YELLOW}  端口 $port ($name) 被占用，正在终止进程...${NC}"
        echo "$pids" | xargs kill 2>/dev/null || true
        sleep 1
        # 确认已死
        pids=$(port_listen_pids "$port" || true)
        if [ -n "$pids" ]; then
            echo -e "${YELLOW}  强制终止...${NC}"
            echo "$pids" | xargs kill -9 2>/dev/null || true
            sleep 1
        fi
        pids=$(port_listen_pids "$port" || true)
        if [ -n "$pids" ]; then
            echo -e "${RED}  ✗ 端口 $port 仍被占用，无法继续启动 $name${NC}"
            return 1
        fi
        echo -e "${GREEN}  ✓ 端口 $port 已释放${NC}"
    fi
}

kill_managed_ports() {
    local preview_gateway_port="${PREVIEW_GATEWAY_PORT:-4100}"

    kill_port $API_PORT "API"
    kill_port $WEB_PORT "Frontend"
    if [ "$preview_gateway_port" != "0" ]; then
        kill_port $preview_gateway_port "Preview Gateway"
    fi
    if [ "${ANTHROPIC_PROXY_ENABLED:-0}" = "1" ]; then
        [ "${ANTHROPIC_PROXY_ENABLED:-1}" != "0" ] && [ "${ANTHROPIC_PROXY_ENABLED:-1}" != "0" ] && kill_port ${ANTHROPIC_PROXY_PORT:-9877} "Proxy"
    fi
    # Sidecar ports are owned by the API startup reconciler now. start-dev no
    # longer direct-spawns them, so stopping the API process is the lifecycle
    # boundary this script owns.
}

# 轮询等待端口监听（ML 模型加载需要时间）
# 用法: wait_for_port <port> <name> [max_seconds=15]
wait_for_port() {
    local port=$1
    local name=$2
    local max_wait=${3:-15}
    local elapsed=0
    while [ $elapsed -lt $max_wait ]; do
        if port_is_listening "$port"; then
            echo -e "${GREEN}  ✓ $name 已启动 (端口 $port, ${elapsed}s)${NC}"
            return 0
        fi
        sleep 1
        elapsed=$((elapsed + 1))
    done
    echo -e "${RED}  ✗ $name 启动超时（端口 $port, ${max_wait}s 内未监听）${NC}"
    return 1
}

wait_for_port_or_exit() {
    local port=$1
    local name=$2
    local pid=$3
    local max_wait=${4:-15}
    local elapsed=0

    while [ $elapsed -lt $max_wait ]; do
        if port_is_listening "$port"; then
            echo -e "${GREEN}  ✓ $name 已启动 (端口 $port, ${elapsed}s)${NC}"
            return 0
        fi

        if ! kill -0 "$pid" 2>/dev/null; then
            echo -e "${RED}  ✗ $name 启动失败（进程已退出，端口 $port 未监听）${NC}"
            return 1
        fi

        sleep 1
        elapsed=$((elapsed + 1))
    done

    echo -e "${RED}  ✗ $name 启动超时（端口 $port, ${max_wait}s 内未监听）${NC}"
    return 1
}

# Port listen only proves the HTTP socket exists. /api/ready also fences
# startup Queue recovery and dependency health, so use it for the final claim.
wait_for_api_readiness() {
    local port=$1
    local pid=$2
    local max_wait=${3:-600}
    local elapsed=0
    local status
    while [ "$elapsed" -lt "$max_wait" ]; do
        if ! kill -0 "$pid" 2>/dev/null; then
            echo -e "${RED}  ✗ API 进程已退出，未能就绪${NC}"
            return 1
        fi
        status=$(curl --silent --max-time 2 --output /dev/null --write-out '%{http_code}' \
            "http://127.0.0.1:${port}/api/ready" 2>/dev/null || true)
        if [ "$status" = "200" ]; then
            echo -e "${GREEN}  ✓ API 已就绪 (${elapsed}s)${NC}"
            return 0
        fi
        if [ $((elapsed % 30)) -eq 0 ]; then
            echo -e "${YELLOW}  … API 已监听，仍在恢复中 (/api/ready=$status)${NC}"
        fi
        sleep 2
        elapsed=$((elapsed + 2))
    done
    echo -e "${YELLOW}  ⚠ API 在 ${max_wait}s 内未就绪；服务继续运行，请查看 /api/ready 与日志${NC}"
    return 1
}

# A listening socket is not a ready Web app. Require an HTTP response before
# publishing the F323 service fact to the exact API boot that observed it.
wait_for_frontend_readiness() {
    local port=$1
    local pid=$2
    local max_wait=${3:-60}
    local elapsed=0
    local status
    while [ "$elapsed" -lt "$max_wait" ]; do
        if ! kill -0 "$pid" 2>/dev/null; then
            echo -e "${RED}  ✗ Frontend 进程已退出，未能就绪${NC}"
            return 1
        fi
        status=$(curl --silent --max-time 2 --output /dev/null --write-out '%{http_code}' \
            "http://127.0.0.1:${port}/" 2>/dev/null || true)
        case "$status" in
            2*|3*)
                echo -e "${GREEN}  ✓ Frontend HTTP 已就绪 (${elapsed}s)${NC}"
                return 0
                ;;
        esac
        sleep 1
        elapsed=$((elapsed + 1))
    done
    echo -e "${RED}  ✗ Frontend HTTP 就绪超时 (${max_wait}s)${NC}"
    return 1
}

record_runtime_web_readiness() {
    [ -n "${CAT_CAFE_DEPLOYMENT_ID:-}" ] || return 0
    local health boot_id status payload
    health=$(curl --silent --max-time 3 "http://127.0.0.1:${API_PORT}/api/health" 2>/dev/null || true)
    boot_id=$(printf '%s' "$health" | node -e '
let body = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => { body += chunk; });
process.stdin.on("end", () => {
  try { process.stdout.write(JSON.parse(body).deploymentBootId || ""); } catch {}
});
' 2>/dev/null || true)
    if [ -z "$boot_id" ]; then
        echo -e "${YELLOW}  ⚠ 未取得 deployment boot identity；不登记 Web ready${NC}"
        return 0
    fi
    payload=$(printf '{"bootId":"%s","service":"web"}' "$boot_id")
    status=$(curl --silent --max-time 3 --output /dev/null --write-out '%{http_code}' \
        -X POST -H 'content-type: application/json' --data "$payload" \
        "http://127.0.0.1:${API_PORT}/api/runtime-deployment/readiness" 2>/dev/null || true)
    if [ "$status" != "200" ]; then
        echo -e "${YELLOW}  ⚠ Web ready 证据未持久化 (HTTP $status)；部署等待保持未知${NC}"
    fi
}

# 后台 Node dev 进程（tsx watch / next dev）在 macOS + Node 25 下若继承 TTY stdin，
# 可能在读取 fd0 时抛出 `TTY.onStreamRead` EIO。统一把后台任务 stdin 切到 /dev/null。
background_eval_with_null_stdin() {
    local launch_cmd="$1"
    (
        exec </dev/null
        eval "$launch_cmd"
    ) &
    register_managed_pid "$!"
}

api_node_env() {
    # NODE_ENV is driven by launch mode (--prod-web), not by profile.
    # Profile controls data isolation (Redis, TTLs, sidecar features);
    # --prod-web controls whether the API runs in production or dev mode.
    # dev:direct may carry --profile=opensource but is still development.
    if [ "$PROD_WEB" = true ]; then
        printf '%s' 'production'
    else
        printf '%s' 'development'
    fi
}

api_uses_no_watch() {
    if [ "${CAT_CAFE_DIRECT_NO_WATCH:-0}" = "1" ]; then
        return 0
    fi
    if [ "$PROD_WEB" = true ]; then
        return 0
    fi
    return 1
}

api_launch_command() {
    local env_prefix="NODE_ENV=$(api_node_env) "
    if [ "$DEBUG_MODE" = true ]; then
        env_prefix="${env_prefix}LOG_LEVEL=debug "
    fi
    if [ -n "$CLI_CAT_CAFE_ALPHA_COORDINATES_OVERRIDE" ]; then
        # The native launcher selects admission, not an optional inherited
        # preload. Keep this Node PID for both admission and the production API.
        printf '%s' "cd packages/api && exec env -u NODE_OPTIONS -u npm_config_node_options ${env_prefix}node dist/bootstrap/named-alpha.js"
    elif api_uses_no_watch; then
        printf '%s' "cd packages/api && exec env ${env_prefix}pnpm run start"
    else
        printf '%s' "cd packages/api && exec env ${env_prefix}pnpm run dev"
    fi
}

frontend_launch_command() {
    local web_bind="0.0.0.0"
    local dev_bind_option=""
    if [ "${CAT_CAFE_F317_LOCAL_NOTE_LAB:-0}" = "1" ] || [ -n "${CAT_CAFE_ALPHA_COORDINATES:-}" ]; then
        web_bind="127.0.0.1"
        dev_bind_option=" -H 127.0.0.1"
    fi
    if [ "$PROD_WEB" = true ]; then
        printf 'cd packages/web && pnpm run sync:vendor-assets && PORT=%s exec pnpm exec next start -p %s -H %s' "$WEB_PORT" "$WEB_PORT" "$web_bind"
    else
        printf 'cd packages/web && NODE_ENV=development NEXT_IGNORE_INCORRECT_LOCKFILE=1 PORT=%s exec pnpm exec node scripts/sync-vendor-assets.mjs --watch -- next dev -p %s%s' "$WEB_PORT" "$WEB_PORT" "$dev_bind_option"
    fi
}

web_production_build_ready() {
    [ -f "$PROJECT_DIR/packages/web/.next/BUILD_ID" ]
}

# 清理缓存
# --prod-web + --quick: 保留 .next production 产物以便秒启动
clean_cache() {
    if [ "$PROD_WEB" = true ] && [ "$QUICK_MODE" = true ]; then
        echo ""
        echo -e "${YELLOW}保留 .next 产物 (--prod-web --quick)${NC}"
        return
    fi

    echo ""
    echo -e "${CYAN}清理缓存...${NC}"

    # Next.js 缓存 — 这是最容易出问题的
    if [ -d "packages/web/.next" ]; then
        /bin/rm -rf packages/web/.next
        echo -e "${GREEN}  ✓ 清理 .next 缓存${NC}"
    fi

    # Next.js tsbuildinfo
    if [ -f "packages/web/tsconfig.tsbuildinfo" ]; then
        /bin/rm -f packages/web/tsconfig.tsbuildinfo
        echo -e "${GREEN}  ✓ 清理 web tsconfig.tsbuildinfo${NC}"
    fi
}

verified_runtime_artifacts_for_current_tree() {
    [ "$PROD_WEB" = true ] && \
    [ "$CLI_CAT_CAFE_RUNTIME_ARTIFACTS_VERIFIED_OVERRIDE" = "1" ] && \
    [ "$CLI_CAT_CAFE_DEPLOYMENT_ID_OVERRIDE" = "runtime" ] && \
    is_official_runtime_data_owner
}

reuse_verified_runtime_artifacts() {
    if verified_runtime_artifacts_for_current_tree; then
        QUICK_MODE=true
    fi
}

# 清理与 pnpm 工作区冲突的 npm lockfile（会触发 Next 错误 patch 逻辑）
sanitize_lockfiles() {
    local web_lock="${1:-packages/web/package-lock.json}"
    if [ -f "$web_lock" ]; then
        /bin/rm -f "$web_lock"
        echo -e "${YELLOW}  ⚠ 已移除 $web_lock (pnpm 工作区应使用 pnpm-lock.yaml)${NC}"
    fi
}

ensure_redis_dirs() {
    if [ "$DEVELOPMENT_DATA_ROOT_ISOLATED" = true ]; then
        local defaults=()
        # Explicit directory selections retain their existing semantics. Only
        # implicit checkout defaults must never redirect into an old shared root.
        if [ "$REDIS_DATA_DIR" = "$(default_redis_data_dir)" ]; then defaults+=("$REDIS_DATA_DIR"); fi
        if [ "$REDIS_BACKUP_DIR" = "$(default_redis_backup_dir)" ]; then defaults+=("$REDIS_BACKUP_DIR"); fi
        node - "$PROJECT_DIR" "${defaults[@]}" <<'NODE' || return $?
const { lstatSync, realpathSync } = require('node:fs');
const { resolve, relative, join, sep } = require('node:path');
const project = resolve(process.argv[2]);
try {
    const physical = realpathSync(project);
    for (const directory of process.argv.slice(3)) {
        const path = relative(project, resolve(directory));
        if (!path.startsWith(`.cat-cafe${sep}`)) throw new Error(`outside checkout data root: ${directory}`);
        let current = physical;
        for (const part of path.split(sep)) {
            current = join(current, part);
            try {
                if (lstatSync(current).isSymbolicLink()) throw new Error(`symlink: ${current}`);
            } catch (error) {
                if (error.code !== 'ENOENT') throw error;
            }
        }
    }
} catch (error) {
    console.error(`[start-dev] preview Redis default refused (${error.message}); choose a real checkout-local directory or configure an explicit reuse path`);
    process.exitCode = 2;
}
NODE
    fi
    mkdir -p "$REDIS_DATA_DIR" "$REDIS_BACKUP_DIR"
}

file_size_bytes() {
    local path="$1"
    [ -f "$path" ] || {
        echo "0"
        return 0
    }

    if stat -f '%z' "$path" >/dev/null 2>&1; then
        stat -f '%z' "$path"
        return 0
    fi

    if stat -c '%s' "$path" >/dev/null 2>&1; then
        stat -c '%s' "$path"
        return 0
    fi

    wc -c < "$path" | tr -d ' '
}

file_mtime_epoch() {
    local path="$1"
    [ -e "$path" ] || {
        echo "0"
        return 0
    }

    if stat -f '%m' "$path" >/dev/null 2>&1; then
        stat -f '%m' "$path"
        return 0
    fi

    if stat -c '%Y' "$path" >/dev/null 2>&1; then
        stat -c '%Y' "$path"
        return 0
    fi

    echo "0"
}

maybe_quarantine_stale_aof_dir() {
    [ "${CAT_CAFE_DISABLE_STALE_AOF_GUARD:-0}" = "1" ] && return 0

    local dump_path="$REDIS_DATA_DIR/$REDIS_DBFILE"
    local append_dir_name="${REDIS_APPEND_DIR:-appendonlydir}"
    local append_dir_path="$REDIS_DATA_DIR/$append_dir_name"

    [ -f "$dump_path" ] || return 0
    [ -d "$append_dir_path" ] || return 0

    local dump_size
    dump_size=$(file_size_bytes "$dump_path")
    # 小数据集不做自动隔离，避免误判。
    [ "${dump_size:-0}" -ge 1048576 ] || return 0

    local total_aof_size=0
    local latest_aof_mtime=0
    local aof_file_count=0
    local aof_incr_count=0
    local largest_base_size=0
    local file size mtime
    while IFS= read -r file; do
        [ -n "$file" ] || continue
        size=$(file_size_bytes "$file")
        mtime=$(file_mtime_epoch "$file")
        total_aof_size=$((total_aof_size + size))
        aof_file_count=$((aof_file_count + 1))
        [ "$mtime" -gt "$latest_aof_mtime" ] && latest_aof_mtime="$mtime"
        case "$(basename "$file")" in
            *.incr.aof) aof_incr_count=$((aof_incr_count + 1)) ;;
            *.base.rdb|*.base.aof)
                [ "$size" -gt "$largest_base_size" ] && largest_base_size="$size"
                ;;
        esac
    done < <(find "$append_dir_path" -type f -name 'appendonly.aof*' 2>/dev/null || true)

    [ "$aof_file_count" -gt 0 ] || return 0

    local stale_detected=false
    local ratio_threshold="${CAT_CAFE_STALE_AOF_RATIO_THRESHOLD:-100}"
    local base_ratio=0
    if [ "$largest_base_size" -gt 0 ]; then
        base_ratio=$((dump_size / largest_base_size))
        # 以 base 为准：dump 至少比 base 大 100 倍，视为明显脱节。
        [ "$base_ratio" -ge "$ratio_threshold" ] && stale_detected=true
    elif [ "$total_aof_size" -le 131072 ]; then
        # 没有 base 文件时仅在 AOF 总体极小才兜底触发。
        stale_detected=true
    fi

    [ "$stale_detected" = true ] || return 0

    local dump_mtime
    dump_mtime=$(file_mtime_epoch "$dump_path")
    [ "$dump_mtime" -gt 0 ] || return 0
    [ "$latest_aof_mtime" -gt 0 ] || return 0
    # dump 比 AOF 至少新 10 分钟，规避同一时段写入噪音。
    [ $((dump_mtime - latest_aof_mtime)) -ge 600 ] || return 0

    ensure_redis_dirs
    local stamp quarantine
    stamp=$(date '+%Y%m%d-%H%M%S')
    quarantine="$REDIS_BACKUP_DIR/stale-aof-${REDIS_STORAGE_KEY}-${stamp}"

    if mv "$append_dir_path" "$quarantine" 2>/dev/null; then
        echo -e "${YELLOW}  ⚠ 检测到可疑 stale AOF：已隔离 $append_dir_name → $quarantine${NC}"
        echo -e "${YELLOW}    条件: dump=${dump_size}B, aof=${total_aof_size}B, base=${largest_base_size}B, ratio=${base_ratio}x, incr=${aof_incr_count}, AOF 旧于 dump${NC}"
    else
        echo -e "${YELLOW}  ⚠ 检测到可疑 stale AOF，但隔离失败: $append_dir_path${NC}"
        echo -e "${YELLOW}    建议手动处理后重试，避免冷启动优先加载旧 AOF${NC}"
    fi
}

prune_redis_backups() {
    # Three recent + seven daily snapshots + the oldest anchor; manual copies stay untouched.
    # A refusal preserves backups and must not prevent the application from starting/stopping.
    node "$SCRIPT_DIR/redis-backup-retention.mjs" "$REDIS_BACKUP_DIR" "$REDIS_STORAGE_KEY" --apply >/dev/null ||
        echo '[backup-retention] retained existing snapshots after a failed retention check' >&2
}

archive_redis_snapshot() {
    local reason="${1:-manual}"
    ensure_redis_dirs || return 2

    local source=""
    local dir=""
    local dbfile=""

    if redis_ping; then
        if [ "${PREVIEW_REDIS_DIRECTORY_CHECK:-false}" = true ]; then
            assert_preview_redis_runtime_dir || return 2
        fi
        redis-cli -p "$REDIS_PORT" bgsave &> /dev/null || true
        sleep 0.2
        if [ "${PREVIEW_REDIS_DIRECTORY_CHECK:-false}" = true ]; then
            # Keep the copy at the selected root even if the listener changes
            # after BGSAVE; a later CONFIG reply cannot redirect its source.
            dir="$REDIS_DATA_DIR"
        else
            dir=$(redis-cli -p "$REDIS_PORT" config get dir 2>/dev/null | sed -n '2p' || true)
        fi
        dbfile=$(redis-cli -p "$REDIS_PORT" config get dbfilename 2>/dev/null | sed -n '2p' || true)
        if [ -n "$dir" ] && [ -n "$dbfile" ]; then
            source="$dir/$dbfile"
        fi
    fi

    if [ -z "$source" ]; then
        source="$REDIS_DATA_DIR/$REDIS_DBFILE"
    fi

    if [ ! -f "$source" ]; then
        return
    fi

    local stamp
    stamp=$(date '+%Y%m%d-%H%M%S')
    local target="$REDIS_BACKUP_DIR/${REDIS_STORAGE_KEY}-${reason}-${stamp}.rdb"
    local partial=""
    if partial=$(mktemp "${target}.partial.XXXXXX" 2>/dev/null) &&
        { cp -p "$source" "$partial" 2>/dev/null || cp "$source" "$partial" 2>/dev/null; } &&
        node "$SCRIPT_DIR/redis-backup-retention.mjs" --check-snapshot "$partial" &&
        mv -f "$partial" "$target"; then
        echo -e "${GREEN}  ✓ Redis 快照归档: $target${NC}"
    else
        [ -z "$partial" ] || /bin/rm -f -- "$partial"
        echo -e "${YELLOW}  ⚠ Redis 快照归档失败，继续启动: $target${NC}"
        return 0
    fi
    prune_redis_backups
}

print_redis_runtime_info() {
    local dir dbfile appendonly dbsize
    dir=$(redis-cli -p "$REDIS_PORT" config get dir 2>/dev/null | sed -n '2p' || true)
    dbfile=$(redis-cli -p "$REDIS_PORT" config get dbfilename 2>/dev/null | sed -n '2p' || true)
    appendonly=$(redis-cli -p "$REDIS_PORT" config get appendonly 2>/dev/null | sed -n '2p' || true)
    dbsize=$(redis-cli -p "$REDIS_PORT" dbsize 2>/dev/null || echo "?")
    echo "  Redis 配置:"
    echo "    - profile:   $REDIS_PROFILE"
    echo "    - port:      $REDIS_PORT"
    echo "    - dbsize:    $dbsize"
    [ -n "$dir" ] && echo "    - dir:       $dir"
    [ -n "$dbfile" ] && echo "    - dbfilename:$dbfile"
    [ -n "$appendonly" ] && echo "    - appendonly:$appendonly"
    # Informational probes must not turn an unavailable field into startup failure.
    return 0
}

run_in_dir() {
    local dir="$1"
    shift
    (
        cd "$dir" &&
        "$@"
    )
}

run_logged_step() {
    local label="$1"
    local success_tail_lines="$2"
    shift 2

    local log_file rc
    log_file=$(mktemp "${TMPDIR:-/tmp}/cat-cafe-build-XXXXXX")

    if "$@" >"$log_file" 2>&1; then
        tail -n "$success_tail_lines" "$log_file"
        rm -f "$log_file"
        return 0
    else
        rc=$?
        echo -e "${RED}  ✗ ${label} 失败，完整日志如下：${NC}" >&2
        cat "$log_file" >&2
        echo -e "${RED}  日志文件: $log_file${NC}" >&2
        return "$rc"
    fi
}

# 构建 shared + MCP + API (tsc)；--prod-web 时额外构建 Frontend
compile_packages() {
    local package rc
    local built_packages=(shared mcp-server api)
    [ "$PROD_WEB" != true ] || built_packages+=(web)
    for package in "${built_packages[@]}"; do
        echo ""
        echo -e "${CYAN}构建 $package...${NC}"
        # Explicitly propagate failure in the new compiler shell: it does not
        # inherit the launcher's errexit, and a later echo must not hide status.
        if run_logged_step "$package 构建" 10 run_in_dir "$PROJECT_DIR/packages/$package" pnpm run build; then
            echo -e "${GREEN}  ✓ $package 构建完成${NC}"
        else
            rc=$?
            return "$rc"
        fi
    done
}

build_packages() {
    local selected_packages=shared,mcp-server,api rc
    [ "$PROD_WEB" != true ] || selected_packages+=,web
    BUILD_IDENTITY_PENDING=true
    # Preserve the public launcher and alpha coordinates; export only its
    # compiler/log functions into the awaited, independently owned POSIX group.
    export -f compile_packages run_logged_step run_in_dir
    if PROJECT_DIR="$PROJECT_DIR" PROD_WEB="$PROD_WEB" RED="$RED" GREEN="$GREEN" CYAN="$CYAN" NC="$NC" \
        node "$SCRIPT_DIR/lib/build-identity.cjs" run "$PROJECT_DIR" "$selected_packages" bash -c compile_packages; then
        rc=0
    else
        rc=$?
    fi
    BUILD_IDENTITY_PENDING=false
    return "$rc"
}

configure_mcp_server_path() {
    export CAT_CAFE_MCP_SERVER_PATH="${CAT_CAFE_MCP_SERVER_PATH:-$PROJECT_DIR/packages/mcp-server/dist/index.js}"

    if [ -f "$CAT_CAFE_MCP_SERVER_PATH" ]; then
        echo -e "${GREEN}  ✓ MCP callback path: $CAT_CAFE_MCP_SERVER_PATH${NC}"
    else
        echo -e "${YELLOW}  ⚠ MCP callback path 不存在: $CAT_CAFE_MCP_SERVER_PATH${NC}"
        echo -e "${YELLOW}    布偶猫将无法使用 cat_cafe_* MCP 工具（含权限申请）${NC}"
    fi
}

maybe_start_f247_cloud_services() {
    if [ "${CAT_CAFE_F247_CLOUD_AUTOSTART:-1}" = "0" ]; then
        echo -e "${YELLOW}  ⚠ F247 cloud supporting services auto-start disabled (CAT_CAFE_F247_CLOUD_AUTOSTART=0)${NC}"
        return 0
    fi

    local helper="$PROJECT_DIR/scripts/f247-cloud-services.mjs"
    if [ ! -f "$helper" ]; then
        return 0
    fi

    echo ""
    echo -e "${CYAN}检查 F247 云端猫 supporting services...${NC}"
    F247_CLOUD_OWNER_FILE="$(mktemp "${TMPDIR:-/tmp}/cat-cafe-f247-owner.XXXXXX")"
    rm -f "$F247_CLOUD_OWNER_FILE"
    if ! node "$helper" start --optional --owner-file="$F247_CLOUD_OWNER_FILE"; then
        node "$helper" stop-owned --owner-file="$F247_CLOUD_OWNER_FILE" >/dev/null 2>&1 || true
        rm -f "$F247_CLOUD_OWNER_FILE"
        printf '%b  ⚠ F247 cloud supporting services degraded; local %s startup will continue.%b\n' "$YELLOW" "$STARTUP_DISPLAY_NAME" "$NC"
    fi

    if is_official_runtime_data_owner; then
        node "$helper" watch --owner-file="$F247_CLOUD_OWNER_FILE" </dev/null &
        register_managed_pid "$!"
    elif [ ! -s "$F247_CLOUD_OWNER_FILE" ]; then
        rm -f "$F247_CLOUD_OWNER_FILE"
        F247_CLOUD_OWNER_FILE=""
    fi
}

print_f247_cloud_status_summary() {
    if [ "${CAT_CAFE_F247_CLOUD_AUTOSTART:-1}" = "0" ]; then
        echo "  F247 cloud: disabled (CAT_CAFE_F247_CLOUD_AUTOSTART=0)"
        return 0
    fi

    local helper="$PROJECT_DIR/scripts/f247-cloud-services.mjs"
    if [ ! -f "$helper" ]; then
        echo "  F247 cloud: unavailable (lifecycle helper missing)"
        return 0
    fi

    if node "$helper" status --summary >/dev/null 2>&1; then
        echo "  F247 cloud: healthy"
    else
        echo "  F247 cloud: degraded (run pnpm cloud:doctor for details)"
    fi
    return 0
}

# 检查/启动 Redis
# USE_REDIS=true (默认): 尝试启动 Redis, 失败则拒绝启动
# USE_REDIS=false (--memory): 跳过 Redis, 强制内存存储
assert_alpha_redis_runtime_dir() {
    [ "$DAEMON_DEPLOYMENT_ID" = "alpha" ] || return 0
    REDIS_STARTUP_DATA_UNVERIFIED=true
    local raw_dir actual_dir expected_dir appendonly_raw appendonly dump_size dbsize
    raw_dir="$(redis-cli -h 127.0.0.1 -p "$REDIS_PORT" --raw config get dir)" || {
        echo "[start-dev] cannot verify Alpha Redis data directory on port $REDIS_PORT" >&2
        return 1
    }
    actual_dir="$(printf '%s\n' "$raw_dir" | sed -n '2p' | tr -d '\r')"
    expected_dir="$(cd "$REDIS_DATA_DIR" && pwd -P)" || return 1
    if [ -z "$actual_dir" ] || [ ! -d "$actual_dir" ] || [ "$(cd "$actual_dir" && pwd -P)" != "$expected_dir" ]; then
        echo "[start-dev] Alpha Redis data directory mismatch on port $REDIS_PORT" >&2
        return 1
    fi
    appendonly_raw="$(redis-cli -h 127.0.0.1 -p "$REDIS_PORT" --raw config get appendonly)" || return 1
    appendonly="$(printf '%s\n' "$appendonly_raw" | sed -n '2p' | tr -d '\r')"
    if [ "$appendonly" != "yes" ]; then
        echo "[start-dev] Alpha Redis requires AOF persistence on port $REDIS_PORT" >&2
        return 1
    fi
    dump_size="$(cat_cafe_file_size_bytes "$REDIS_DATA_DIR/dump.rdb")"
    if [ "$dump_size" -ge 1024 ] && [ "${CAT_CAFE_ALPHA_ALLOW_EMPTY_REDIS:-0}" != "1" ]; then
        dbsize="$(cat_cafe_redis_read_dbsize "$REDIS_PORT")" || return 1
        if [ "$dbsize" -eq 0 ]; then
            echo "[start-dev] Alpha Redis loaded an empty database from a nonempty snapshot on port $REDIS_PORT" >&2
            # The directory identity was verified above. An ordinary shutdown
            # would rewrite the RDB with this empty state and destroy the copy
            # we need for recovery, so stop only this Alpha instance nosave.
            redis-cli -e -h 127.0.0.1 -p "$REDIS_PORT" shutdown nosave >/dev/null 2>&1 || true
            for _ in $(seq 1 20); do
                if ! redis-cli -h 127.0.0.1 -p "$REDIS_PORT" ping >/dev/null 2>&1; then
                    return 1
                fi
                sleep 0.1
            done
            echo "[start-dev] Alpha Redis is still listening; do not use an ordinary shutdown on port $REDIS_PORT" >&2
            return 1
        fi
    fi
    REDIS_STARTUP_DATA_UNVERIFIED=false
}

redis_startup_data_allows_save() {
    [ "${REDIS_STARTUP_DATA_UNVERIFIED:-false}" = true ] || return 0
    [ "$(cat_cafe_file_size_bytes "$REDIS_DATA_DIR/dump.rdb")" -ge 1024 ] || return 0
    if [ "${REDIS_STARTUP_READINESS_FAILED:-false}" = true ]; then
        echo "[start-dev] preserving snapshot after Redis readiness refusal; no saving cleanup" >&2
        return 1
    fi
    local size
    # A failed startup read is not evidence that saving over its snapshot is safe.
    # This read uses the same strict per-command ownership wrapper as cleanup.
    size="$(cat_cafe_redis_read_dbsize "$REDIS_PORT")" || return 1
    if [ "$size" -eq 0 ]; then
        echo "[start-dev] preserving unverified startup data and its snapshot; no saving cleanup" >&2
        return 1
    fi
}

assert_preview_redis_runtime_dir() {
    [ "${PREVIEW_REDIS_DIRECTORY_CHECK:-false}" = true ] || return 0
    local port="${1:-$REDIS_PORT}" selected_dir="${2:-$REDIS_DATA_DIR}"
    local actual expected
    actual="$(redis-cli -h 127.0.0.1 -p "$port" --raw config get dir)" || actual=""
    actual="$(printf '%s\n' "$actual" | sed -n '2p')"
    if [ -z "$actual" ] || ! actual="$(cd "$actual" 2>/dev/null && pwd -P)"; then
        printf '[start-dev] preview Redis directory unreadable on port %s; selected=%s; existing service left unchanged\n' "$port" "$selected_dir" >&2
        return 2
    fi
    expected="$(cd "$selected_dir" && pwd -P)" || return 2
    if [ "$actual" != "$expected" ]; then
        printf '[start-dev] preview Redis directory mismatch on port %s: running=%s selected=%s; use a free port AND an independent directory for a new preview. Reusing data requires its original owner to stop Redis normally first. Existing Redis left running; no save sent.\n' "$port" "$actual" "$expected" >&2
        return 2
    fi
}

prepare_preview_redis_endpoint() {
    [ "$PREVIEW_REDIS_DIRECTORY_CHECK" = true ] || return 0
    local endpoint
    endpoint="$(node "$SCRIPT_DIR/lib/preview-redis-endpoint.mjs" prepare "$REDIS_DATA_DIR" "$REDIS_PORT" "$$")" || return 2
    IFS=$'\t' read -r PREVIEW_REDIS_ENDPOINT_MODE PREVIEW_REDIS_SOCKET <<< "$endpoint"
    if [ "$PREVIEW_REDIS_ENDPOINT_MODE" = fresh ] && port_is_listening "$REDIS_PORT"; then
        echo '[start-dev] preview Redis TCP port is occupied; refusing TCP-only reuse. For a new preview choose a free port AND an independent data directory. To reuse this data, ask its original owner to stop Redis normally, then restart with the same directory.' >&2
        return 2
    fi
    export REDIS_URL="unix://127.0.0.1:$REDIS_PORT$PREVIEW_REDIS_SOCKET"
    printf '[start-dev] preview Redis fixed endpoint: %s (%s)\n' "$REDIS_URL" "$PREVIEW_REDIS_ENDPOINT_MODE"
    if [ "$PREVIEW_REDIS_ENDPOINT_MODE" = reuse ] && ! redis_ping; then
        echo '[start-dev] recorded Redis endpoint is unavailable; refusing to rebind its old socket. Retry after its owner has normally stopped Redis.' >&2
        return 2
    fi
}

record_preview_redis_endpoint() {
    node "$SCRIPT_DIR/lib/preview-redis-endpoint.mjs" record "$REDIS_DATA_DIR" "$REDIS_PORT" \
        "$PREVIEW_REDIS_SOCKET" "$$" "$(cat "$REDIS_PIDFILE")"
}

setup_storage() {
    if [ "$USE_REDIS" = false ]; then
        echo -e "${YELLOW}  ⚡ 内存模式 (--memory)，重启丢数据${NC}"
        unset REDIS_URL
        export MEMORY_STORE=1
        # Without Redis the API refuses to boot unless the degraded registry is explicit.
        export CAT_CAFE_INVOCATION_REGISTRY=memory
        return
    fi

    if [ -n "${CAT_CAFE_ALPHA_COORDINATES:-}" ] && port_is_listening "$REDIS_PORT"; then
        echo "[start-dev] named Alpha Redis port is occupied; refusing replacement or protocol reads" >&2
        exit 2
    fi

    ensure_redis_dirs
    prepare_preview_redis_endpoint || exit 2
    archive_redis_snapshot "pre-start" || exit 2

    # 默认: 尝试 Redis 持久化 (专属端口，避免与系统 Redis 冲突)
    if redis_ping; then
        if [ "${PREVIEW_REDIS_DIRECTORY_CHECK:-false}" = true ]; then
            assert_preview_redis_runtime_dir || exit 2
        fi
        assert_alpha_redis_runtime_dir || exit 1
        echo -e "${GREEN}  ✓ Redis 已运行 (端口 $REDIS_PORT)${NC}"
        if [ -z "${CAT_CAFE_ALPHA_COORDINATES:-}" ] && [ "$PREVIEW_REDIS_DIRECTORY_CHECK" = false ]; then export REDIS_URL="redis://localhost:$REDIS_PORT"; fi
        print_redis_runtime_info
        return
    fi

    if [ "$PREVIEW_REDIS_ENDPOINT_MODE" = reuse ]; then
        echo '[start-dev] private Redis disconnected during reuse; refusing to start a replacement at its old address' >&2
        exit 2
    fi
    echo -e "${YELLOW}  ⚠ Redis 未运行，尝试在端口 $REDIS_PORT 启动...${NC}"
    if command -v redis-server &> /dev/null; then
        maybe_quarantine_stale_aof_dir
        local ownership_args=()
        if [ -n "${CAT_CAFE_ALPHA_COORDINATES:-}" ]; then ownership_args+=(--named-alpha-ownership); fi
        if [ "${PREVIEW_REDIS_DIRECTORY_CHECK:-false}" = true ]; then ownership_args+=(--preview-directory-check --unixsocket "$PREVIEW_REDIS_SOCKET"); fi
        cat_cafe_redis_start_daemon \
            --port "$REDIS_PORT" \
            --bind 127.0.0.1 \
            --dir "$REDIS_DATA_DIR" \
            --dbfilename "$REDIS_DBFILE" \
            --save "3600 1 300 100 60 10000" \
            --appendonly yes \
            --appendfilename "appendonly.aof" \
            --appendfsync everysec \
            --daemonize yes \
            --pidfile "$REDIS_PIDFILE" \
            --logfile "$REDIS_LOGFILE" "${ownership_args[@]}" \
            || exit 1
        if redis_startup_ping; then
            if [ "${PREVIEW_REDIS_DIRECTORY_CHECK:-false}" = true ]; then
                assert_preview_redis_runtime_dir || exit 2
                record_preview_redis_endpoint || exit 2
            fi
            assert_alpha_redis_runtime_dir || exit 1
            STARTED_REDIS=true
            echo -e "${GREEN}  ✓ Redis 已启动 (端口 $REDIS_PORT)${NC}"
            if [ -z "${CAT_CAFE_ALPHA_COORDINATES:-}" ] && [ "$PREVIEW_REDIS_DIRECTORY_CHECK" = false ]; then export REDIS_URL="redis://localhost:$REDIS_PORT"; fi
            print_redis_runtime_info
        else
            if [ -n "${CAT_CAFE_ALPHA_COORDINATES:-}" ]; then
                echo "[start-dev] named Alpha Redis readiness unverified; stopping startup (see identity/PING cause above)" >&2
            else
                echo -e "${RED}  ✗ Redis 启动失败${NC}"
                echo -e "${RED}    使用 --memory 标志允许内存模式启动${NC}"
            fi
            exit 1
        fi
    else
        echo -e "${RED}  ✗ Redis 未安装${NC}"
        echo -e "${YELLOW}    安装: brew install redis${NC}"
        echo -e "${RED}    使用 --memory 标志允许内存模式启动${NC}"
        exit 1
    fi
}

# 清理函数 — Ctrl+C 时杀所有子进程 + 关闭专属 Redis
cleanup() {
    [ "$CLEANUP_RUNNING" = true ] && return "${CLEANUP_STATUS:-0}"
    CLEANUP_RUNNING=true
    CLEANUP_STATUS=0

    if [ "${BUILD_IDENTITY_PENDING:-false}" = true ]; then
        node "$SCRIPT_DIR/lib/build-identity.cjs" invalidate "$PROJECT_DIR" || true
        BUILD_IDENTITY_PENDING=false
    fi

    echo ""
    echo "正在关闭服务..."

    local job_pid shutdown_output shutdown_status
    while IFS= read -r job_pid; do
        register_managed_pid "$job_pid"
    done <<< "$(jobs -p 2>/dev/null || true)"

    terminate_managed_pids

    # 只关闭本 launcher session 实际启动且身份仍匹配的 F247 supporting services。
    # 全局 cloud:stop 是显式运维动作，不能由任意 start-dev cleanup 代行。
    local cloud_helper="$PROJECT_DIR/scripts/f247-cloud-services.mjs"
    if [ -n "$F247_CLOUD_OWNER_FILE" ] && [ -f "$cloud_helper" ]; then
        node "$cloud_helper" stop-owned --owner-file="$F247_CLOUD_OWNER_FILE" 2>/dev/null || true
    fi
    [ -n "$F247_CLOUD_OWNER_FILE" ] && rm -f "$F247_CLOUD_OWNER_FILE"
    F247_CLOUD_OWNER_FILE=""

    # 关闭我们启动的专属 Redis (不影响其他 Redis 实例)
    if [ "$USE_REDIS" = true ] && [ "$STARTED_REDIS" = true ]; then
        if ! named_alpha_redis_is_owned; then
            echo "[start-dev] preserving unproven or replaced named Alpha Redis; no protocol command or signal sent" >&2
            CLEANUP_STATUS=1
        elif redis_ping; then
            if [ "${PREVIEW_REDIS_DIRECTORY_CHECK:-false}" = true ] && ! assert_preview_redis_runtime_dir; then
                CLEANUP_STATUS=1
            elif ! redis_startup_data_allows_save; then
                CLEANUP_STATUS=1
            elif ! archive_redis_snapshot "pre-stop"; then
                CLEANUP_STATUS=1
            elif [ "${PREVIEW_REDIS_DIRECTORY_CHECK:-false}" = true ] && ! assert_preview_redis_runtime_dir; then
                CLEANUP_STATUS=1
            elif shutdown_output="$(redis-cli -e -p "$REDIS_PORT" shutdown save 2>&1)"; then
                echo "  Redis (端口 $REDIS_PORT) 已关闭"
            else
                shutdown_status=$?
                printf '[start-dev] Redis shutdown save failed (port %s, exit %s): %s\n' \
                    "$REDIS_PORT" "$shutdown_status" "$shutdown_output" >&2
                if [ -n "${CAT_CAFE_ALPHA_COORDINATES:-}" ] || [ "$PREVIEW_REDIS_DIRECTORY_CHECK" = true ]; then
                    CLEANUP_STATUS=1
                fi
            fi
        elif [ -n "${CAT_CAFE_ALPHA_COORDINATES:-}" ]; then
            echo "[start-dev] could not confirm Redis liveness (PING or ownership re-check) (port $REDIS_PORT); preserving ownership" >&2
            CLEANUP_STATUS=1
        fi
    fi
    remove_redis_dev_lease
    if [ "$PREVIEW_REDIS_ENDPOINT_MODE" = fresh ] && [ -n "$PREVIEW_REDIS_SOCKET" ]; then
        node "$SCRIPT_DIR/lib/preview-redis-endpoint.mjs" release "$PREVIEW_REDIS_SOCKET" || CLEANUP_STATUS=1
    fi
    if [ "$CLEANUP_STATUS" -eq 0 ]; then
        remove_named_alpha_redis_lease || CLEANUP_STATUS=1
    fi
    if [ "$CLEANUP_STATUS" -ne 0 ]; then
        local redis_label="Redis"
        if [ -n "${CAT_CAFE_ALPHA_COORDINATES:-}" ]; then redis_label="named Alpha"; fi
        printf '[start-dev] cleanup incomplete; preserving %s lease and data\n' "$redis_label" >&2
    fi
    wait 2>/dev/null || true
    # Only remove PID file if we are the daemon that wrote it (avoid orphaning a parallel daemon)
    if [ -f "$DAEMON_PID_FILE" ] && [ "$(cat "$DAEMON_PID_FILE" 2>/dev/null)" = "$$" ]; then
        rm -f "$DAEMON_PID_FILE"
        rm -f "$DAEMON_LOG_PATH_FILE"
    fi
    echo "再见！🐾"
    return "$CLEANUP_STATUS"
}

claim_preview_cleanup_result() {
    [ -n "$CLI_PREVIEW_CLEANUP_RESULT" ] || return 0
    PREVIEW_CLEANUP_PROCESS_GROUP="$(LC_ALL=C ps -p "$$" -o pgid=)" || return 1
    PREVIEW_CLEANUP_PROCESS_GROUP="${PREVIEW_CLEANUP_PROCESS_GROUP//[[:space:]]/}"
    case "$PREVIEW_CLEANUP_PROCESS_GROUP" in ''|*[!0-9]*) return 1 ;; esac
    (umask 077; set -C; printf '{"pid":%s,"processGroupId":%s,"exitCode":null}\n' \
        "$$" "$PREVIEW_CLEANUP_PROCESS_GROUP" > "$CLI_PREVIEW_CLEANUP_RESULT")
}

publish_preview_cleanup_result() {
    [ -n "$CLI_PREVIEW_CLEANUP_RESULT" ] || return 0
    local temporary="${CLI_PREVIEW_CLEANUP_RESULT}.$$"
    (umask 077; printf '{"version":2,"pid":%s,"processGroupId":%s,"exitCode":%s,"cleanupExitCode":%s,"commandExitCode":%s}\n' \
        "$$" "$PREVIEW_CLEANUP_PROCESS_GROUP" "$1" "$1" "$2" > "$temporary") || return 1
    mv -f "$temporary" "$CLI_PREVIEW_CLEANUP_RESULT"
}

finish_launcher() {
    local exit_status="$1" command_exit="$1" cleanup_result=0
    trap - EXIT
    trap '' INT TERM
    if ! cleanup; then exit_status=1; cleanup_result=1; fi
    publish_preview_cleanup_result "$cleanup_result" "$command_exit" || exit_status=1
    exit "$exit_status"
}

claim_preview_cleanup_result || exit 1
trap 'finish_launcher "$?"' EXIT
trap 'finish_launcher 130' INT
trap 'finish_launcher 143' TERM

guard_main_branch_start() {
    if [ "${CAT_CAFE_ALLOW_MAIN_DEV:-0}" = "1" ]; then
        return
    fi

    if ! command -v git >/dev/null 2>&1; then
        return
    fi

    local branch repo_root repo_name
    branch=$(git rev-parse --abbrev-ref HEAD 2>/dev/null || true)
    repo_root=$(git rev-parse --show-toplevel 2>/dev/null || true)
    repo_name=$(basename "${repo_root:-}")

    if [ -z "$branch" ] || [ -z "$repo_root" ]; then
        return
    fi

    if [ "$repo_name" = "cat-cafe" ] && [ "$branch" = "main" ]; then
        echo ""
        echo -e "${RED}✗ 检测到当前在 main 分支启动开发服务，已阻止。${NC}"
        echo "  目的：避免热更新重启中断会话。"
        echo ""
        echo "  请改用运行态 worktree："
        echo "    1) pnpm runtime:init"
        echo "    2) pnpm runtime:start -- --quick"
        echo ""
        echo "  临时绕过（不推荐）："
        echo "    CAT_CAFE_ALLOW_MAIN_DEV=1 pnpm start:direct"
        exit 1
    fi
}

guard_runtime_redis_sanctuary() {
    if [ "$USE_REDIS" = false ]; then
        return
    fi

    if [ "$PROD_WEB" = true ]; then
        return
    fi

    if [ "$REDIS_PORT" = "6399" ]; then
        echo ""
        echo -e "${RED}✗ 检测到非 runtime 启动命中 Redis production Redis (sacred)，已阻止。${NC}"
        echo "  6399 只给 runtime/prod-web 使用。普通开发实例默认应走 6398。"
        echo ""
        echo "  正确路径："
        echo "    - runtime: pnpm runtime:start"
        echo "    - worktree/dev: REDIS_PORT=6398 pnpm start:direct"
        echo ""
        exit 1
    fi
}

ensure_api_native_addons() {
    [ "${CAT_CAFE_SKIP_NATIVE_ADDON_GUARD:-0}" = "1" ] && return 0
    [ -f "$PROJECT_DIR/packages/api/package.json" ] || return 0

    if (cd "$PROJECT_DIR/packages/api" && node -e "const Database = require('better-sqlite3'); const db = new Database(':memory:'); db.close();" >/dev/null 2>&1); then
        return 0
    fi

    echo ""
    echo -e "${YELLOW}检测到 API native 依赖与当前 Node 不匹配，重建 better-sqlite3...${NC}"
    run_logged_step "better-sqlite3 rebuild" 20 pnpm -C "$PROJECT_DIR/packages/api" rebuild better-sqlite3

    if ! (cd "$PROJECT_DIR/packages/api" && node -e "const Database = require('better-sqlite3'); const db = new Database(':memory:'); db.close();" >/dev/null 2>&1); then
        echo -e "${RED}  ✗ better-sqlite3 重建后仍无法加载。请确认当前 Node 在 >=24 <26 范围内。${NC}" >&2
        return 1
    fi

    echo -e "${GREEN}  ✓ better-sqlite3 native 依赖已匹配当前 Node${NC}"
}

check_runtime_account_bindings() {
    [ "${CAT_CAFE_DEPLOYMENT_ID:-}" = "runtime" ] || return 0
    local checker="$PROJECT_DIR/packages/api/dist/scripts/runtime-account-preflight/cli.js"
    local head package status=0
    head=$(git -C "$PROJECT_DIR" rev-parse HEAD 2>/dev/null || true)
    for package in shared api; do
        if [ -z "$head" ] || [ ! -f "$PROJECT_DIR/packages/$package/dist/index.js" ] || \
           [ "$(cat "$PROJECT_DIR/packages/$package/dist/.build-commit" 2>/dev/null)" != "$head" ]; then
            echo "[accounts] Preflight unknown: candidate $package build invariant missing/stale. Continuing without a replacement availability claim; use the runtime wrapper to rebuild." >&2
            return 0
        fi
    done
    if [ ! -f "$checker" ]; then
        echo "[accounts] Preflight unknown: candidate account preflight is missing. Continuing without an availability claim." >&2
        return 0
    fi
    # The wrapper built the candidate; dotenv/root ownership have resolved.
    # The checker compares the live API with that candidate, not with an empty
    # baseline: existing rejected accounts must not make runtime unrestartable.
    local args=(--api-port "$API_PORT")
    [ "$ALLOW_ACCOUNT_REGRESSION" != true ] || args+=(--allow-account-regression)
    node "$checker" "${args[@]}" || status=$?
    if [ "$status" -eq 2 ]; then
        # No services are owned yet; leave the existing runtime untouched.
        trap - EXIT INT TERM
        return 2
    fi
    if [ "$status" -ne 0 ]; then
        echo "[accounts] Preflight unknown: checker failed; continuing partial startup without an availability claim." >&2
    fi
    return 0
}

# 主函数
main() {
    guard_main_branch_start
    guard_runtime_redis_sanctuary
    check_runtime_account_bindings || return $?
    reuse_verified_runtime_artifacts

    # 1. 杀掉残余进程
    echo ""
    echo -e "${CYAN}检查端口...${NC}"
    kill_managed_ports

    # 2. 清理缓存
    clean_cache
    sanitize_lockfiles

    # 2.5. 自动安装依赖（worktree 等场景 node_modules 可能不存在或不完整）
    if [ ! -x "$PROJECT_DIR/node_modules/.bin/tsc" ]; then
        echo ""
        echo -e "${YELLOW}检测到依赖不完整，自动安装...${NC}"
        run_logged_step "pnpm install" 5 \
            env -u NODE_ENV -u npm_config_production -u NPM_CONFIG_PRODUCTION \
            pnpm install --frozen-lockfile
        echo -e "${GREEN}  ✓ 依赖安装完成${NC}"
    fi
    ensure_api_native_addons

    # 3. 构建 shared + API (除非 --quick)
    if [ "$QUICK_MODE" = false ]; then
        build_packages
    else
        echo ""
        echo -e "${YELLOW}跳过构建 (--quick 模式)${NC}"
    fi

    echo ""
    echo -e "${CYAN}检查依赖...${NC}"
    setup_storage
    register_redis_dev_lease
    configure_mcp_server_path
    echo "  数据保留 (秒): message=${MESSAGE_TTL_SECONDS} thread=${THREAD_TTL_SECONDS} task=${TASK_TTL_SECONDS} summary=${SUMMARY_TTL_SECONDS}"
    echo "  注: 0 表示永久保留（不自动过期）"

    # 5. 启动服务
    echo ""
    echo -e "${CYAN}启动服务...${NC}"

    # Anthropic API Gateway Proxy (api_key profiles auto-routed here)
    # 默认关闭 (ANTHROPIC_PROXY_ENABLED=0)，需要反代时在 .env 设为 1
    PROXY_PORT=${ANTHROPIC_PROXY_PORT:-9877}
    if [ "${ANTHROPIC_PROXY_ENABLED:-0}" = "1" ]; then
        if [ -f "scripts/anthropic-proxy.mjs" ]; then
            echo "  启动 Anthropic Proxy (端口 $PROXY_PORT)..."
            PROXY_UPSTREAMS="${ANTHROPIC_PROXY_UPSTREAMS_PATH:-$PROJECT_DIR/.cat-cafe/proxy-upstreams.json}"
            PROXY_MODEL_MAP_ARG=""
            if [ -n "${ANTHROPIC_PROXY_MODEL_MAP:-}" ]; then
                PROXY_MODEL_MAP_ARG="--model-map $ANTHROPIC_PROXY_MODEL_MAP"
            fi
            background_eval_with_null_stdin "ANTHROPIC_PROXY_PORT=$PROXY_PORT node scripts/anthropic-proxy.mjs --port $PROXY_PORT --upstreams \"$PROXY_UPSTREAMS\" $PROXY_MODEL_MAP_ARG"
            PROXY_PID=$!
            sleep 1
            if kill -0 $PROXY_PID 2>/dev/null; then
                echo -e "${GREEN}  ✓ Anthropic Proxy 已启动${NC}"
            else
                echo -e "${RED}  ✗ Anthropic Proxy 启动失败（端口 $PROXY_PORT 被占用？）${NC}"
            fi
        else
            echo -e "${YELLOW}  ⚠ anthropic-proxy.mjs 未找到，跳过 Proxy${NC}"
        fi
    else
        echo -e "${YELLOW}  ⚠ Anthropic Proxy 已禁用 (ANTHROPIC_PROXY_ENABLED=0)${NC}"
    fi

    # Sidecar services (ASR / TTS / LLM postprocess / Embedding / Audio
    # capture) are no longer direct-spawned here. The API startup reconciler
    # reads .cat-cafe/services.json and brings up the services the user
    # enabled in Console; legacy *_ENABLED .env flags have already been
    # transferred to CAT_CAFE_SERVICE_*_ENABLED upstream of this point.

    API_LAUNCH_CMD="$(api_launch_command)"
    if api_uses_no_watch; then
        echo -e "${YELLOW}  ⚠ API 使用非 watch 模式 (runtime production)${NC}"
    fi

    # API Server
    echo "  启动 API Server (端口 $API_PORT)..."
    background_eval_with_null_stdin "$API_LAUNCH_CMD"
    API_PID=$!
    # 默认 120s（原 60s）：随 memory 语料/Redis 数据集增长，API 冷启动要建 evidence/embedding
    # 索引，实测已达 ~73s（Redis 653MB/17.6万 key），60s 窗口会误判超时把整个 runtime 拆掉。
    # 这是止血；治本（boot embedding 异步化 + dev Redis 瘦身）另开 investigation。
    wait_for_port_or_exit "$API_PORT" "API Server" "$API_PID" "${API_WAIT_TIMEOUT:-120}" || exit 1

    # F247 principal health is authenticated by the API, so supporting cloud
    # services can only be judged after the API has completed cold-start.
    maybe_start_f247_cloud_services

    # Frontend
    if [ "$PROD_WEB" = true ]; then
        # Production: next start (PWA + Tailscale 友好)
        echo "  启动 Frontend (端口 $WEB_PORT, production)..."
        if web_production_build_ready; then
            background_eval_with_null_stdin "$(frontend_launch_command)"
        else
            echo -e "${RED}  ✗ 缺少完整 web production build (.next/BUILD_ID)，无法以 production 模式启动${NC}"
            echo -e "${RED}    请先不带 --quick 运行以执行 next build${NC}"
            exit 1
        fi
    else
        # Development: next dev (热重载)
        echo "  启动 Frontend (端口 $WEB_PORT, dev)..."
        background_eval_with_null_stdin "$(frontend_launch_command)"
    fi
    WEB_PID=$!
    wait_for_port_or_exit "$WEB_PORT" "Frontend" "$WEB_PID" 30 || exit 1

    WEB_READY=false
    if wait_for_frontend_readiness "$WEB_PORT" "$WEB_PID" "${WEB_READY_WAIT_TIMEOUT:-60}"; then
        WEB_READY=true
    fi

    API_READY=false
    if wait_for_api_readiness "$API_PORT" "$API_PID" "${API_READY_WAIT_TIMEOUT:-600}"; then
        API_READY=true
    fi
    if [ "$API_READY" = true ] && [ "$WEB_READY" = true ]; then
        record_runtime_web_readiness
    fi

    # 显示存储模式
    if [ -n "$REDIS_URL" ]; then
        STORAGE_INFO="${GREEN}Redis 持久化${NC} ($REDIS_URL)"
    else
        STORAGE_INFO="${YELLOW}内存模式${NC} (重启丢数据)"
    fi

    # 前端模式状态
    if [ "$PROD_WEB" = true ]; then
        PWA_INFO="${GREEN}production (PWA 已启用)${NC}"
    else
        PWA_INFO="${YELLOW}development (热重载, PWA 不可用)${NC}"
    fi

    echo ""
    echo "========================"
    if [ "$API_READY" = true ]; then
        printf '%b🎉 %s 已就绪！%b\n' "$GREEN" "$STARTUP_DISPLAY_NAME" "$NC"
    else
        printf '%b%s 已监听，但 API 尚未就绪%b\n' "$YELLOW" "$STARTUP_DISPLAY_NAME" "$NC"
    fi
    [ -n "$PROFILE" ] && echo -e "  Profile: ${CYAN}${PROFILE}${NC}"
    echo ""
    print_config_summary
    print_manual_download_source_summary
    echo ""
    echo "服务地址："
    echo "  - Frontend: http://localhost:$WEB_PORT"
    echo "  - API:      http://localhost:$API_PORT"
    [ "${ANTHROPIC_PROXY_ENABLED:-0}" = "1" ] && echo "  - Proxy:    http://localhost:$PROXY_PORT"
    echo -e "  - 前端模式: $PWA_INFO"
    echo -e "  - 存储:     $STORAGE_INFO"
    echo ""
    echo "按 Ctrl+C 停止所有服务"
    echo ""

    # 等待所有后台进程
    wait
}

launch_daemon_child() {
    local script_path=$1
    local launch_token=$2
    local restore_monitor_off=false
    shift 2
    case "$-" in
        *m*) ;;
        *)
            restore_monitor_off=true
            set -m
            ;;
    esac
    if verified_runtime_artifacts_for_current_tree; then
        # Only the self re-exec receives this one-shot proof. Its startup
        # snapshots and unsets the variable before launching the API.
        CAT_CAFE_RUNTIME_ARTIFACTS_VERIFIED=1 nohup "$script_path" "$@" --cat-cafe-daemon-token="$launch_token" </dev/null > "$DAEMON_LOG_FILE" 2>&1 &
    else
        nohup "$script_path" "$@" --cat-cafe-daemon-token="$launch_token" </dev/null > "$DAEMON_LOG_FILE" 2>&1 &
    fi
    DAEMON_PID=$!
    if [ "$restore_monitor_off" = true ]; then
        set +m
    fi
}

# Allow sourcing for testing without executing main
[[ "${1:-}" == "--source-only" ]] && { return 0 2>/dev/null; exit 0; }

if [[ "${1:-}" == "--stop" ]] || [[ "${1:-}" == "stop" ]] || \
   [[ "${1:-}" == "--status" ]] || [[ "${1:-}" == "status" ]]; then
    trap - EXIT INT TERM
fi

# --stop: 停止后台运行的 daemon
if [[ "${1:-}" == "--stop" ]] || [[ "${1:-}" == "stop" ]]; then
    maybe_migrate_legacy_daemon_state
    daemon_state stop
    printf '%s %s daemon 已停止 🐾\n' "$STARTUP_DISPLAY_NAME" "$DAEMON_DEPLOYMENT_ID"
    exit 0
fi

if [[ "${1:-}" == "--status" ]] || [[ "${1:-}" == "status" ]]; then
    maybe_migrate_legacy_daemon_state
    status_rc=0
    daemon_state status || status_rc=$?
    print_f247_cloud_status_summary
    echo "  停止: $(daemon_stop_hint)"
    echo "  查看日志: tail -f $DAEMON_LOG_FILE"
    exit "$status_rc"
fi

if [ "$DAEMON_MODE" = true ]; then
    # Report a known regression to the caller before preparing a daemon or
    # claiming that it started. The child rechecks immediately before cleanup.
    check_runtime_account_bindings || exit $?
    maybe_migrate_legacy_daemon_state
    daemon_state prepare

    RESTART_ARGS=()
    for arg in "$@"; do
        case "$arg" in
            --daemon|-d) ;;
            *) RESTART_ARGS+=("$arg") ;;
        esac
    done

    DAEMON_LAUNCH_TOKEN=$(node -e "console.log(require('node:crypto').randomUUID())")
    printf '🐱 %s 以后台模式启动...\n' "$STARTUP_DISPLAY_NAME"
    echo "  Deployment: $DAEMON_DEPLOYMENT_ID"
    echo "  日志输出: $DAEMON_LOG_FILE"
    launch_daemon_child "$0" "$DAEMON_LAUNCH_TOKEN" "${RESTART_ARGS[@]}"
    disown "$DAEMON_PID"
    if ! daemon_state write \
        --pid "$DAEMON_PID" \
        --launch-token "$DAEMON_LAUNCH_TOKEN" \
        --log-file "$DAEMON_LOG_FILE" \
        --frontend-port "$WEB_PORT" \
        --api-port "$API_PORT" \
        --redis-port "$REDIS_PORT" \
        --preview-port "${PREVIEW_GATEWAY_PORT:-0}"; then
        kill "$DAEMON_PID" 2>/dev/null || true
        echo -e "${RED}  无法确认 daemon 归属，已终止本次新进程。${NC}" >&2
        exit 1
    fi
    echo -e "${GREEN}  Daemon PID: $DAEMON_PID${NC}"
    echo ""
    echo "管理命令:"
    echo "  查看状态: pnpm start:status"
    echo "  查看日志: tail -f $DAEMON_LOG_FILE"
    echo "  停止服务: $(daemon_stop_hint)"
    trap - EXIT INT TERM
    exit 0
fi

main "$@"
