#!/bin/sh
# Zero-overhead `exec` sandbox runnerCommand for `@deepseek-ai/dsh-sandbox-local`.
#
# Replaces the Node.js wrapper process with `exec bwrap` so 100+ simultaneous
# persistent per-user sandboxes use ~32 MB total instead of ~1,250 MB of idle
# Node wrapper processes, while enforcing the exact same multi-tenant isolation:
#   - Strict per-user workspace containment under $DSH_USERS_ROOT/<userId>/workspace
#   - Rejects cross-user or host-outside-sandbox binds (fail-closed, exit 126)
#   - Masks /tmp, $DSH_HOME, and $DSH_USERS_ROOT with empty tmpfs overlays
#   - Clears all host environment secrets (--clearenv)
#   - Isolates PID namespace (--unshare-pid) and network (--unshare-net by default)
#   - Applies kernel prlimit CPU / nproc / fsize caps

set -eu

if [ -z "${DSH_USERS_ROOT:-}" ] || [ -z "${DSH_HOME:-}" ]; then
  printf 'dsh-sandbox: DSH_USERS_ROOT and DSH_HOME must be set\n' >&2
  exit 126
fi

USERS_ROOT="$(realpath -m -- "$DSH_USERS_ROOT")"
DSH_HOME_CANON="$(realpath -m -- "$DSH_HOME")"

# Parse DSH bwrap-compatible invocation: <profile-args...> -- <cmd...>
MODE="read-only"
FIRST_BIND=""
USER_WS=""
FOUND_SEP=0

resolve_user_ws() {
  _cand="$(realpath -m -- "$1")"
  case "$_cand" in
    "$USERS_ROOT"/*)
      _rel="${_cand#"$USERS_ROOT"/}"
      _uid="${_rel%%/*}"
      if [ -z "$_uid" ] || [ "$_uid" = "." ] || [ "$_uid" = ".." ]; then
        return 1
      fi
      _ws="$USERS_ROOT/$_uid/workspace"
      case "$_cand" in
        "$_ws"|"$_ws"/*)
          printf '%s\n' "$_ws"
          return 0
          ;;
        *)
          return 1
          ;;
      esac
      ;;
    *)
      return 1
      ;;
  esac
}

while [ "$#" -gt 0 ]; do
  if [ "$1" = "--" ]; then
    shift
    FOUND_SEP=1
    break
  fi
  if [ "$1" = "--bind" ] && [ "$#" -ge 3 ]; then
    MODE="workspace-write"
    BIND_SRC="$2"
    shift 3
    if ! _owner_ws="$(resolve_user_ws "$BIND_SRC")"; then
      printf 'dsh-sandbox: refusing bind outside user sandbox root (%s)\n' "$BIND_SRC" >&2
      exit 126
    fi
    if [ -z "$USER_WS" ]; then
      USER_WS="$_owner_ws"
      FIRST_BIND="$BIND_SRC"
    elif [ "$USER_WS" != "$_owner_ws" ]; then
      printf 'dsh-sandbox: cross-user writable root rejected (%s)\n' "$BIND_SRC" >&2
      exit 126
    fi
  else
    shift
  fi
done

if [ "$FOUND_SEP" -ne 1 ] || [ "$#" -eq 0 ]; then
  printf 'dsh-sandbox: missing command after -- separator\n' >&2
  exit 126
fi

CUR_DIR="$(pwd)"

# Resolve workspace from current working directory when running in read-only mode
if [ -z "$USER_WS" ]; then
  if _cwd_ws="$(resolve_user_ws "$CUR_DIR")"; then
    USER_WS="$_cwd_ws"
  else
    # Allow DSH's startup capability probe (`true`) to succeed
    if [ "$#" -eq 1 ] && [ "$1" = "true" ]; then
      exit 0
    fi
    printf 'dsh-sandbox: refusing execution outside user sandbox root (%s)\n' "$CUR_DIR" >&2
    exit 126
  fi
fi

if [ ! -d "$USER_WS" ]; then
  printf 'dsh-sandbox: user workspace does not exist: %s\n' "$USER_WS" >&2
  exit 126
fi

PWD_CANON="$(realpath -m -- "$CUR_DIR")"
case "$PWD_CANON" in
  "$USER_WS"|"$USER_WS"/*)
    TARGET_CWD="$PWD_CANON"
    ;;
  *)
    TARGET_CWD="$USER_WS"
    ;;
esac

USER_DIR="$(dirname -- "$USER_WS")"
SAFE_PATH="/opt/nvm/versions/node/v24.24.0/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"
CPU_SEC="${DSH_SANDBOX_MAX_CPU_SEC:-120}"
MAX_PROCS="${DSH_SANDBOX_MAX_PROCS:-64}"
MAX_FILE_BYTES="${DSH_SANDBOX_MAX_FILE_BYTES:-268435456}"
NODE_HEAP_MB="${DSH_SANDBOX_NODE_MAX_OLD_SPACE_MB:-512}"

# Preserve original command argv in "$@" by prepending bwrap args via a clean sub-array pattern:
# Build prefix args using an auxiliary function so command args stay 100% intact with zero word-splitting.
run_bwrap() {
  if [ "$MODE" = "workspace-write" ]; then
    WS_BIND_FLAG="--bind"
  else
    WS_BIND_FLAG="--ro-bind"
  fi

  # Determine mask order (shallowest first; skip redundant nested tmpfs when USERS_ROOT is under DSH_HOME)
  M1="/tmp"
  M2=""
  M3=""
  M4=""
  if [ -d "$DSH_HOME_CANON" ] && [ "$DSH_HOME_CANON" != "/tmp" ]; then
    M2="$DSH_HOME_CANON"
  fi
  if [ -d "$USERS_ROOT" ] && [ "$USERS_ROOT" != "/tmp" ] && [ "$USERS_ROOT" != "$DSH_HOME_CANON" ]; then
    case "$USERS_ROOT" in
      "$DSH_HOME_CANON"/*)
        # Already masked by M2 empty tmpfs; no nested tmpfs needed
        ;;
      *)
        M3="$USERS_ROOT"
        ;;
    esac
  fi
  if [ -n "$M2" ] && [ -n "$M3" ] && [ "${#M3}" -lt "${#M2}" ]; then
    _tmp="$M2"
    M2="$M3"
    M3="$_tmp"
  fi

  # Mask server application directory (e.g. /app in Docker or DSH_SERVER_APP_DIR) so user sandboxes
  # cannot inspect server source code, configs, or /app/node_modules — unless DSH_HOME/USERS_ROOT lives inside it.
  APP_CANDIDATE="${DSH_SERVER_APP_DIR:-}"
  if [ -z "$APP_CANDIDATE" ] && [ -d "/app" ]; then
    APP_CANDIDATE="/app"
  fi
  if [ -n "$APP_CANDIDATE" ] && [ -d "$APP_CANDIDATE" ]; then
    APP_CANON="$(realpath -m -- "$APP_CANDIDATE")"
    case "$APP_CANON" in
      /|/usr|/usr/*|/bin|/lib|/lib64|/etc|/opt|/tmp|/var)
        ;;
      *)
        case "$USERS_ROOT" in
          "$APP_CANON"|"$APP_CANON"/*) ;;
          *)
            case "$DSH_HOME_CANON" in
              "$APP_CANON"|"$APP_CANON"/*) ;;
              *)
                if [ "$APP_CANON" != "$M2" ] && [ "$APP_CANON" != "$M3" ]; then
                  M4="$APP_CANON"
                fi
                ;;
            esac
            ;;
        esac
        ;;
    esac
  fi

  # Prepend prlimit if available
  if [ -x /usr/bin/prlimit ]; then
    set -- /usr/bin/prlimit "--cpu=$CPU_SEC" "--nproc=$MAX_PROCS" "--fsize=$MAX_FILE_BYTES" -- "$@"
  fi

  # Prepend `--` and hardened environment
  set -- \
    --chdir "$TARGET_CWD" \
    --clearenv \
    --setenv PATH "$SAFE_PATH" \
    --setenv HOME "$USER_WS" \
    --setenv TMPDIR /tmp \
    --setenv LANG C.UTF-8 \
    --setenv LC_ALL C.UTF-8 \
    --setenv TERM xterm-256color \
    --setenv DSH_SANDBOX_MODE "$MODE" \
    --setenv NODE_OPTIONS "--max-old-space-size=$NODE_HEAP_MB" \
    -- "$@"

  # Bind ONLY this user's own workspace
  set -- "$WS_BIND_FLAG" "$USER_WS" "$USER_WS" "$@"
  set -- --dir "$USER_WS" "$@"
  if [ "$USER_DIR" != "$USERS_ROOT" ]; then
    set -- --dir "$USER_DIR" "$@"
  fi
  if [ "$USERS_ROOT" != "$DSH_HOME_CANON" ]; then
    set -- --dir "$USERS_ROOT" "$@"
  fi

  # Mask sensitive host directories (deepest prepended first -> shallowest ends up first!)
  if [ -n "$M4" ]; then set -- --tmpfs "$M4" "$@"; fi
  if [ -n "$M3" ]; then set -- --tmpfs "$M3" "$@"; fi
  if [ -n "$M2" ]; then set -- --tmpfs "$M2" "$@"; fi
  set -- --tmpfs "$M1" "$@"

  # Network isolation unless explicitly enabled
  if [ "${DSH_SANDBOX_ALLOW_NETWORK:-false}" != "true" ]; then
    set -- --unshare-net "$@"
  fi

  # Base namespaces, capability drop & read-only rootfs
  set -- \
    --ro-bind / / \
    --dev /dev \
    --unshare-pid \
    --proc /proc \
    --die-with-parent \
    --cap-drop ALL \
    --new-session \
    "$@"

  # Optional Linux cgroup v2 hard memory & tasks ceiling via systemd-run --user --scope
  # (caps Python/C++/Rust RSS cleanly; gracefully falls back when user dbus/systemd is absent)
  MAX_MEM_MB="${DSH_SANDBOX_MAX_MEMORY_MB:-1024}"
  if [ "${DSH_SANDBOX_CGROUP_MEMORY:-auto}" != "false" ] && [ -x /usr/bin/systemd-run ] && [ -n "${XDG_RUNTIME_DIR:-}" ] && [ -S "${XDG_RUNTIME_DIR}/bus" ]; then
    exec /usr/bin/systemd-run --user --scope --quiet \
      -p "MemoryMax=${MAX_MEM_MB}M" \
      -p "MemorySwapMax=0" \
      -p "TasksMax=${MAX_PROCS}" \
      -- bwrap "$@"
  fi

  exec bwrap "$@"
}

run_bwrap "$@"
