/**
 * Canonical shared multi-tenant primitives for DSH Server v2 (`@dsh-server/server-plugin`).
 *
 * Single source of truth consumed by `apps/worker` Per-User Cordis `UserHost` instances:
 * - Default-Deny RBAC (`rbac.ts`)
 * - BYOK + Platform Allowed-Models LLM Bridge (`llm-byok-bridge.ts`)
 * - Dual-layer SSRF Guard (`ssrf-guard.ts`)
 * - Tenant-jailed Strict Filesystem (`strict-fs-plugin.ts`)
 * - Per-User Boot Composer & UI Role Gate (`ui-role-gate.ts`)
 * - User self-service UI pages (`/login`, `/setup`, `/keys`, `/account`, `/studio`, overlay) (`web-ui.ts`)
 * - AsyncLocalStorage User Context (`user-context.ts`)
 */
export {
  ADMIN_ONLY_NAMESPACES,
  deriveUserCapabilities,
  evaluateMethodPolicy,
  extractResourceIds,
  normalizeEndpointMethod,
  USER_ALLOWED_METHODS,
  type MethodDecision,
} from './rbac.js'
export {
  renderAuthFallbackHeadScript,
  renderLoginPage,
  renderSetupPage,
  renderUserAccountPage,
  renderUserKeysPage,
  renderUserOverlayScript,
  renderUserStudioPage,
} from './web-ui.js'
export {
  assertPublicFetchUrl,
  getDefaultWebFetchLimiter,
  installSsrfGuard,
  isPrivateOrReservedIp,
  SsrfBlockedError,
  WebFetchBusyError,
  WebFetchConcurrencyLimiter,
} from './ssrf-guard.js'
export type {
  InstallSsrfGuardOptions,
  SsrfCheckOptions,
  WebFetchConcurrencyLimiterOptions,
} from './ssrf-guard.js'
export {
  ADMIN_ONLY_CLIENT_PLUGINS,
  applyUiRoleGate,
  buildUserClientPluginBootId,
  composeUserBootInjections,
  SIDEBAR_BROWSER_CLIENT_PLUGIN_ID,
  type FeatureClientBundleDescriptor,
  type UserBootComposeOptions,
  type UserBootComposeResult,
} from './ui-role-gate.js'
export {
  installLlmByokBridge,
  mapCredentialKeyToProvider,
  mapCredentialRefToProvider,
  normalizeProviderFromHint,
  testProviderKeyConnectivity,
} from './llm-byok-bridge.js'
export {
  calculateDirectorySizeBytes,
  StrictUserSandboxedFileSystem,
  type StrictFsConfig,
} from './strict-fs-plugin.js'
export {
  getCurrentUserContext,
  runWithUserContext,
  unwrapCordisService,
  userContextStorage,
  type UserRequestContext,
} from './user-context.js'
