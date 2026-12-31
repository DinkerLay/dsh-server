#!/bin/sh
# Hardened ALLOWLIST-ONLY `exec` sandbox runnerCommand for `@deepseek-ai/dsh-sandbox-local`
# and `apps/sandbox-runner`.
#
# Security model (default-deny / allowlist rootfs):
#   - Mounts a blank `--tmpfs /` root filesystem instead of `--ro-bind / /`.
#   - Explicitly allowlists ONLY read-only OS runtime trees (/usr, /bin, /sbin, /lib, /lib64,
#     /usr/local, safe /etc TLS/DNS/linker files) plus /dev, /proc, /tmp.
#   - /app, /root, /home, /etc/shadow, $DSH_HOME, and sibling users NEVER exist in the sandbox.
#   - Strict per-user workspace containment under $DSH_USERS_ROOT/<userId>/workspace.
#   - Drops ALL Linux capabilities (--cap-drop ALL), isolates PID & network namespaces,
#     clears ALL host env secrets (--clearenv), and enforces prlimit CPU/nproc/fsize caps.

set -eu

if [ -z "${DSH_USERS_ROOT:-}" ] || [ -z "${DSH_HOME:-}" ]; then
  printf 'dsh-sandbox: DSH_USERS_ROOT and DSH_HOME must be set\n' >&2
  exit 126
fi

USERS_ROOT="$(realpath -m -- "$DSH_USERS_ROOT")"
DSH_HOME_CANON="$(realpath -m -- "$DSH_HOME")"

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

SAFE_PATH="/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"
NVM_NODE_DIR=""
if [ -d "/opt/nvm/versions/node/v24.24.0" ]; then
  NVM_NODE_DIR="/opt/nvm/versions/node/v24.24.0"
  SAFE_PATH="${NVM_NODE_DIR}/bin:${SAFE_PATH}"
fi

CPU_SEC="${DSH_SANDBOX_MAX_CPU_SEC:-120}"
MAX_PROCS="${DSH_SANDBOX_MAX_PROCS:-64}"
MAX_FILE_BYTES="${DSH_SANDBOX_MAX_FILE_BYTES:-268435456}"
NODE_HEAP_MB="${DSH_SANDBOX_NODE_MAX_OLD_SPACE_MB:-512}"

run_bwrap() {
  if [ "$MODE" = "workspace-write" ]; then
    WS_BIND_FLAG="--bind"
  else
    WS_BIND_FLAG="--ro-bind"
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
    --setenv MPLBACKEND Agg \
    --setenv MPLCONFIGDIR /tmp/mplconfig \
    --setenv PYTHONDONTWRITEBYTECODE 1 \
    --setenv OPENBLAS_NUM_THREADS 1 \
    --setenv OMP_NUM_THREADS 1 \
    --setenv MKL_NUM_THREADS 1 \
    --setenv NODE_OPTIONS "--max-old-space-size=$NODE_HEAP_MB" \
    -- "$@"

  # Bind ONLY this user's own workspace (bwrap auto-creates empty parent dirs on tmpfs /)
  set -- "$WS_BIND_FLAG" "$USER_WS" "$USER_WS" "$@"

  # Optional devbox nvm Node runtime (read-only)
  if [ -n "$NVM_NODE_DIR" ]; then
    set -- --ro-bind "$NVM_NODE_DIR" "$NVM_NODE_DIR" "$@"
  fi

  # Minimal safe /etc runtime files ONLY (no /etc/shadow, no host secrets)
  set -- \
    --dir /etc \
    --ro-bind-try /etc/alternatives /etc/alternatives \
    --ro-bind-try /etc/ssl /etc/ssl \
    --ro-bind-try /etc/ca-certificates /etc/ca-certificates \
    --ro-bind-try /etc/ld.so.cache /etc/ld.so.cache \
    --ro-bind-try /etc/ld.so.conf /etc/ld.so.conf \
    --ro-bind-try /etc/ld.so.conf.d /etc/ld.so.conf.d \
    --ro-bind-try /etc/resolv.conf /etc/resolv.conf \
    --ro-bind-try /etc/hosts /etc/hosts \
    --ro-bind-try /etc/nsswitch.conf /etc/nsswitch.conf \
    --ro-bind-try /etc/localtime /etc/localtime \
    --ro-bind-try /etc/terminfo /etc/terminfo \
    --ro-bind-try /etc/mime.types /etc/mime.types \
    --ro-bind-try /etc/protocols /etc/protocols \
    --ro-bind-try /etc/services /etc/services \
    --ro-bind-try /etc/matplotlibrc /etc/matplotlibrc \
    --ro-bind-try /etc/fonts /etc/fonts \
    "$@"

  # Allowlisted OS binary & library directories (preserve Debian/Ubuntu merged-usr symlinks)
  for _sysdir in /lib64 /lib /sbin /bin; do
    if [ -L "$_sysdir" ]; then
      set -- --symlink "$(readlink "$_sysdir")" "$_sysdir" "$@"
    elif [ -d "$_sysdir" ]; then
      set -- --ro-bind "$_sysdir" "$_sysdir" "$@"
    fi
  done

  set -- \
    --ro-bind /usr /usr \
    --ro-bind-try /usr/local /usr/local \
    --ro-bind-try /opt/swe-repos /opt/swe-repos \
    "$@"

  # Network isolation unless explicitly enabled
  if [ "${DSH_SANDBOX_ALLOW_NETWORK:-false}" != "true" ]; then
    set -- --unshare-net "$@"
  fi

  # Blank allowlist rootfs (`--tmpfs /`), virtual /dev & /proc, isolated PID, drop ALL caps
  set -- \
    --tmpfs / \
    --tmpfs /tmp \
    --tmpfs /run \
    --dir /var \
    --tmpfs /var/tmp \
    --dev /dev \
    --unshare-pid \
    --proc /proc \
    --die-with-parent \
    --cap-drop ALL \
    --new-session \
    "$@"

  # Optional Linux cgroup v2 hard memory & tasks ceiling via systemd-run --user --scope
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
