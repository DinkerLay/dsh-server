import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Context } from '@deepseek-ai/cordis'
import {
  SandboxProvider,
  type ConfinedArgv,
  type SandboxBackendDescription,
  type SandboxPolicy,
} from '@deepseek-ai/dsh-sandbox'
import {
  buildServiceAuthHeaders,
  classifySandboxExecClass,
  classifySandboxProfile,
  logWarn,
  readNodeSandboxProfile,
  type RedisClusterBus,
  type SandboxExecClass,
  type SandboxProfile,
} from '@dsh-server/cluster-core'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const DEFAULT_NATIVE_PROXY_BIN = path.resolve(__dirname, '../../../sandbox-runner/dist/dsh-sandbox-proxy')
const DEFAULT_JS_PROXY_BIN = path.resolve(__dirname, '../../../sandbox-runner/dist/proxy-client.js')

const nativeProxyAvailabilityCache = new Map<string, { available: boolean; checkedAt: number }>()
const NATIVE_PROXY_CACHE_TTL_MS = 30_000

export function isNativeSandboxProxyAvailable(binPath = DEFAULT_NATIVE_PROXY_BIN): boolean {
  const now = Date.now()
  const cached = nativeProxyAvailabilityCache.get(binPath)
  if (cached && now - cached.checkedAt < NATIVE_PROXY_CACHE_TTL_MS) {
    return cached.available
  }
  let available = false
  try {
    fs.accessSync(binPath, fs.constants.X_OK)
    available = true
  } catch {
    available = false
  }
  nativeProxyAvailabilityCache.set(binPath, { available, checkedAt: now })
  return available
}

export interface RemoteSandboxProviderOptions {
  userId: string
  username: string
  workspaceRoot: string
  allowNetwork: boolean | (() => boolean)
  bus?: RedisClusterBus | null
  sandboxPoolUrl?: string
  nativeProxyBinPath?: string
  proxyClientPath?: string
}

/**
 * Tenant-bound `ctx.sandbox` Seam forwarding every DSH confined execution (`bash`,
 * `bash-persistent`, etc.) out of the Worker container into the horizontally scalable
 * `sandbox-runner` container pool via full-duplex Upgrade streaming.
 *
 * - Automatically classifies each command into `light` vs `heavy` via `classifySandboxProfile()`.
 * - Resolves an ordered candidate list from Redis (`light` prefers light -> falls back to heavy;
 *   `heavy` strictly selects heavy nodes only, NEVER light!).
 * - Passes all ordered candidates to the native POSIX C binary (`dsh-sandbox-proxy --endpoints ...`)
 *   for <1ms pre-upgrade work-stealing spillover + per-user fair queue fallback.
 * - Worker container itself holds ZERO `bwrap` / `SYS_ADMIN` privileges.
 */
export class TenantRemoteSandboxProvider extends SandboxProvider {
  private readonly nativeProxyBin: string
  private readonly jsProxyBin: string

  constructor(
    ctx: Context,
    private readonly opts: RemoteSandboxProviderOptions,
  ) {
    super(ctx)
    this.nativeProxyBin = opts.nativeProxyBinPath ?? DEFAULT_NATIVE_PROXY_BIN
    this.jsProxyBin = opts.proxyClientPath ?? DEFAULT_JS_PROXY_BIN
  }

  private resolveAllowNetwork(): boolean {
    return typeof this.opts.allowNetwork === 'function' ? Boolean(this.opts.allowNetwork()) : Boolean(this.opts.allowNetwork)
  }

  private async resolveSandboxEndpoints(profile: SandboxProfile, execClass?: SandboxExecClass): Promise<string[]> {
    const explicitStatic = (this.opts.sandboxPoolUrl ?? process.env.DSH_SANDBOX_POOL_URL ?? '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean)

    if (this.opts.bus) {
      try {
        const allowLightFallbackToHeavy =
          (process.env.DSH_SANDBOX_LIGHT_SPILLOVER_HEAVY ?? 'false').trim().toLowerCase() === 'true'
        const picked = await this.opts.bus.pickSandboxCandidates({
          profile,
          execClass,
          allowLightFallbackToHeavy,
          maxCandidates: 6,
        })
        if (picked.length > 0) return picked.map((n) => n.endpointUrl)
        // Strict INV-2 fail-closed parity: when Redis bus is healthy and reports zero eligible nodes,
        // NEVER silently fall through a heavy command onto an unverified static/light URL!
        const allSandboxes = await this.opts.bus.listLiveNodes('sandbox')
        const desc =
          allSandboxes.length > 0
            ? allSandboxes.map((s) => `${s.nodeId}:${readNodeSandboxProfile(s)}(${s.status})`).join(',')
            : 'none'
        if (profile === 'heavy') {
          throw new Error(`No online heavy sandbox nodes available (online sandboxes=${desc})`)
        }
        if (profile === 'unified') {
          throw new Error(`No online sandbox nodes available (profile=unified, online sandboxes=${desc})`)
        }
        if (explicitStatic.length === 0) {
          throw new Error(`No online sandbox nodes available (online sandboxes=${desc})`)
        }
        return explicitStatic
      } catch (err) {
        if (
          err instanceof Error &&
          (err.message.startsWith('No online heavy sandbox nodes') ||
            err.message.startsWith('No online sandbox nodes'))
        ) {
          throw err
        }
        logWarn('remote-sandbox', 'Redis pickSandboxCandidates failed; falling back to static/default URL', err)
      }
    }

    if (explicitStatic.length > 0) return explicitStatic
    if (this.opts.sandboxPoolUrl !== undefined) {
      throw new Error('dsh-remote-sandbox: configured sandboxPoolUrl contains no valid endpoints')
    }
    return ['http://127.0.0.1:4100']
  }

  async confine(argv: readonly string[], policy: SandboxPolicy, _signal?: AbortSignal): Promise<ConfinedArgv> {
    if (argv.length === 0) {
      throw new Error('dsh-remote-sandbox: empty command argv rejected')
    }

    const mode = policy.mode === 'read-only' ? 'read-only' : 'workspace-write'
    const useNative = isNativeSandboxProxyAvailable(this.nativeProxyBin)

    // Fast-path DSH startup capability probe (`true`)
    if (argv.length === 1 && argv[0] === 'true') {
      return {
        argv: useNative ? [this.nativeProxyBin, '--fast-true'] : ['/bin/true'],
        enforcement: 'full',
        denialSignatures: ['read-only file system', 'permission denied', 'dsh-sandbox:'],
        runnerFailureRules: [{ fatalSignatures: ['bwrap:', 'dsh-sandbox-proxy:'] }],
      }
    }

    const profile = classifySandboxProfile(argv, {
      mode,
      forceProfile: process.env.DSH_SANDBOX_FORCE_PROFILE,
    })
    const execClass = classifySandboxExecClass(argv, {
      mode,
      forceClass: process.env.DSH_SANDBOX_FORCE_EXEC_CLASS,
    })
    const endpoints = await this.resolveSandboxEndpoints(profile, execClass)
    if (endpoints.length === 0) {
      throw new Error(`dsh-remote-sandbox: no sandbox endpoints resolved for profile=${profile}`)
    }
    const allowNetwork = this.resolveAllowNetwork()

    if (useNative) {
      const hostPorts = endpoints.map((ep) => {
        const target = new URL('/internal/sandbox/stream', ep)
        const port = target.port || (target.protocol === 'https:' ? '443' : '80')
        return `${target.hostname}:${port}`
      })
      const primary = new URL('/internal/sandbox/stream', endpoints[0]!)
      const primaryHost =
        primary.hostname.startsWith('[') && primary.hostname.endsWith(']')
          ? primary.hostname.slice(1, -1)
          : primary.hostname
      const primaryPort = primary.port || (primary.protocol === 'https:' ? '443' : '80')
      const spec = {
        userId: this.opts.userId,
        username: this.opts.username || undefined,
        sessionId: policy.sessionId ? String(policy.sessionId) : undefined,
        profile,
        execClass,
        mode,
        workspaceRoot: this.opts.workspaceRoot,
        cwd: this.opts.workspaceRoot,
        allowNetwork,
        argv: [...argv],
      }
      const specB64 = Buffer.from(JSON.stringify(spec), 'utf8').toString('base64')
      const auth = buildServiceAuthHeaders()
      return {
        argv: [
          this.nativeProxyBin,
          '--host',
          primaryHost,
          '--port',
          primaryPort,
          '--endpoints',
          hostPorts.join(','),
          '--auth-ts',
          auth['x-dsh-service-ts']!,
          '--auth-sig',
          auth['x-dsh-service-sig']!,
          '--spec-b64',
          specB64,
        ],
        enforcement: 'full',
        denialSignatures: ['read-only file system', 'permission denied', 'dsh-sandbox:'],
        runnerFailureRules: [{ fatalSignatures: ['bwrap:', 'dsh-sandbox-proxy:'] }],
      }
    }

    // Fallback: Node.js proxy-client.js (used only when gcc/native binary unavailable)
    const proxyArgs: string[] = [
      process.execPath,
      this.jsProxyBin,
      '--user',
      this.opts.userId,
      '--username',
      this.opts.username,
      '--mode',
      mode,
      '--profile',
      profile,
      '--exec-class',
      execClass,
      '--workspace',
      this.opts.workspaceRoot,
      '--sandbox-urls',
      endpoints.join(','),
    ]
    if (policy.sessionId) {
      proxyArgs.push('--session', String(policy.sessionId))
    }
    if (allowNetwork) {
      proxyArgs.push('--allow-network')
    }
    proxyArgs.push('--', ...argv)

    return {
      argv: proxyArgs,
      enforcement: 'full',
      denialSignatures: ['read-only file system', 'permission denied', 'dsh-sandbox:'],
      runnerFailureRules: [{ fatalSignatures: ['bwrap:', 'dsh-sandbox-proxy:'] }],
    }
  }

  async describe(): Promise<SandboxBackendDescription> {
    return {
      runner: 'bwrap',
      enforcement: 'full',
    }
  }
}
