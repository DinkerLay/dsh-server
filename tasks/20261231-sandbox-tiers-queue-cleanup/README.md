# Task `20261231-sandbox-tiers-queue-cleanup`

- **Level**: `L2` (cross-package sandbox scheduling, tiering, queue fairness, legacy mock-llm removal, live Dual-VM 500c validation)
- **Rules**: Follows `dev-rules-v2.md` (A2/A3/A4/A5/B1/B5/C1-C5/D1-D7)
- **Status**: `IN_PROGRESS`

## Goals
1. **Break Dual-Track Legacy Mock LLM (A4)**: Physically remove all in-repo legacy mock-llm server and old dataset scripts from `DinkerLay/dsh-server`, delegating 100% of mock inference & multi-benchmark datasets to the standalone open-source [`DinkerLay/mock-llm`](https://github.com/DinkerLay/mock-llm) repository.
2. **Explicit `light` vs `heavy` Sandbox Tiering**: Introduce first-class `SandboxProfile` (`'light' | 'heavy'`) in heartbeats, command routing, container images (`Dockerfile.sandbox-light` vs `Dockerfile.sandbox-heavy`), VM-2 compose topology (`sandbox-light-1` + `sandbox-heavy-1/2`), and Control Plane autoscaler + `/ops` UI, while preserving **seamless shared-workspace continuity** over VPC NFSv4.2 across light and heavy sandboxes for the same user (with strict per-user `bwrap` isolation).
3. **Cross-Node Fair Task Queueing & Spillover**: Upgrade `SandboxExecutionQueue` to per-user Round-Robin fair scheduling with configurable timeout & rich queue telemetry, and add pre-upgrade `503/429` fast-probe spillover across ordered candidate sandbox nodes in BOTH the native C `dsh-sandbox-proxy` binary and JS `proxy-client.ts`.
4. **Live Dual-VM 500-Concurrency Drain-Pool Benchmark**: Verify the upgraded dual-tier architecture under realistic 50 users × 10 concurrent sessions (`500c`) against `@dinkerlay/mock-llm` (1,045 C5-verified scenarios across 8 categories), then restore clean production state.
