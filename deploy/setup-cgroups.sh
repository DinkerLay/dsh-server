#!/usr/bin/env bash
# Idempotent systemd cgroup v2 parent slice provisioning for DSH Server v2 hard resource isolation.
#
# Creates three zero-overcommit cgroup v2 slices separating edge, database, and elastic compute:
#   1. dsh-protected.slice — Tier 0 Edge & Control Plane (gateway, redis, caddy, control-plane; Core 0, CPUWeight=800)
#   2. dsh-db.slice        — Tier 0 Dedicated Database Plane (postgres; separate 2.2 GiB memory cgroup; Core 0 CPUWeight=100 on 8vCPU, dedicated Cores 1-2 on 16+vCPU)
#   3. dsh-elastic.slice   — Tier 1 Dynamic Elastic Pool (worker-1..5, optional sandbox-1..2; exclusive Cores 1-3 on 8vCPU, CPUWeight=100)
#
# Auto-detects true SMT sibling groups in numeric CPU order (`sort -V`) from
# `/sys/devices/system/cpu/cpu*/topology/thread_siblings_list`, isolates memory cgroups with MemoryLow + MemorySwapMax=0,
# and keeps elastic Workers strictly off Core 0 while giving Workers full exclusive compute cores on 8-vCPU hosts.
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
  local val=0
  if [[ "$raw" =~ ^([0-9]+)G$ ]]; then
    val=$(( BASH_REMATCH[1] * 1024 ))
  elif [[ "$raw" =~ ^([0-9]+)M$ ]]; then
    val="${BASH_REMATCH[1]}"
  elif [[ "$raw" =~ ^([0-9]+)$ ]]; then
    val="$raw"
  else
    echo "ERROR: Invalid memory spec '$1' (use e.g. 2560M or 2G)" >&2
    exit 1
  fi
  if (( val <= 0 )); then
    echo "ERROR: Memory spec '$1' must be > 0 MiB" >&2
    exit 1
  fi
  echo "$val"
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

if [[ -z "${DSH_PROTECTED_CPUS:-}" || -z "${DSH_DB_CPUS:-}" || -z "${DSH_ELASTIC_CPUS:-}" ]]; then
  if (( NUM_PHYS_CORES >= 8 )); then
    # 16+ vCPU / 8+ physical cores: dedicated physical cores for Edge, DB, and Elastic Workers
    PROTECTED_CPUS="${CORE_GROUPS[0]}"
    DB_CPUS="${CORE_GROUPS[1]},${CORE_GROUPS[2]}"
    ELASTIC_CPUS="$(IFS=,; echo "${CORE_GROUPS[*]:3}")"
    PROTECTED_CPU_WEIGHT=800
    DB_CPU_WEIGHT=500
  elif (( NUM_PHYS_CORES >= 4 )); then
    # 8 vCPU / 4 physical cores:
    #   Core 0 (0,4)   -> dsh-protected.slice (CPUWeight=800, 2.5G) + dsh-db.slice (CPUWeight=100, 2.2G)
    #                     After hot-path PG optimizations (~0.12–0.31 cores avg at 100–500c), Edge (~0.38c) + PG (~0.31c)
    #                     use <35% of Core 0 while 8:1 CFS priority + separate memory cgroups protect Gateway/Redis.
    #   Cores 1-3 (6v) -> dsh-elastic.slice (100% exclusive to Workers — zero PG preemption, zero stranded Core 0 CPU!)
    PROTECTED_CPUS="${CORE_GROUPS[0]}"
    DB_CPUS="${CORE_GROUPS[0]}"
    ELASTIC_CPUS="$(IFS=,; echo "${CORE_GROUPS[*]:1}")"
    PROTECTED_CPU_WEIGHT=800
    DB_CPU_WEIGHT=100
  elif (( NUM_PHYS_CORES >= 2 )); then
    PROTECTED_CPUS="${CORE_GROUPS[0]}"
    DB_CPUS="${CORE_GROUPS[0]}"
    ELASTIC_CPUS="${CORE_GROUPS[1]}"
    PROTECTED_CPU_WEIGHT=800
    DB_CPU_WEIGHT=100
  elif (( TOTAL_VCPUS >= 2 )); then
    PROTECTED_CPUS="0"
    DB_CPUS="0"
    ELASTIC_CPUS="1-$((TOTAL_VCPUS - 1))"
    PROTECTED_CPU_WEIGHT=800
    DB_CPU_WEIGHT=100
  else
    PROTECTED_CPUS="0"
    DB_CPUS="0"
    ELASTIC_CPUS="0"
    PROTECTED_CPU_WEIGHT=800
    DB_CPU_WEIGHT=100
  fi
fi

PROTECTED_CPUS="${DSH_PROTECTED_CPUS:-$PROTECTED_CPUS}"
DB_CPUS="${DSH_DB_CPUS:-$DB_CPUS}"
ELASTIC_CPUS="${DSH_ELASTIC_CPUS:-$ELASTIC_CPUS}"
PROTECTED_CPU_WEIGHT="${DSH_PROTECTED_CPU_WEIGHT:-${PROTECTED_CPU_WEIGHT:-800}}"
DB_CPU_WEIGHT="${DSH_DB_CPU_WEIGHT:-${DB_CPU_WEIGHT:-100}}"

# Zero-overcommit memory budget calculation (handles partial overrides safely without overcommitting RAM!)
if (( TOTAL_MEM_MIB >= 14500 )); then
  OS_RESERVE_MIB=1638
  DEFAULT_PROT_MIB=2560
  DEFAULT_DB_MIB=2252
else
  OS_RESERVE_MIB=$(( TOTAL_MEM_MIB * 15 / 100 ))
  DEFAULT_PROT_MIB=$(( TOTAL_MEM_MIB * 18 / 100 ))
  DEFAULT_DB_MIB=$(( TOTAL_MEM_MIB * 16 / 100 ))
fi

if [[ -n "${DSH_PROTECTED_MEM_MAX:-}" ]]; then
  PROT_MIB="$(parse_mem_mib "${DSH_PROTECTED_MEM_MAX}")"
else
  PROT_MIB="${DEFAULT_PROT_MIB}"
fi

if [[ -n "${DSH_DB_MEM_MAX:-}" ]]; then
  DB_MIB="$(parse_mem_mib "${DSH_DB_MEM_MAX}")"
else
  DB_MIB="${DEFAULT_DB_MIB}"
fi

if [[ -n "${DSH_ELASTIC_MEM_MAX:-}" ]]; then
  ELASTIC_MIB="$(parse_mem_mib "${DSH_ELASTIC_MEM_MAX}")"
else
  ELASTIC_MIB=$(( TOTAL_MEM_MIB - OS_RESERVE_MIB - PROT_MIB - DB_MIB ))
  if (( ELASTIC_MIB < 1024 )); then
    echo "ERROR: Protected (${PROT_MIB}M) + DB (${DB_MIB}M) leaves insufficient RAM (${ELASTIC_MIB}M) for elastic pool on ${TOTAL_MEM_MIB}M host" >&2
    exit 1
  fi
fi

if (( PROT_MIB + DB_MIB + ELASTIC_MIB + OS_RESERVE_MIB > TOTAL_MEM_MIB )); then
  echo "ERROR: Overcommit detected! Protected (${PROT_MIB}M) + DB (${DB_MIB}M) + Elastic (${ELASTIC_MIB}M) + OS Reserve (${OS_RESERVE_MIB}M) > Host RAM (${TOTAL_MEM_MIB}M)" >&2
  exit 1
fi

# Parent slice MemoryLow so child container `mem_reservation` (`memory.low`) is genuinely enforced in cgroup v2 (P2-1)
PROT_LOW_MIB=$(( PROT_MIB < 1536 ? PROT_MIB : 1536 ))
DB_LOW_MIB=$(( DB_MIB < 1536 ? DB_MIB : 1536 ))
ELASTIC_LOW_MIB=$(( ELASTIC_MIB < 1024 ? ELASTIC_MIB / 2 : 1024 ))

PROTECTED_MEM_MAX="${PROT_MIB}M"
PROTECTED_MEM_LOW="${PROT_LOW_MIB}M"
DB_MEM_MAX="${DB_MIB}M"
DB_MEM_LOW="${DB_LOW_MIB}M"
ELASTIC_MEM_MAX="${ELASTIC_MIB}M"
ELASTIC_MEM_LOW="${ELASTIC_LOW_MIB}M"
ELASTIC_TASKS_MAX="${DSH_ELASTIC_TASKS_MAX:-2048}"

cat > /etc/systemd/system/dsh-protected.slice <<EOF
[Unit]
Description=DSH Server Tier-0 Fixed Edge & Control Plane (redis, gateway, caddy, control-plane)
Before=slices.target

[Slice]
CPUAccounting=yes
MemoryAccounting=yes
TasksAccounting=yes
CPUWeight=${PROTECTED_CPU_WEIGHT}
AllowedCPUs=${PROTECTED_CPUS}
MemoryLow=${PROTECTED_MEM_LOW}
MemoryMax=${PROTECTED_MEM_MAX}
MemorySwapMax=0
EOF

cat > /etc/systemd/system/dsh-db.slice <<EOF
[Unit]
Description=DSH Server Tier-0 Dedicated Database Plane (postgres)
Before=slices.target

[Slice]
CPUAccounting=yes
MemoryAccounting=yes
TasksAccounting=yes
CPUWeight=${DB_CPU_WEIGHT}
AllowedCPUs=${DB_CPUS}
MemoryLow=${DB_MEM_LOW}
MemoryMax=${DB_MEM_MAX}
MemorySwapMax=0
EOF

cat > /etc/systemd/system/dsh-elastic.slice <<EOF
[Unit]
Description=DSH Server Tier-1 Dynamic Elastic Pool (workers + optional local sandboxes)
Before=slices.target

[Slice]
CPUAccounting=yes
MemoryAccounting=yes
TasksAccounting=yes
CPUWeight=100
AllowedCPUs=${ELASTIC_CPUS}
MemoryLow=${ELASTIC_MEM_LOW}
MemoryMax=${ELASTIC_MEM_MAX}
MemorySwapMax=0
TasksMax=${ELASTIC_TASKS_MAX}
EOF

systemctl daemon-reload
systemctl start dsh-protected.slice dsh-db.slice dsh-elastic.slice

echo "[setup-cgroups] Provisioned systemd cgroup v2 slices on ${TOTAL_VCPUS} vCPU (${NUM_PHYS_CORES} physical cores), ${TOTAL_MEM_MIB} MiB RAM (OS reserve=${OS_RESERVE_MIB}M):"
echo "  dsh-protected.slice -> AllowedCPUs=${PROTECTED_CPUS} | CPUWeight=${PROTECTED_CPU_WEIGHT} | MemoryLow=${PROTECTED_MEM_LOW} | MemoryMax=${PROTECTED_MEM_MAX} | MemorySwapMax=0"
echo "  dsh-db.slice        -> AllowedCPUs=${DB_CPUS} | CPUWeight=${DB_CPU_WEIGHT} | MemoryLow=${DB_MEM_LOW} | MemoryMax=${DB_MEM_MAX} | MemorySwapMax=0"
echo "  dsh-elastic.slice   -> AllowedCPUs=${ELASTIC_CPUS} | CPUWeight=100 | MemoryLow=${ELASTIC_MEM_LOW} | MemoryMax=${ELASTIC_MEM_MAX} | MemorySwapMax=0 | TasksMax=${ELASTIC_TASKS_MAX}"
echo ""
echo "Ensure these match your .env when deploying with deploy/docker-compose.isolation.yml:"
echo "  DSH_PROTECTED_CPUS=${PROTECTED_CPUS}"
echo "  DSH_DB_CPUS=${DB_CPUS}"
echo "  DSH_ELASTIC_CPUS=${ELASTIC_CPUS}"
