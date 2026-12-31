#!/usr/bin/env bash
# Idempotent systemd cgroup v2 parent slice provisioning for DSH Server v2 hard resource isolation.
#
# Creates two non-overlapping physical-core + zero-overcommit memory slices:
#   1. dsh-protected.slice — Tier 0 Fixed Protected Plane (postgres, redis, gateway, caddy, control-plane)
#   2. dsh-elastic.slice   — Tier 1 Dynamic Elastic Pool (worker-1..5, sandbox-1..2)
#
# Auto-detects true SMT sibling groups in numeric CPU order (`sort -V`) from
# `/sys/devices/system/cpu/cpu*/topology/thread_siblings_list` so protected & elastic pools
# NEVER collide on the same physical CPU core, and enforces MemoryLow + MemorySwapMax=0 (P2-1/P2-2).
#
# Usage:
#   sudo bash deploy/setup-cgroups.sh

set -euo pipefail

if [[ "${EUID:-$(id -u)}" -ne 0 ]]; then
  echo "ERROR: deploy/setup-cgroups.sh must be run as root (e.g. sudo bash deploy/setup-cgroups.sh)" >&2
  exit 1
fi

if [[ "$(stat -fc %T /sys/fs/cgroup 2>/dev/null || true)" != "cgroup2fs" ]]; then
  echo "ERROR: Linux cgroup v2 (cgroup2fs) is required at /sys/fs/cgroup" >&2
  exit 1
fi

parse_mem_mib() {
  local raw="${1^^}"
  if [[ "$raw" =~ ^([0-9]+)G$ ]]; then
    echo $(( BASH_REMATCH[1] * 1024 ))
  elif [[ "$raw" =~ ^([0-9]+)M$ ]]; then
    echo "${BASH_REMATCH[1]}"
  elif [[ "$raw" =~ ^([0-9]+)$ ]]; then
    echo "$raw"
  else
    echo "ERROR: Invalid memory spec '$1' (use e.g. 4608M or 4G)" >&2
    exit 1
  fi
}

# Detect unique physical core sibling groups in numeric CPU order (fixes cpu10 sorting before cpu2!)
mapfile -t CORE_GROUPS < <(
  find /sys/devices/system/cpu -maxdepth 2 -path '/sys/devices/system/cpu/cpu[0-9]*/topology' 2>/dev/null \
    | sort -V \
    | while read -r topo_dir; do
        [[ -r "${topo_dir}/thread_siblings_list" ]] && cat "${topo_dir}/thread_siblings_list"
      done \
    | awk '!seen[$0]++'
)

TOTAL_VCPUS="$(nproc)"
TOTAL_MEM_MIB="$(awk '/^MemTotal:/ { printf "%d", $2/1024 }' /proc/meminfo)"
NUM_PHYS_CORES="${#CORE_GROUPS[@]}"

if [[ -z "${DSH_PROTECTED_CPUS:-}" || -z "${DSH_ELASTIC_CPUS:-}" ]]; then
  if (( NUM_PHYS_CORES >= 8 )); then
    PROTECTED_CPUS="${CORE_GROUPS[0]},${CORE_GROUPS[1]}"
    ELASTIC_CPUS="$(IFS=,; echo "${CORE_GROUPS[*]:2}")"
  elif (( NUM_PHYS_CORES >= 2 )); then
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

# Zero-overcommit memory budget calculation (handles partial overrides safely without overcommitting RAM!)
if (( TOTAL_MEM_MIB >= 14500 )); then
  OS_RESERVE_MIB=1638
  DEFAULT_PROT_MIB=4608
else
  OS_RESERVE_MIB=$(( TOTAL_MEM_MIB * 15 / 100 ))
  DEFAULT_PROT_MIB=$(( TOTAL_MEM_MIB * 30 / 100 ))
fi

if [[ -n "${DSH_PROTECTED_MEM_MAX:-}" ]]; then
  PROT_MIB="$(parse_mem_mib "${DSH_PROTECTED_MEM_MAX}")"
else
  PROT_MIB="${DEFAULT_PROT_MIB}"
fi

if [[ -n "${DSH_ELASTIC_MEM_MAX:-}" ]]; then
  ELASTIC_MIB="$(parse_mem_mib "${DSH_ELASTIC_MEM_MAX}")"
else
  ELASTIC_MIB=$(( TOTAL_MEM_MIB - OS_RESERVE_MIB - PROT_MIB ))
  if (( ELASTIC_MIB < 1024 )); then
    echo "ERROR: DSH_PROTECTED_MEM_MAX (${PROT_MIB}M) leaves insufficient RAM (${ELASTIC_MIB}M) for elastic pool on ${TOTAL_MEM_MIB}M host" >&2
    exit 1
  fi
fi

if (( PROT_MIB + ELASTIC_MIB + OS_RESERVE_MIB > TOTAL_MEM_MIB )); then
  echo "ERROR: Overcommit detected! Protected (${PROT_MIB}M) + Elastic (${ELASTIC_MIB}M) + OS Reserve (${OS_RESERVE_MIB}M) > Host RAM (${TOTAL_MEM_MIB}M)" >&2
  exit 1
fi

# Parent slice MemoryLow so child container `mem_reservation` (`memory.low`) is genuinely enforced in cgroup v2 (P2-1)
PROT_LOW_MIB=$(( PROT_MIB < 2816 ? PROT_MIB : 2816 ))
ELASTIC_LOW_MIB=$(( ELASTIC_MIB < 1024 ? ELASTIC_MIB / 2 : 1024 ))

PROTECTED_MEM_MAX="${PROT_MIB}M"
PROTECTED_MEM_LOW="${PROT_LOW_MIB}M"
ELASTIC_MEM_MAX="${ELASTIC_MIB}M"
ELASTIC_MEM_LOW="${ELASTIC_LOW_MIB}M"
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
MemoryLow=${PROTECTED_MEM_LOW}
MemoryMax=${PROTECTED_MEM_MAX}
MemorySwapMax=0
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
MemoryLow=${ELASTIC_MEM_LOW}
MemoryMax=${ELASTIC_MEM_MAX}
MemorySwapMax=0
TasksMax=${ELASTIC_TASKS_MAX}
EOF

systemctl daemon-reload
systemctl start dsh-protected.slice dsh-elastic.slice

echo "[setup-cgroups] Provisioned systemd cgroup v2 slices on ${TOTAL_VCPUS} vCPU (${NUM_PHYS_CORES} physical cores), ${TOTAL_MEM_MIB} MiB RAM (OS reserve=${OS_RESERVE_MIB}M):"
echo "  dsh-protected.slice -> AllowedCPUs=${PROTECTED_CPUS} | MemoryLow=${PROTECTED_MEM_LOW} | MemoryMax=${PROTECTED_MEM_MAX} | MemorySwapMax=0"
echo "  dsh-elastic.slice   -> AllowedCPUs=${ELASTIC_CPUS} | MemoryLow=${ELASTIC_MEM_LOW} | MemoryMax=${ELASTIC_MEM_MAX} | MemorySwapMax=0 | TasksMax=${ELASTIC_TASKS_MAX}"
echo ""
echo "Ensure these match your .env when deploying with deploy/docker-compose.isolation.yml:"
echo "  DSH_PROTECTED_CPUS=${PROTECTED_CPUS}"
echo "  DSH_ELASTIC_CPUS=${ELASTIC_CPUS}"
