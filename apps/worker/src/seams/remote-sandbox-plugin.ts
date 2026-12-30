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
import { buildServiceAuthHeaders, logWarn, type RedisClusterBus } from '@dsh-server/cluster-core'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const DEFAULT_NATIVE_PROXY_BIN = path.resolve(__dirname, '../../../sandbox-runner/dist/dsh-sandbox-proxy')
const DEFAULT_JS_PROXY_BIN = path.resolve(__dirname, '../../../sandbox-runner/dist/proxy-client.js')

export function isNativeSandboxProxyAvailable(binPath = DEFAULT_NATIVE_PROXY_BIN): boolean {
  try {
    fs.accessSync(binPath, fs.constants.X_OK)
    return true
  } catch {
    return false
  }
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
 * - Dynamically picks the least-loaded online Sandbox Runner from Redis (`sandbox-1..N`).
 * - Uses the compiled native POSIX C binary (`dsh-sandbox-proxy`, ~0.66 MB RSS — 119x lower RAM
 *   than spawning a Node.js child per persistent shell), with automatic JS fallback if absent.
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

  private async resolveSandboxEndpoint(): Promise<string> {
    if (this.opts.bus) {
      try {
        const picked = await this.opts.bus.pickSandboxNode()
        if (picked?.endpointUrl) return picked.endpointUrl
      } catch (err) {
        logWarn('remote-sandbox', 'Redis pickSandboxNode failed; falling back to static/default URL', err)
      }
    }
    return this.opts.sandboxPoolUrl || process.env.DSH_SANDBOX_POOL_URL || 'http://127.0.0.1:4100'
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

    const endpoint = await this.resolveSandboxEndpoint()
    const allowNetwork = this.resolveAllowNetwork()

    if (useNative) {
      const target = new URL('/internal/sandbox/stream', endpoint)
      const port = target.port || (target.protocol === 'https:' ? '443' : '80')
      const spec = {
        userId: this.opts.userId,
        username: this.opts.username || undefined,
        sessionId: policy.sessionId ? String(policy.sessionId) : undefined,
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
          target.hostname,
          '--port',
          port,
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
      '--workspace',
      this.opts.workspaceRoot,
      '--sandbox-url',
      endpoint,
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
