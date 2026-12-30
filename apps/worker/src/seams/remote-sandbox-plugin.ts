import path from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Context } from '@deepseek-ai/cordis'
import {
  SandboxProvider,
  type ConfinedArgv,
  type SandboxBackendDescription,
  type SandboxPolicy,
} from '@deepseek-ai/dsh-sandbox'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const DEFAULT_PROXY_BIN = path.resolve(__dirname, '../../../sandbox-runner/dist/proxy-client.js')

export interface RemoteSandboxProviderOptions {
  userId: string
  username: string
  workspaceRoot: string
  allowNetwork: boolean
  sandboxPoolUrl?: string
  proxyClientPath?: string
}

/**
 * Tenant-bound `ctx.sandbox` Seam forwarding every DSH confined execution (`bash`,
 * `bash-persistent`, etc.) out of the Worker container into the independent
 * `sandbox-runner` container pool via full-duplex Upgrade streaming.
 *
 * The Worker container itself needs ZERO `bwrap` / `SYS_ADMIN` privileges.
 */
export class TenantRemoteSandboxProvider extends SandboxProvider {
  private readonly proxyBin: string

  constructor(
    ctx: Context,
    private readonly opts: RemoteSandboxProviderOptions,
  ) {
    super(ctx)
    this.proxyBin = opts.proxyClientPath ?? DEFAULT_PROXY_BIN
  }

  async confine(argv: readonly string[], policy: SandboxPolicy, _signal?: AbortSignal): Promise<ConfinedArgv> {
    if (argv.length === 0) {
      throw new Error('dsh-remote-sandbox: empty command argv rejected')
    }

    const mode = policy.mode === 'read-only' ? 'read-only' : 'workspace-write'
    const proxyArgs: string[] = [
      process.execPath,
      this.proxyBin,
      '--user',
      this.opts.userId,
      '--username',
      this.opts.username,
      '--mode',
      mode,
      '--workspace',
      this.opts.workspaceRoot,
    ]
    if (policy.sessionId) {
      proxyArgs.push('--session', String(policy.sessionId))
    }
    if (this.opts.sandboxPoolUrl) {
      proxyArgs.push('--sandbox-url', this.opts.sandboxPoolUrl)
    }
    if (this.opts.allowNetwork) {
      proxyArgs.push('--allow-network')
    }
    proxyArgs.push('--', ...argv)

    return {
      argv: proxyArgs,
      enforcement: 'full',
      denialSignatures: ['read-only file system', 'permission denied', 'dsh-sandbox:'],
      runnerFailureRules: [
        { fatalSignatures: ['bwrap:', 'dsh-sandbox-proxy:'] },
      ],
    }
  }

  async describe(): Promise<SandboxBackendDescription> {
    return {
      runner: 'bwrap',
      enforcement: 'full',
    }
  }
}
