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

if [ ! -d "$USER_WS" ] || [ -L "$USER_WS" ]; then
  printf 'dsh-sandbox: user workspace does not exist or is invalid: %s\n' "$USER_WS" >&2
  exit 126
fi

USER_ROOT="$(dirname "$USER_WS")"
if [ -L "$USER_ROOT" ]; then
  printf 'dsh-sandbox: refusing symlink user root: %s\n' "$USER_ROOT" >&2
  exit 126
fi

# Strictly isolated per-user persistent package environment ($USERS_ROOT/<uid>/env -> /opt/user-env)
USER_ENV="$USER_ROOT/env"
USER_ENV_READY=0
assert_safe_env_path() {
  _target="$1"
  if [ -L "$_target" ]; then
    printf 'dsh-sandbox: refusing symlink inside user env: %s\n' "$_target" >&2
    exit 126
  fi
  _canon="$(realpath -m -- "$_target")"
  case "$_canon" in
    "$USER_ENV"|"$USER_ENV"/*)
      return 0
      ;;
    *)
      printf 'dsh-sandbox: refusing user env path outside tenant root: %s\n' "$_target" >&2
      exit 126
      ;;
  esac
}

# Host-side ONLY validates/creates top-level `$USER_ENV` (`$USER_ROOT/env`).
# `$USER_ROOT` is never mounted inside `bwrap`, so tenants cannot swap `$USER_ENV` itself.
# All subpath scaffolding (`/opt/user-env/venv`, `bin`, `cache`, `npm-global`) executes strictly
# INSIDE `bwrap` (`--tmpfs /`, `--cap-drop ALL`) with atomic temp-file + `mv`/`ln -snf` so host root
# NEVER writes, `chmod`s, or creates symlinks inside a tenant-writable directory (fixes P0-1 & P1-1).
if [ -L "$USER_ENV" ]; then
  printf 'dsh-sandbox: refusing symlink user env root: %s\n' "$USER_ENV" >&2
  exit 126
fi

if [ "$MODE" = "workspace-write" ]; then
  assert_safe_env_path "$USER_ENV"
  if [ ! -e "$USER_ENV" ]; then
    mkdir -m 0750 "$USER_ENV" 2>/dev/null || true
  fi
  if [ -L "$USER_ENV" ] || [ ! -d "$USER_ENV" ]; then
    printf 'dsh-sandbox: refusing invalid user env root: %s\n' "$USER_ENV" >&2
    exit 126
  fi
  assert_safe_env_path "$USER_ENV"
  USER_ENV_READY=1
elif [ -d "$USER_ENV" ]; then
  assert_safe_env_path "$USER_ENV"
  USER_ENV_READY=1
fi

# Strictly isolated per-user persistent /tmp ($USERS_ROOT/<uid>/tmp -> /tmp) in workspace-write mode.
# Matches StrictUserSandboxedFileSystem quota accounting (workspace + tmp + env) so multi-step
# agent scripts written to /tmp persist seamlessly across sequential bash calls and light/heavy nodes
# without any cross-user leakage. Read-only mode retains an ephemeral --tmpfs /tmp scratchpad.
USER_TMP="$USER_ROOT/tmp"
USER_TMP_READY=0
assert_safe_tmp_path() {
  _target="$1"
  if [ -L "$_target" ]; then
    printf 'dsh-sandbox: refusing symlink inside user tmp: %s\n' "$_target" >&2
    exit 126
  fi
  _canon="$(realpath -m -- "$_target")"
  case "$_canon" in
    "$USER_TMP"|"$USER_TMP"/*)
      return 0
      ;;
    *)
      printf 'dsh-sandbox: refusing user tmp path outside tenant root: %s\n' "$_target" >&2
      exit 126
      ;;
  esac
}

if [ -L "$USER_TMP" ]; then
  printf 'dsh-sandbox: refusing symlink user tmp root: %s\n' "$USER_TMP" >&2
  exit 126
fi

if [ "$MODE" = "workspace-write" ]; then
  assert_safe_tmp_path "$USER_TMP"
  if [ ! -e "$USER_TMP" ]; then
    mkdir -m 0750 "$USER_TMP" 2>/dev/null || true
  fi
  if [ -L "$USER_TMP" ] || [ ! -d "$USER_TMP" ]; then
    printf 'dsh-sandbox: refusing invalid user tmp root: %s\n' "$USER_TMP" >&2
    exit 126
  fi
  assert_safe_tmp_path "$USER_TMP"
  USER_TMP_READY=1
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

BASE_SAFE_PATH="/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"
NVM_NODE_DIR=""
if [ -d "/opt/nvm/versions/node/v24.24.0" ]; then
  NVM_NODE_DIR="/opt/nvm/versions/node/v24.24.0"
  BASE_SAFE_PATH="${NVM_NODE_DIR}/bin:${BASE_SAFE_PATH}"
fi
if [ "$USER_ENV_READY" -eq 1 ]; then
  SAFE_PATH="/opt/user-env/venv/bin:/opt/user-env/npm-global/bin:/opt/user-env/bin:${BASE_SAFE_PATH}"
else
  SAFE_PATH="$BASE_SAFE_PATH"
fi

CPU_SEC="${DSH_SANDBOX_MAX_CPU_SEC:-120}"
MAX_PROCS="${DSH_SANDBOX_MAX_PROCS:-64}"
MAX_FILE_BYTES="${DSH_SANDBOX_MAX_FILE_BYTES:-268435456}"
NODE_HEAP_MB="${DSH_SANDBOX_NODE_MAX_OLD_SPACE_MB:-512}"

# In-sandbox atomic PEP 405 venv & cache bootstrapper (runs strictly inside bwrap namespace; uses mktemp since $$ is always 2 under --unshare-pid; R2-P1-1).
IN_SANDBOX_ENV_INIT='if [ ! -f /opt/user-env/venv/pyvenv.cfg ] || [ ! -x /opt/user-env/venv/bin/python3 ] || [ ! -x /opt/user-env/venv/bin/pip ]; then mkdir -p /opt/user-env/bin /opt/user-env/npm-global/bin /opt/user-env/cache/pip /opt/user-env/cache/npm /opt/user-env/venv/bin 2>/dev/null || true; _py=""; if [ -x /usr/bin/python3 ]; then _py="/usr/bin/python3"; elif [ -x /usr/local/bin/python3 ]; then _py="/usr/local/bin/python3"; fi; if [ -n "$_py" ] && [ -d /opt/user-env/venv/bin ]; then _t="$(mktemp /opt/user-env/venv/.pyvenv.XXXXXX 2>/dev/null || true)"; if [ -n "$_t" ]; then if printf "home = %s\ninclude-system-site-packages = true\n" "${_py%/*}" > "$_t" 2>/dev/null; then chmod 0644 "$_t" 2>/dev/null || true; mv -f "$_t" /opt/user-env/venv/pyvenv.cfg 2>/dev/null || rm -f "$_t" 2>/dev/null || true; else rm -f "$_t" 2>/dev/null || true; fi; fi; ln -snf "$_py" /opt/user-env/venv/bin/python3 2>/dev/null || true; ln -snf python3 /opt/user-env/venv/bin/python 2>/dev/null || true; for _p in pip pip3; do _tp="$(mktemp "/opt/user-env/venv/bin/.${_p}.XXXXXX" 2>/dev/null || true)"; if [ -n "$_tp" ]; then if printf "#!/bin/sh\nexec /opt/user-env/venv/bin/python3 -m pip \"\$@\"\n" > "$_tp" 2>/dev/null; then chmod 0755 "$_tp" 2>/dev/null || true; mv -f "$_tp" "/opt/user-env/venv/bin/${_p}" 2>/dev/null || rm -f "$_tp" 2>/dev/null || true; else rm -f "$_tp" 2>/dev/null || true; fi; fi; done; fi; fi; exec "$@"'

run_bwrap() {
  if [ "$MODE" = "workspace-write" ]; then
    WS_BIND_FLAG="--bind"
  else
    WS_BIND_FLAG="--ro-bind"
  fi

  # Scaffold /opt/user-env strictly inside bwrap namespace on workspace-write runs (P0-1/P1-1)
  if [ "$MODE" = "workspace-write" ] && [ "$USER_ENV_READY" -eq 1 ]; then
    set -- /bin/sh -c "$IN_SANDBOX_ENV_INIT" dsh-env-init "$@"
  fi

  # Prepend prlimit if available
  if [ -x /usr/bin/prlimit ]; then
    set -- /usr/bin/prlimit "--cpu=$CPU_SEC" "--nproc=$MAX_PROCS" "--fsize=$MAX_FILE_BYTES" -- "$@"
  fi

  # Prepend `--` and hardened environment (only export /opt/user-env vars when USER_ENV_READY=1; P2-2)
  if [ "$USER_ENV_READY" -eq 1 ]; then
    set -- \
      --setenv DSH_USER_ENV "/opt/user-env" \
      --setenv VIRTUAL_ENV "/opt/user-env/venv" \
      --setenv PIP_CACHE_DIR "/opt/user-env/cache/pip" \
      --setenv PIP_BREAK_SYSTEM_PACKAGES "1" \
      --setenv NPM_CONFIG_PREFIX "/opt/user-env/npm-global" \
      --setenv NPM_CONFIG_CACHE "/opt/user-env/cache/npm" \
      -- "$@"
  else
    set -- -- "$@"
  fi

  set -- \
    --chdir "$TARGET_CWD" \
    --clearenv \
    --setenv PATH "$SAFE_PATH" \
    --setenv HOME "$USER_WS" \
    --setenv DSH_WORKSPACE "/workspace" \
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
    "$@"

  # Bind ONLY this user's own workspace at both canonical $USER_WS and standard /workspace alias,
  # plus their isolated persistent /opt/user-env overlay (zero cross-user leakage).
  if [ "$USER_ENV_READY" -eq 1 ]; then
    set -- --dir /opt "$WS_BIND_FLAG" "$USER_ENV" /opt/user-env "$@"
  fi
  set -- "$WS_BIND_FLAG" "$USER_WS" /workspace "$WS_BIND_FLAG" "$USER_WS" "$USER_WS" "$@"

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

  # Blank allowlist rootfs (`--tmpfs /`), per-user persistent /tmp (workspace-write) or ephemeral /tmp (read-only),
  # virtual /dev & /proc, isolated PID, drop ALL caps
  if [ "$USER_TMP_READY" -eq 1 ]; then
    set -- --bind "$USER_TMP" /tmp "$@"
  else
    set -- --tmpfs /tmp "$@"
  fi
  set -- \
    --tmpfs / \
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

  # Native per-execution Linux cgroup v2 enrollment (INV-S2):
  # Writing `$$` before `exec bwrap` places bwrap and its entire descendant tree inside the
  # pre-configured `/sys/fs/cgroup/exec/<execId>` cgroup (cpu.max, memory.max, pids.max, oom.group=1)
  # with ZERO spawn race window; `--clearenv` ensures tenant code never sees DSH_EXEC_CGROUP_DIR.
  if [ -n "${DSH_EXEC_CGROUP_DIR:-}" ]; then
    _cg_canon="$(realpath -m -- "$DSH_EXEC_CGROUP_DIR")"
    case "$_cg_canon" in
      /sys/fs/cgroup/exec/*)
        if [ -L "$_cg_canon" ] || [ -L "$_cg_canon/cgroup.procs" ] || [ ! -d "$_cg_canon" ] || [ ! -w "$_cg_canon/cgroup.procs" ]; then
          printf 'dsh-sandbox: invalid or unwritable exec cgroup directory (%s)\n' "$_cg_canon" >&2
          exit 126
        fi
        if ! printf '%s\n' "$$" > "$_cg_canon/cgroup.procs"; then
          printf 'dsh-sandbox: failed to enroll pid into exec cgroup (%s)\n' "$_cg_canon" >&2
          exit 126
        fi
        ;;
      *)
        printf 'dsh-sandbox: refusing exec cgroup outside /sys/fs/cgroup/exec (%s)\n' "$_cg_canon" >&2
        exit 126
        ;;
    esac
    exec bwrap "$@"
  fi

  # Optional Linux cgroup v2 hard memory & tasks ceiling via systemd-run --user --scope (bare-metal fallback)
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
