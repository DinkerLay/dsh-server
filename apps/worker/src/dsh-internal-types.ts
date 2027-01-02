import type { Context } from '@deepseek-ai/cordis'
import type { boot } from '@deepseek-ai/dsh-app-boot'
import type { PeerScope } from '@deepseek-ai/dsh-typert-protocol'
import { unwrapCordisService } from '@dsh-server/server-plugin'

export type CordisPatchLayer = NonNullable<Parameters<typeof boot>[2]>[number]

export function disablePlugin(id: string): CordisPatchLayer {
  return { id, disabled: true } as CordisPatchLayer
}

export function enablePlugin(id: string): CordisPatchLayer {
  return { id, disabled: false } as CordisPatchLayer
}

export function patchPluginConfig(
  id: string,
  config: Record<string, unknown>,
  name?: string,
): CordisPatchLayer {
  return (name ? { id, name, config } : { id, config }) as CordisPatchLayer
}

export function insertPlugin(id: string, name: string): CordisPatchLayer {
  return { insert: [{ id, name }] } as CordisPatchLayer
}

export interface CordisConnectionService {
  createPeer?: (opts: { principal: { kind: 'owner' }; interactions?: 'answer' | 'none' }) => PeerScope
  authentication?: {
    register: (provider: { authenticate: (req: unknown) => PeerScope | undefined }) => () => void
  }
}

export interface CordisAgentPresetEntry {
  id: string
  options: Record<string, unknown>
  disabled?: boolean
  update?: (opts: Record<string, unknown>, ...rest: unknown[]) => Promise<void>
}

export interface CordisAgentPresetRecord {
  config: Record<string, unknown>
  ready?: Promise<void>
  generation?: {
    mount?: {
      tree?: {
        entries: () => Iterable<CordisAgentPresetEntry>
      }
    }
  }
}

export interface CordisAgentPresetsService {
  register?: (def: Record<string, unknown>) => Promise<unknown>
  definitions?: Map<string, CordisAgentPresetRecord>
}

export interface CordisDirectoryPickerCapability {
  kind: string
  list?: (
    targetPath?: string,
    signal?: AbortSignal,
  ) => Promise<{
    path: string
    home: string
    crumbs: Array<{ label: string; path: string }>
    entries: unknown[]
    truncated: boolean
  }>
  createDirectory?: (parentPath: string, name: string) => Promise<string>
  pick?: (signal?: AbortSignal) => Promise<string | null>
}

export interface CordisDirectoryPickerService {
  capability?: () => CordisDirectoryPickerCapability
}

export interface CordisWorkspaceControllerService {
  create?: (req: { path: string; title?: string }) => Promise<{ workspace?: { workspaceId?: string; id?: string } }>
  initializeDefault?: (signal?: AbortSignal) => Promise<unknown>
}

export interface CordisTypertGatewayService {
  dispatchRpc?: (endpoint: string, input: unknown, ...rest: unknown[]) => unknown
  openWireStream?: (endpoint: string, payload: unknown, ...rest: unknown[]) => unknown
}

export interface CordisSessionLike {
  id: string
  header?: {
    id?: string
    cwd?: string
    origin?: string | null
    parentSession?: string | null
    parentSessionId?: string
    rootSessionId?: string
  }
}

export interface CordisAgentLike {
  id: string
  status?: string
  inbox?: { hasPending?: boolean }
  phase?: { kind?: string }
  session?: CordisSessionLike
  cancel?: (reason: { kind: string }, opts?: { keepInbox?: boolean }) => void
}

export interface CordisAgentHandleLike {
  agent: CordisAgentLike
  dispose: () => Promise<void>
}

export interface CordisAgentsService {
  get?: (id: string) => CordisAgentLike | undefined
  create?: (...args: unknown[]) => Promise<CordisAgentHandleLike>
  resume?: (...args: unknown[]) => Promise<CordisAgentHandleLike>
  createFromData?: (...args: unknown[]) => Promise<CordisAgentHandleLike>
}

export interface CordisSessionsService {
  get?: (id: string) => CordisSessionLike | undefined
  list?: () => CordisSessionLike[]
}

export interface CordisSessionControllerService {
  cancel?: (request: { sessionId: string }) => unknown
  listState?: {
    summaryFor?: (session: CordisSessionLike) => Record<string, unknown>
  }
}

function readService<T>(ctx: Context, key: string): T | undefined {
  const raw = (ctx as { get?: (k: string) => unknown }).get?.(key)
  if (raw === undefined || raw === null) return undefined
  return unwrapCordisService(raw) as T
}

export function getConnectionService(ctx: Context): CordisConnectionService | undefined {
  return readService<CordisConnectionService>(ctx, 'connection')
}

export function getAgentPresetsService(ctx: Context): CordisAgentPresetsService | undefined {
  return readService<CordisAgentPresetsService>(ctx, 'agentPresets')
}

export function getDirectoryPickerService(ctx: Context): CordisDirectoryPickerService | undefined {
  return readService<CordisDirectoryPickerService>(ctx, 'directoryPicker')
}

export function getWorkspaceControllerService(ctx: Context): CordisWorkspaceControllerService | undefined {
  return readService<CordisWorkspaceControllerService>(ctx, 'workspaceController')
}

export function getTypertGatewayService(ctx: Context): CordisTypertGatewayService | undefined {
  return readService<CordisTypertGatewayService>(ctx, 'typertGateway')
}

export function getSessionControllerService(ctx: Context): CordisSessionControllerService | undefined {
  return readService<CordisSessionControllerService>(ctx, 'sessionController')
}

export function getAgentsService(ctx: Context): CordisAgentsService | undefined {
  return readService<CordisAgentsService>(ctx, 'agents')
}

export function getSessionsService(ctx: Context): CordisSessionsService | undefined {
  return readService<CordisSessionsService>(ctx, 'sessions')
}

export function subscribeCordisEvent(
  ctx: Context,
  event: string,
  cb: (...args: unknown[]) => void,
): (() => void) | undefined {
  const on = (ctx as { on?: (ev: string, handler: (...args: unknown[]) => unknown) => () => void }).on
  if (typeof on !== 'function') return undefined
  return on.call(ctx, event, cb)
}
