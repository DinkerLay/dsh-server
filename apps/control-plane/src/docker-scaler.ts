import fs from 'node:fs'
import http from 'node:http'

export interface AutoscaledContainerInfo {
  containerId: string
  name: string
  nodeId: string
  role: 'worker' | 'sandbox'
  state: string
  createdAt?: number
}

export interface ScalerAvailability {
  available: boolean
  socketPath: string
  reason?: string
}

export interface ScaleUpWorkerResult {
  ok: boolean
  nodeId: string
  containerId?: string
  port?: number
  error?: string
}

export interface ScaleDownWorkerResult {
  ok: boolean
  nodeId: string
  containerId?: string
  error?: string
}

export interface ElasticNodeScaler {
  isAvailable(): Promise<ScalerAvailability>
  listAutoscaledWorkers(): Promise<AutoscaledContainerInfo[]>
  listEnvDriftedWorkers?(): Promise<string[]>
  scaleUpWorker(nextIndex: number): Promise<ScaleUpWorkerResult>
  scaleDownWorker(nodeId: string): Promise<ScaleDownWorkerResult>
}

export interface DockerSocketNodeScalerOptions {
  socketPath?: string
  templateService?: string
  workerMemoryLimitBytes?: number
  workerCpuShares?: number
}

const PROTECTED_BASE_NODES = new Set(['worker-1', 'worker-2', 'sandbox-1', 'sandbox-2', 'gateway-1', 'control-plane-1'])

interface DockerContainerSummary {
  Id: string
  Names?: string[]
  Labels?: Record<string, string>
  State?: string
  Created?: number
}

interface DockerContainerInspect {
  Id: string
  Name?: string
  Config?: {
    Image?: string
    Cmd?: string[]
    Env?: string[]
    WorkingDir?: string
    Labels?: Record<string, string>
  }
  HostConfig?: {
    NetworkMode?: string
    Binds?: string[]
    Mounts?: Array<{
      Type?: string
      Source?: string
      Target?: string
      ReadOnly?: boolean
    }>
    CgroupParent?: string
    CpusetCpus?: string
    Memory?: number
    MemoryReservation?: number
    OomScoreAdj?: number
    PidsLimit?: number
    CpuShares?: number
    NanoCpus?: number
    Init?: boolean
    Ulimits?: Array<{
      Name: string
      Soft: number
      Hard: number
    }>
  }
  NetworkSettings?: {
    Networks?: Record<string, { NetworkID?: string; Aliases?: string[] }>
  }
}

/**
 * Zero-dependency Docker Engine Unix Socket Autoscaler for single-host elastic Worker scale-out/scale-in.
 *
 * Enforces INV-2 (NEVER touches protected base HA nodes `worker-1`, `worker-2`, `sandbox-1`, `sandbox-2`
 * or any container missing `dsh.autoscaled=true`), INV-8 (explicit degraded reporting if socket is unavailable),
 * and ISO-3 (autoscaled workers strictly inherit template cgroup/cpuset/memory/OOM/pids/ulimits isolation).
 */
export class DockerSocketNodeScaler implements ElasticNodeScaler {
  private readonly socketPath: string
  private readonly templateService: string
  private readonly explicitWorkerMemoryLimitBytes?: number
  private readonly defaultWorkerMemoryLimitBytes: number
  private readonly explicitWorkerCpuShares?: number
  private readonly defaultWorkerCpuShares: number

  constructor(opts: DockerSocketNodeScalerOptions = {}) {
    this.socketPath = opts.socketPath ?? process.env.DSH_DOCKER_SOCKET_PATH ?? '/var/run/docker.sock'
    this.templateService = opts.templateService ?? process.env.DSH_AUTOSCALE_TEMPLATE_SERVICE ?? 'worker-1'
    const envMem = process.env.DSH_AUTOSCALE_WORKER_MEM_BYTES
      ? Number(process.env.DSH_AUTOSCALE_WORKER_MEM_BYTES)
      : undefined
    this.explicitWorkerMemoryLimitBytes =
      opts.workerMemoryLimitBytes ?? (envMem && Number.isFinite(envMem) && envMem > 0 ? envMem : undefined)
    this.defaultWorkerMemoryLimitBytes = Math.round(1.8 * 1024 * 1024 * 1024)
    this.explicitWorkerCpuShares = opts.workerCpuShares
    this.defaultWorkerCpuShares = 1024
  }

  private requestJson<T>(
    method: string,
    apiPath: string,
    body?: unknown,
    timeoutMs = 15_000,
  ): Promise<{ status: number; data: T; raw: string }> {
    return new Promise((resolve, reject) => {
      const payload = body !== undefined ? JSON.stringify(body) : undefined
      const req = http.request(
        {
          socketPath: this.socketPath,
          path: apiPath,
          method,
          timeout: timeoutMs,
          headers: payload
            ? {
                'content-type': 'application/json',
                'content-length': Buffer.byteLength(payload),
              }
            : undefined,
        },
        (res) => {
          const chunks: Buffer[] = []
          res.on('data', (c: Buffer) => chunks.push(c))
          res.on('end', () => {
            const raw = Buffer.concat(chunks).toString('utf8')
            let data: unknown = {}
            if (raw.trim()) {
              try {
                data = JSON.parse(raw)
              } catch {
                data = { message: raw }
              }
            }
            resolve({ status: res.statusCode ?? 0, data: data as T, raw })
          })
        },
      )
      req.on('timeout', () => req.destroy(new Error(`Docker socket timeout on ${method} ${apiPath}`)))
      req.on('error', reject)
      if (payload) req.write(payload)
      req.end()
    })
  }

  async isAvailable(): Promise<ScalerAvailability> {
    if (!fs.existsSync(this.socketPath)) {
      return {
        available: false,
        socketPath: this.socketPath,
        reason: `Docker socket not found at ${this.socketPath} (Sandbox slot coordination & Prometheus /metrics remain active)`,
      }
    }
    try {
      const res = await this.requestJson<{ message?: string }>('GET', '/_ping', undefined, 3_000)
      if (res.status >= 200 && res.status < 300) {
        return { available: true, socketPath: this.socketPath }
      }
      return {
        available: false,
        socketPath: this.socketPath,
        reason: `Docker ping returned HTTP ${res.status}: ${res.raw.slice(0, 120)}`,
      }
    } catch (err) {
      return {
        available: false,
        socketPath: this.socketPath,
        reason: err instanceof Error ? err.message : String(err),
      }
    }
  }

  private async listAllContainers(): Promise<DockerContainerSummary[]> {
    const res = await this.requestJson<DockerContainerSummary[]>('GET', '/containers/json?all=1')
    if (res.status < 200 || res.status >= 300 || !Array.isArray(res.data)) {
      throw new Error(`Docker list containers failed (HTTP ${res.status}): ${res.raw.slice(0, 200)}`)
    }
    return res.data
  }

  async listAutoscaledWorkers(): Promise<AutoscaledContainerInfo[]> {
    const avail = await this.isAvailable()
    if (!avail.available) return []
    const all = await this.listAllContainers()
    const out: AutoscaledContainerInfo[] = []
    for (const c of all) {
      const labels = c.Labels ?? {}
      if (labels['dsh.autoscaled'] !== 'true') continue
      if (labels['dsh.node_role'] && labels['dsh.node_role'] !== 'worker') continue
      const nodeId = labels['dsh.node_id'] ?? ''
      if (!nodeId || PROTECTED_BASE_NODES.has(nodeId)) continue
      out.push({
        containerId: c.Id,
        name: (c.Names?.[0] ?? c.Id.slice(0, 12)).replace(/^\//, ''),
        nodeId,
        role: 'worker',
        state: c.State ?? 'unknown',
        createdAt: c.Created,
      })
    }
    return out.sort((a, b) => a.nodeId.localeCompare(b.nodeId))
  }

  private async findTemplateWorker(): Promise<DockerContainerInspect> {
    const all = await this.listAllContainers()
    // Exclude autoscaled workers and ad-hoc `docker run` / `compose run` containers that may inherit
    // `com.docker.compose.service=worker-1` baked into the built Docker image!
    const isBaseTemplateCandidate = (c: DockerContainerSummary): boolean => {
      const labels = c.Labels ?? {}
      if (labels['dsh.autoscaled'] === 'true') return false
      if (labels['com.docker.compose.oneoff'] === 'True') return false
      const names = c.Names ?? []
      const hasComposeName = names.some(
        (n) => n.endsWith(`-${this.templateService}-1`) || n === `/${this.templateService}`,
      )
      const isOfficialComposeService =
        labels['com.docker.compose.service'] === this.templateService &&
        (labels['com.docker.compose.oneoff'] === 'False' || hasComposeName)
      return isOfficialComposeService || hasComposeName
    }

    const match =
      all.find((c) => isBaseTemplateCandidate(c) && c.State === 'running') ??
      all.find((c) => isBaseTemplateCandidate(c))

    if (!match) {
      throw new Error(`Template worker container (${this.templateService}) not found via Docker socket`)
    }
    const inspect = await this.requestJson<DockerContainerInspect>('GET', `/containers/${encodeURIComponent(match.Id)}/json`)
    if (inspect.status < 200 || inspect.status >= 300) {
      throw new Error(`Docker inspect template failed (HTTP ${inspect.status})`)
    }
    return inspect.data
  }

  async scaleUpWorker(nextIndex: number): Promise<ScaleUpWorkerResult> {
    if (!Number.isInteger(nextIndex) || nextIndex < 3 || nextIndex > 50) {
      return {
        ok: false,
        nodeId: `worker-${String(nextIndex)}`,
        error: `INVALID_WORKER_INDEX: nextIndex must be an integer between 3 and 50 (received ${String(nextIndex)})`,
      }
    }
    const idx = nextIndex
    const nodeId = `worker-${idx}`
    const port = 3080 + idx

    const avail = await this.isAvailable()
    if (!avail.available) {
      return { ok: false, nodeId, error: avail.reason ?? 'Docker socket unavailable' }
    }

    try {
      const template = await this.findTemplateWorker()
      const image = template.Config?.Image ?? 'dsh-server:v2'
      const rawCmd = template.Config?.Cmd
      const cmd =
        Array.isArray(rawCmd) && rawCmd.some((arg) => arg.includes('worker/dist/server.js'))
          ? rawCmd
          : ['node', 'apps/worker/dist/server.js']
      const workDir = template.Config?.WorkingDir ?? '/app'

      // Clone template environment variables (preserves PG/Redis/secrets AND active bench mock-llm overlay vars!)
      const envMap = new Map<string, string>()
      for (const entry of template.Config?.Env ?? []) {
        const eq = entry.indexOf('=')
        if (eq > 0) envMap.set(entry.slice(0, eq), entry.slice(eq + 1))
      }
      envMap.set('DSH_NODE_ID', nodeId)
      envMap.set('TENANCY_MODE', 'multi')
      envMap.set('DSH_NODE_TIER', 'shared')
      envMap.set('WORKER_HOST', '0.0.0.0')
      envMap.set('WORKER_PORT', String(port))
      envMap.set('DSH_NODE_ENDPOINT_URL', `http://${nodeId}:${port}`)
      const envList = [...envMap.entries()].map(([k, v]) => `${k}=${v}`)

      const networkNames = Object.keys(template.NetworkSettings?.Networks ?? {})
      const primaryNet = networkNames[0] ?? template.HostConfig?.NetworkMode ?? 'bridge'
      const projectName = template.Config?.Labels?.['com.docker.compose.project'] ?? 'deploy'
      const containerName = `${projectName}-${nodeId}-elastic`

      const tplHost = template.HostConfig
      const tplCgroupParent = tplHost?.CgroupParent ?? ''
      const tplCpusetCpus = tplHost?.CpusetCpus ?? ''

      // Clean up any exited or isolation-drifted leftover container with the same elastic name (ONLY if labeled dsh.autoscaled=true!)
      const existing = (await this.listAllContainers()).find((c) =>
        (c.Names ?? []).some((n) => n === `/${containerName}`),
      )
      if (existing) {
        if (existing.Labels?.['dsh.autoscaled'] !== 'true') {
          return {
            ok: false,
            nodeId,
            error: `Container name collision with non-autoscaled container ${containerName}`,
          }
        }
        if (existing.State === 'running') {
          const exInsp = await this.requestJson<DockerContainerInspect>(
            'GET',
            `/containers/${encodeURIComponent(existing.Id)}/json`,
          ).catch(() => null)
          const exHost = exInsp && exInsp.status >= 200 && exInsp.status < 300 ? exInsp.data.HostConfig : undefined
          const exEnv = new Map<string, string>()
          for (const e of (exInsp && exInsp.status >= 200 && exInsp.status < 300 ? exInsp.data.Config?.Env : undefined) ?? []) {
            const eq = e.indexOf('=')
            if (eq > 0) exEnv.set(e.slice(0, eq), e.slice(eq + 1))
          }
          const tplUv = envMap.get('UV_THREADPOOL_SIZE') ?? ''
          const exUv = exEnv.get('UV_THREADPOOL_SIZE') ?? ''
          const isolationMatches =
            !exHost ||
            ((exHost.CgroupParent ?? '') === tplCgroupParent &&
              (exHost.CpusetCpus ?? '') === tplCpusetCpus &&
              exUv === tplUv)
          if (isolationMatches) {
            return { ok: true, nodeId, containerId: existing.Id, port }
          }
          await this.requestJson('POST', `/containers/${encodeURIComponent(existing.Id)}/stop?t=10`).catch(() => {})
        }
        await this.requestJson('DELETE', `/containers/${encodeURIComponent(existing.Id)}?force=1`)
      }

      // Preserve BOTH Binds and Mounts independently (templates may declare named volumes in Mounts alongside Binds).
      const hostBinds = Array.isArray(template.HostConfig?.Binds) ? [...template.HostConfig.Binds] : []
      const hostMounts =
        Array.isArray(template.HostConfig?.Mounts) && template.HostConfig.Mounts.length > 0
          ? template.HostConfig.Mounts.map((m) => ({
              Type: m.Type ?? 'volume',
              Source: m.Source,
              Target: m.Target,
              ReadOnly: Boolean(m.ReadOnly),
            }))
          : undefined

      const tplMem = typeof tplHost?.Memory === 'number' && tplHost.Memory > 0 ? tplHost.Memory : undefined
      const finalMemory = this.explicitWorkerMemoryLimitBytes ?? tplMem ?? this.defaultWorkerMemoryLimitBytes
      const tplMemRes =
        typeof tplHost?.MemoryReservation === 'number' && tplHost.MemoryReservation > 0
          ? tplHost.MemoryReservation
          : undefined
      // Docker Engine rejects HTTP 400 if MemoryReservation >= Memory; clamp/omit safely when overridden lower!
      const finalMemReservation =
        tplMemRes !== undefined && tplMemRes < finalMemory ? tplMemRes : undefined
      const tplCpuShares =
        typeof tplHost?.CpuShares === 'number' && tplHost.CpuShares > 0 ? tplHost.CpuShares : undefined
      const tplUlimits =
        Array.isArray(tplHost?.Ulimits) && tplHost.Ulimits.length > 0
          ? tplHost.Ulimits.map((u) => ({ Name: u.Name, Soft: u.Soft, Hard: u.Hard }))
          : undefined

      const createBody = {
        Image: image,
        Cmd: cmd,
        WorkingDir: workDir,
        Hostname: nodeId,
        Env: envList,
        Healthcheck: {
          Test: ['CMD-SHELL', `curl -fsS http://127.0.0.1:${port}/health >/dev/null`],
          Interval: 10_000_000_000,
          Timeout: 5_000_000_000,
          Retries: 10,
        },
        Labels: {
          'dsh.autoscaled': 'true',
          'dsh.node_id': nodeId,
          'dsh.node_role': 'worker',
          'dsh.managed_by': 'dsh-control-plane',
          'com.docker.compose.project': projectName,
          'com.docker.compose.service': nodeId,
        },
        HostConfig: {
          NetworkMode: primaryNet,
          Binds: hostBinds.length > 0 ? hostBinds : undefined,
          Mounts: hostMounts,
          Memory: finalMemory,
          MemoryReservation: finalMemReservation,
          CpuShares: this.explicitWorkerCpuShares ?? tplCpuShares ?? this.defaultWorkerCpuShares,
          NanoCpus:
            typeof tplHost?.NanoCpus === 'number' && tplHost.NanoCpus > 0 ? tplHost.NanoCpus : undefined,
          CgroupParent: tplCgroupParent || undefined,
          CpusetCpus: tplCpusetCpus || undefined,
          OomScoreAdj: typeof tplHost?.OomScoreAdj === 'number' ? tplHost.OomScoreAdj : undefined,
          PidsLimit:
            typeof tplHost?.PidsLimit === 'number' && tplHost.PidsLimit > 0 ? tplHost.PidsLimit : undefined,
          Init: typeof tplHost?.Init === 'boolean' ? tplHost.Init : undefined,
          Ulimits: tplUlimits,
          RestartPolicy: { Name: 'unless-stopped' },
        },
        NetworkingConfig:
          primaryNet !== 'bridge'
            ? {
                EndpointsConfig: {
                  [primaryNet]: {
                    Aliases: [nodeId],
                  },
                },
              }
            : undefined,
      }

      const created = await this.requestJson<{ Id?: string; message?: string }>(
        'POST',
        `/containers/create?name=${encodeURIComponent(containerName)}`,
        createBody,
      )
      if (created.status < 200 || created.status >= 300 || !created.data.Id) {
        return {
          ok: false,
          nodeId,
          error: `Docker create failed (HTTP ${created.status}): ${created.data.message ?? created.raw.slice(0, 200)}`,
        }
      }

      const containerId = created.data.Id
      const started = await this.requestJson<{ message?: string }>(
        'POST',
        `/containers/${encodeURIComponent(containerId)}/start`,
      )
      if (started.status < 200 || started.status >= 300) {
        await this.requestJson('DELETE', `/containers/${encodeURIComponent(containerId)}?force=1`).catch(() => {})
        return {
          ok: false,
          nodeId,
          error: `Docker start failed (HTTP ${started.status}): ${started.data.message ?? started.raw.slice(0, 200)}`,
        }
      }

      return { ok: true, nodeId, containerId, port }
    } catch (err) {
      return {
        ok: false,
        nodeId,
        error: err instanceof Error ? err.message : String(err),
      }
    }
  }

  /**
   * Detect autoscaled workers whose critical security/bench env (`DSH_MOCK_LLM_URL` or
   * `DSH_SERVER_ALLOW_PRIVATE_LLM_ENDPOINTS`) or cgroup/cpuset isolation (`CgroupParent` / `CpusetCpus`)
   * drifted from the current template worker.
   */
  async listEnvDriftedWorkers(): Promise<string[]> {
    const avail = await this.isAvailable()
    if (!avail.available) return []
    try {
      const template = await this.findTemplateWorker()
      const parseEnv = (list?: string[]): Map<string, string> => {
        const m = new Map<string, string>()
        for (const e of list ?? []) {
          const eq = e.indexOf('=')
          if (eq > 0) m.set(e.slice(0, eq), e.slice(eq + 1))
        }
        return m
      }
      const tplEnv = parseEnv(template.Config?.Env)
      const tplMock = (tplEnv.get('DSH_MOCK_LLM_URL') ?? '').trim()
      const tplMockCtx = (tplEnv.get('DSH_MOCK_LLM_CONTEXT_WINDOW') ?? '').trim()
      const tplPrivate = tplEnv.get('DSH_SERVER_ALLOW_PRIVATE_LLM_ENDPOINTS') ?? ''
      const tplUv = tplEnv.get('UV_THREADPOOL_SIZE') ?? ''
      const tplCgroup = template.HostConfig?.CgroupParent ?? ''
      const tplCpuset = template.HostConfig?.CpusetCpus ?? ''

      const autoscaled = await this.listAutoscaledWorkers()
      const drifted: string[] = []
      for (const w of autoscaled) {
        const insp = await this.requestJson<DockerContainerInspect>(
          'GET',
          `/containers/${encodeURIComponent(w.containerId)}/json`,
        )
        if (insp.status < 200 || insp.status >= 300) continue
        const wEnv = parseEnv(insp.data.Config?.Env)
        const wMock = (wEnv.get('DSH_MOCK_LLM_URL') ?? '').trim()
        const wMockCtx = (wEnv.get('DSH_MOCK_LLM_CONTEXT_WINDOW') ?? '').trim()
        const wPrivate = wEnv.get('DSH_SERVER_ALLOW_PRIVATE_LLM_ENDPOINTS') ?? ''
        const wUv = wEnv.get('UV_THREADPOOL_SIZE') ?? ''
        const wCgroup = insp.data.HostConfig?.CgroupParent ?? ''
        const wCpuset = insp.data.HostConfig?.CpusetCpus ?? ''
        if (
          wMock !== tplMock ||
          wMockCtx !== tplMockCtx ||
          wPrivate !== tplPrivate ||
          wUv !== tplUv ||
          wCgroup !== tplCgroup ||
          wCpuset !== tplCpuset
        ) {
          drifted.push(w.nodeId)
        }
      }
      return drifted
    } catch {
      return []
    }
  }

  async scaleDownWorker(nodeId: string): Promise<ScaleDownWorkerResult> {
    // INV-2 HARD GUARD #1: Never touch protected static HA base nodes!
    if (PROTECTED_BASE_NODES.has(nodeId) || !/^worker-\d+$/.test(nodeId)) {
      return {
        ok: false,
        nodeId,
        error: `REFUSED_PROTECTED_BASE_NODE: ${nodeId} is a protected static node and cannot be auto-destroyed`,
      }
    }

    const avail = await this.isAvailable()
    if (!avail.available) {
      return { ok: false, nodeId, error: avail.reason ?? 'Docker socket unavailable' }
    }

    try {
      const all = await this.listAllContainers()
      // Match explicitly autoscaled container FIRST so an unlabeled colliding name never shadows it.
      const target =
        all.find((c) => c.Labels?.['dsh.autoscaled'] === 'true' && c.Labels?.['dsh.node_id'] === nodeId) ??
        all.find(
          (c) =>
            c.Labels?.['dsh.node_id'] === nodeId ||
            (c.Names ?? []).some((n) => n.includes(`-${nodeId}-`) || n === `/${nodeId}`),
        )
      if (!target) {
        return { ok: false, nodeId, error: `Autoscaled container for ${nodeId} not found` }
      }

      // INV-2 HARD GUARD #2: Container MUST explicitly carry `dsh.autoscaled=true` label!
      if (target.Labels?.['dsh.autoscaled'] !== 'true') {
        return {
          ok: false,
          nodeId,
          error: `REFUSED_PROTECTED_BASE_NODE: container ${target.Id.slice(0, 12)} is not an autoscaled container (missing dsh.autoscaled=true label)`,
        }
      }

      await this.requestJson('POST', `/containers/${encodeURIComponent(target.Id)}/stop?t=15`, undefined, 25_000)
      const removed = await this.requestJson<{ message?: string }>(
        'DELETE',
        `/containers/${encodeURIComponent(target.Id)}?force=1`,
      )
      if (removed.status < 200 || removed.status >= 300) {
        return {
          ok: false,
          nodeId,
          containerId: target.Id,
          error: `Docker remove failed (HTTP ${removed.status}): ${removed.data.message ?? removed.raw.slice(0, 200)}`,
        }
      }
      return { ok: true, nodeId, containerId: target.Id }
    } catch (err) {
      return {
        ok: false,
        nodeId,
        error: err instanceof Error ? err.message : String(err),
      }
    }
  }
}
