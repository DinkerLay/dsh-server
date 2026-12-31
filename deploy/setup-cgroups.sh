#!/usr/bin/env bash
# Idempotent systemd cgroup v2 parent slice provisioning for DSH Server v2 hard resource isolation.
#
# Creates two non-overlapping physical-core + zero-overcommit memory slices:
#   1. dsh-protected.slice — Tier 0 Fixed Protected Plane (postgres, redis, gateway, caddy, control-plane)
#   2. dsh-elastic.slice   — Tier 1 Dynamic Elastic Pool (worker-1..5, sandbox-1..2)
#
# Auto-detects true SMT sibling groups from /sys/devices/system/cpu/cpu*/topology/thread_siblings_list
# so protected & elastic pools NEVER collide on the same physical CPU core.
#
# Usage:
#   sudo bash deploy/setup-cgroups.sh
#
# Optional overrides via environment variables:
#   DSH_PROTECTED_CPUS="0,4"
#   DSH_ELASTIC_CPUS="1-3,5-7"
#   DSH_PROTECTED_MEM_MAX="4608M"   # 4.5 GiB
#   DSH_ELASTIC_MEM_MAX="9728M"     # 9.5 GiB
#   DSH_ELASTIC_TASKS_MAX="2048"

set -euo pipefail

if [[ "${EUID:-$(id -u)}" -ne 0 ]]; then
  echo "ERROR: deploy/setup-cgroups.sh must be run as root (e.g. sudo bash deploy/setup-cgroups.sh)" >&2
  exit 1
fi

if [[ "$(stat -fc %T /sys/fs/cgroup 2>/dev/null || true)" != "cgroup2fs" ]]; then
  echo "ERROR: Linux cgroup v2 (cgroup2fs) is required at /sys/fs/cgroup" >&2
  exit 1
fi

# Detect unique physical core sibling groups in deterministic order
mapfile -t CORE_GROUPS < <(
  for f in /sys/devices/system/cpu/cpu[0-9]*/topology/thread_siblings_list; do
    [[ -r "$f" ]] && cat "$f"
  done | awk '!seen[$0]++'
)

TOTAL_VCPUS="$(nproc)"
TOTAL_MEM_MIB="$(awk '/^MemTotal:/ { printf "%d", $2/1024 }' /proc/meminfo)"
NUM_PHYS_CORES="${#CORE_GROUPS[@]}"

if [[ -z "${DSH_PROTECTED_CPUS:-}" || -z "${DSH_ELASTIC_CPUS:-}" ]]; then
  if (( NUM_PHYS_CORES >= 8 )); then
    # 16+ vCPU (8+ physical cores): 2 full physical cores protected, remaining elastic
    PROTECTED_CPUS="${CORE_GROUPS[0]},${CORE_GROUPS[1]}"
    ELASTIC_CPUS="$(IFS=,; echo "${CORE_GROUPS[*]:2}")"
  elif (( NUM_PHYS_CORES >= 2 )); then
    # 4..7 physical cores (e.g. 8 vCPU = 4 physical cores × 2 SMT): 1 full physical core protected, rest elastic
    PROTECTED_CPUS="${CORE_GROUPS[0]}"
    ELASTIC_CPUS="$(IFS=,; echo "${CORE_GROUPS[*]:1}")"
  elif (( TOTAL_VCPUS >= 2 )); then
    PROTECTED_CPUS="0"
    ELASTIC_CPUS="1-$((TOTAL_VCPUS - 1))"
  else
    PROTECTED_CPUS="0"
    ELASTIC_CPUS="0"
  fi
fi

PROTECTED_CPUS="${DSH_PROTECTED_CPUS:-$PROTECTED_CPUS}"
ELASTIC_CPUS="${DSH_ELASTIC_CPUS:-$ELASTIC_CPUS}"

# Default memory budgets calibrated for 16 GiB RAM (1.6G OS + 4.5G Protected + 9.5G Elastic = 15.6G, zero overcommit)
if [[ -z "${DSH_PROTECTED_MEM_MAX:-}" || -z "${DSH_ELASTIC_MEM_MAX:-}" ]]; then
  if (( TOTAL_MEM_MIB >= 14500 )); then
    OS_RESERVE_MIB=1638
    DEFAULT_PROT_MIB=4608
    DEFAULT_ELASTIC_MIB=$(( TOTAL_MEM_MIB - OS_RESERVE_MIB - DEFAULT_PROT_MIB ))
    (( DEFAULT_ELASTIC_MIB < 4096 )) && DEFAULT_ELASTIC_MIB=4096
  else
    # Smaller dev/staging host fallback (proportional, zero overcommit)
    OS_RESERVE_MIB=$(( TOTAL_MEM_MIB * 15 / 100 ))
    DEFAULT_PROT_MIB=$(( TOTAL_MEM_MIB * 30 / 100 ))
    DEFAULT_ELASTIC_MIB=$(( TOTAL_MEM_MIB - OS_RESERVE_MIB - DEFAULT_PROT_MIB ))
  fi
fi

PROTECTED_MEM_MAX="${DSH_PROTECTED_MEM_MAX:-${DEFAULT_PROT_MIB}M}"
ELASTIC_MEM_MAX="${DSH_ELASTIC_MEM_MAX:-${DEFAULT_ELASTIC_MIB}M}"
ELASTIC_TASKS_MAX="${DSH_ELASTIC_TASKS_MAX:-2048}"

cat > /etc/systemd/system/dsh-protected.slice <<EOF
[Unit]
Description=DSH Server Tier-0 Fixed Protected Plane (postgres, redis, gateway, caddy, control-plane)
Before=slices.target

[Slice]
CPUAccounting=yes
MemoryAccounting=yes
TasksAccounting=yes
AllowedCPUs=${PROTECTED_CPUS}
MemoryMax=${PROTECTED_MEM_MAX}
EOF

cat > /etc/systemd/system/dsh-elastic.slice <<EOF
[Unit]
Description=DSH Server Tier-1 Dynamic Elastic Pool (workers + sandboxes)
Before=slices.target

[Slice]
CPUAccounting=yes
MemoryAccounting=yes
TasksAccounting=yes
AllowedCPUs=${ELASTIC_CPUS}
MemoryMax=${ELASTIC_MEM_MAX}
TasksMax=${ELASTIC_TASKS_MAX}
EOF

systemctl daemon-reload
systemctl start dsh-protected.slice dsh-elastic.slice

echo "[setup-cgroups] Provisioned systemd cgroup v2 slices on ${TOTAL_VCPUS} vCPU (${NUM_PHYS_CORES} physical cores), ${TOTAL_MEM_MIB} MiB RAM:"
echo "  dsh-protected.slice -> AllowedCPUs=${PROTECTED_CPUS} | MemoryMax=${PROTECTED_MEM_MAX}"
echo "  dsh-elastic.slice   -> AllowedCPUs=${ELASTIC_CPUS} | MemoryMax=${ELASTIC_MEM_MAX} | TasksMax=${ELASTIC_TASKS_MAX}"
echo ""
echo "Export or add to .env if deploying with deploy/docker-compose.isolation.yml:"
echo "  DSH_PROTECTED_CPUS=${PROTECTED_CPUS}"
echo "  DSH_ELASTIC_CPUS=${ELASTIC_CPUS}"
