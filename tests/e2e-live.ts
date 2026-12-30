/**
 * End-to-End Live Verification against a REAL booted DSH 0.4.0-rc.2 server
 * running `profiles/dsh-server/cordis.patch.yml` + PostgreSQL 16 + Linux bwrap.
 */

import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { performance } from 'node:perf_hooks'
import { createPgPool, runMigrations } from '@dsh-server/storage-pg'

const PORT = 3188
const BASE = `http://127.0.0.1:${PORT}`
const DATABASE_URL =
  process.env.DATABASE_URL ?? 'postgres://dsh:dsh_dev_password@127.0.0.1:5432/dsh_server'

function extractCookie(res: Response): string {
  const sc = res.headers.get('set-cookie') ?? ''
  const match = /dsh_server_session=([^;]+)/.exec(sc)
  assert.ok(match?.[1], `Expected dsh_server_session cookie, got: ${sc}`)
  return `dsh_server_session=${match[1]}`
}

async function waitForHealth(timeoutMs = 30_000): Promise<Record<string, unknown>> {
  const deadline = Date.now() + timeoutMs
  let lastErr = ''
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${BASE}/api/dsh-server/health`)
      if (res.ok) return (await res.json()) as Record<string, unknown>
      lastErr = `HTTP ${res.status}`
    } catch (e) {
      lastErr = String(e)
    }
    await new Promise((r) => setTimeout(r, 300))
  }
  throw new Error(`dsh-server did not become healthy in ${timeoutMs}ms (last: ${lastErr})`)
}

async function main(): Promise<void> {
  const tmpHome = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-live-e2e-'))
  const usersRoot = path.join(tmpHome, 'users')
  await fs.mkdir(usersRoot, { recursive: true })
  await fs.writeFile(path.join(tmpHome, 'host-secret.txt'), 'TOP_SECRET_HOST_ONLY')

  // Reset DB cleanly
  const pool = createPgPool({ connectionString: DATABASE_URL, max: 6 })
  await runMigrations(pool, path.resolve('sql/migrations'))
  await pool.query(
    'TRUNCATE audit_logs, usage_logs, session_events, session_meta, resource_ownership, auth_sessions, invite_codes, user_quotas, users, server_settings RESTART IDENTITY CASCADE',
  )
  await pool.end()

  console.log('[E2E] Launching real DSH 0.4.0-rc.2 via packages/cli/dist/bin.js ...')
  const child = spawn(process.execPath, ['packages/cli/dist/bin.js', '--host', '127.0.0.1', '--port', String(PORT)], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      DATABASE_URL,
      DSH_HOME: tmpHome,
      DSH_USERS_ROOT: usersRoot,
      DEEPSEEK_API_KEY: 'sk-live-e2e-secret-must-never-leak',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })

  let logs = ''
  child.stdout.on('data', (d: Buffer) => {
    const s = d.toString('utf8')
    logs += s
    process.stdout.write(`[server] ${s}`)
  })
  child.stderr.on('data', (d: Buffer) => {
    const s = d.toString('utf8')
    logs += s
    process.stderr.write(`[server:err] ${s}`)
  })

  const exitPromise = new Promise<number | null>((resolve) => {
    child.on('exit', (code) => resolve(code))
  })

  try {
    const health = await Promise.race([
      waitForHealth(35_000),
      exitPromise.then((code) => {
        throw new Error(`dsh-server exited prematurely with code ${code}\n${logs}`)
      }),
    ])
    console.log('[E2E] Health OK:', JSON.stringify(health))
    assert.equal(health.ok, true)
    assert.equal(health.dshVersion, '0.4.0-rc.2')
    assert.equal(health.database, 'postgresql')
    assert.equal(health.bwrapAvailable, true)

    // 1. Unauthenticated root redirects to /setup when 0 users exist
    const r0 = await fetch(`${BASE}/`, { redirect: 'manual', headers: { accept: 'text/html' } })
    assert.equal(r0.status, 302)
    assert.equal(r0.headers.get('location'), '/setup')

    // 2. Unauthenticated /api/dsh-server/me returns 401
    const rUnauth = await fetch(`${BASE}/api/dsh-server/me`)
    assert.equal(rUnauth.status, 401)

    // 3. First-time Admin setup
    const rSetup = await fetch(`${BASE}/api/dsh-server/auth/setup`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username: 'rootadmin', displayName: 'Root Admin', password: 'admin-password-123' }),
    })
    assert.equal(rSetup.status, 201)
    const adminCookie = extractCookie(rSetup)

    // 4. Admin opens native DSH 0.4.0 Web UI (with injected __DSH_SERVER__ + overlay.js) & Admin Console
    const rIndexAdmin = await fetch(`${BASE}/`, { headers: { cookie: adminCookie, accept: 'text/html' } })
    assert.equal(rIndexAdmin.status, 200)
    const adminHtml = await rIndexAdmin.text()
    assert.ok(adminHtml.includes('__DSH_SERVER__'), 'Expected __DSH_SERVER__ injection in DSH SPA index')
    assert.ok(adminHtml.includes('/dsh-server/overlay.js'), 'Expected overlay.js injection in DSH SPA index')

    const rAdminPage = await fetch(`${BASE}/admin`, { headers: { cookie: adminCookie } })
    assert.equal(rAdminPage.status, 200)
    assert.ok((await rAdminPage.text()).includes('DSH Server 管理后台'))

    // 5. Admin generates invite code
    const rInvite = await fetch(`${BASE}/api/dsh-server/admin/invites`, {
      method: 'POST',
      headers: { cookie: adminCookie, 'content-type': 'application/json' },
      body: JSON.stringify({ role: 'user', maxUses: 5, expiresHours: 24, note: 'e2e-team' }),
    })
    assert.equal(rInvite.status, 201)
    const inviteCode = ((await rInvite.json()) as { invite: { code: string } }).invite.code
    assert.ok(inviteCode.startsWith('DSH-'))

    // 6. Standard user `alice` registers via invite code
    const rReg = await fetch(`${BASE}/api/dsh-server/auth/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        inviteCode,
        username: 'alice',
        displayName: 'Alice Dev',
        password: 'alice-password-123',
      }),
    })
    assert.equal(rReg.status, 201)
    const aliceCookie = extractCookie(rReg)
    const aliceData = (await rReg.json()) as { capabilities: { user: { id: string }; allowedPermissionPresets: string[] } }
    const aliceId = aliceData.capabilities.user.id
    assert.deepEqual(aliceData.capabilities.allowedPermissionPresets, ['read-only', 'workspace-write', 'workspace-auto'])

    // 7. Alice CANNOT access /admin or Admin APIs
    assert.equal((await fetch(`${BASE}/admin`, { headers: { cookie: aliceCookie } })).status, 403)
    assert.equal((await fetch(`${BASE}/api/dsh-server/admin/users`, { headers: { cookie: aliceCookie } })).status, 403)

    // 8. Alice CANNOT mutate Cordis plugins or request danger-full-access via DSH /api bridge
    const rPluginDeny = await fetch(`${BASE}/api/pluginManager.installBundle`, {
      method: 'POST',
      headers: { cookie: aliceCookie, 'content-type': 'application/json', origin: BASE },
      body: JSON.stringify({ rpcId: 'r1', args: [{ spec: 'evil-pkg' }] }),
    })
    const pluginDenyJson = (await rPluginDeny.json()) as {
      type?: string
      rpcId?: string
      result?: { ok?: boolean; error?: { code?: string; details?: Record<string, unknown> } }
    }
    assert.equal(pluginDenyJson.type, 'server-response')
    assert.equal(pluginDenyJson.rpcId, 'r1')
    assert.equal(pluginDenyJson.result?.ok, false)
    assert.equal(pluginDenyJson.result?.error?.code, 'forbidden')

    const rFullAccessDeny = await fetch(`${BASE}/api/permissionPresets.set`, {
      method: 'POST',
      headers: { cookie: aliceCookie, 'content-type': 'application/json', origin: BASE },
      body: JSON.stringify({ rpcId: 'r2', args: [{ sessionId: 's1', preset: 'danger-full-access' }] }),
    })
    const fullAccessJson = (await rFullAccessDeny.json()) as {
      type?: string
      rpcId?: string
      result?: { ok?: boolean; error?: { code?: string } }
    }
    assert.equal(fullAccessJson.type, 'server-response')
    assert.equal(fullAccessJson.result?.ok, false)
    assert.equal(fullAccessJson.result?.error?.code, 'forbidden')

    // 8b. Cross-site iframe / HTTPS reverse-proxy login + CHIPS Partitioned cookie + fallback token
    const rProxyLoginPage = await fetch(`${BASE}/login`, {
      headers: { 'sec-fetch-site': 'cross-site', 'x-forwarded-proto': 'https', 'x-forwarded-host': '3080-preview.example.com' },
    })
    assert.equal(rProxyLoginPage.status, 200, 'Cross-site preview /login must not return 403')

    const rProxyLogin = await fetch(`${BASE}/api/dsh-server/auth/login`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'sec-fetch-site': 'cross-site',
        'x-forwarded-proto': 'https',
        origin: 'https://3080-preview.example.com',
      },
      body: JSON.stringify({ username: 'alice', password: 'alice-password-123' }),
    })
    assert.equal(rProxyLogin.status, 200)
    const proxySetCookie = rProxyLogin.headers.get('set-cookie') ?? ''
    assert.ok(proxySetCookie.includes('SameSite=None'), `Expected SameSite=None on HTTPS, got: ${proxySetCookie}`)
    assert.ok(proxySetCookie.includes('Secure'), `Expected Secure on HTTPS, got: ${proxySetCookie}`)
    assert.ok(proxySetCookie.includes('Partitioned'), `Expected CHIPS Partitioned on HTTPS, got: ${proxySetCookie}`)
    const proxyLoginJson = (await rProxyLogin.json()) as { sessionToken?: string }
    assert.ok(proxyLoginJson.sessionToken, 'Expected sessionToken fallback in login response')

    // Verify `?dsh_session=` + `Authorization: Bearer` fallback works when iframe drops cookies
    const rFallbackIndex = await fetch(`${BASE}/?dsh_session=${encodeURIComponent(proxyLoginJson.sessionToken!)}`, {
      headers: { accept: 'text/html', 'sec-fetch-site': 'cross-site' },
    })
    assert.equal(rFallbackIndex.status, 200)
    const rBearerMe = await fetch(`${BASE}/api/dsh-server/me`, {
      headers: { authorization: `Bearer ${proxyLoginJson.sessionToken!}`, 'sec-fetch-site': 'cross-site' },
    })
    assert.equal(rBearerMe.status, 200)

    // 9. Alice executes code inside her real Linux bwrap sandbox & CANNOT read host secrets or env
    const rSandboxOk = await fetch(`${BASE}/api/dsh-server/sandbox/exec`, {
      method: 'POST',
      headers: { cookie: aliceCookie, 'content-type': 'application/json' },
      body: JSON.stringify({
        mode: 'workspace-write',
        command: ['/bin/sh', '-c', 'echo "alice-code-ok" > app.py && cat app.py'],
      }),
    })
    assert.equal(rSandboxOk.status, 200)
    const sbOk = (await rSandboxOk.json()) as { result: { exitCode: number; stdout: string } }
    assert.equal(sbOk.result.exitCode, 0)
    assert.equal(sbOk.result.stdout.trim(), 'alice-code-ok')

    const rSandboxLeak = await fetch(`${BASE}/api/dsh-server/sandbox/exec`, {
      method: 'POST',
      headers: { cookie: aliceCookie, 'content-type': 'application/json' },
      body: JSON.stringify({
        mode: 'workspace-write',
        command: ['/bin/sh', '-c', `cat "${path.join(tmpHome, 'host-secret.txt')}" ; env`],
      }),
    })
    const sbLeak = (await rSandboxLeak.json()) as { result: { stdout: string } }
    assert.ok(!sbLeak.result.stdout.includes('TOP_SECRET_HOST_ONLY'), 'Host secret must NEVER be readable in sandbox')
    assert.ok(!sbLeak.result.stdout.includes('sk-live-e2e-secret'), 'Host API key env must NEVER leak into sandbox')

    // 10. Live HTTP concurrency burst against booted DSH 0.4.0 server (30 concurrent clients x 20 reqs = 600 reqs)
    const latencies: number[] = []
    const tBurst = performance.now()
    await Promise.all(
      Array.from({ length: 30 }, () =>
        (async () => {
          for (let i = 0; i < 20; i++) {
            const t0 = performance.now()
            const r = await fetch(`${BASE}/api/dsh-server/me`, { headers: { cookie: aliceCookie } })
            assert.equal(r.status, 200)
            await r.json()
            latencies.push(performance.now() - t0)
          }
        })(),
      ),
    )
    const burstMs = performance.now() - tBurst
    latencies.sort((a, b) => a - b)
    const p50 = latencies[Math.floor(latencies.length * 0.5)]!.toFixed(2)
    const p95 = latencies[Math.floor(latencies.length * 0.95)]!.toFixed(2)
    const p99 = latencies[Math.floor(latencies.length * 0.99)]!.toFixed(2)
    const rps = Math.round((600 / burstMs) * 1000)
    console.log(`[E2E] Live DSH 0.4.0 HTTP Burst (30 concurrent x 20 = 600 reqs): ${rps} req/s | P50=${p50}ms P95=${p95}ms P99=${p99}ms`)

    // 10b. Live BYOK & Platform Key Management verification (DeepSeek / Claude / Gemini)
    const rPlatKey = await fetch(`${BASE}/api/dsh-server/admin/platform-keys`, {
      method: 'POST',
      headers: { cookie: adminCookie, 'content-type': 'application/json' },
      body: JSON.stringify({
        provider: 'deepseek',
        label: 'Shared DeepSeek',
        apiKey: 'sk-platform-e2e-deepseek-0001',
        defaultModel: 'deepseek-chat',
      }),
    })
    assert.equal(rPlatKey.status, 201)

    const rKeysPage = await fetch(`${BASE}/keys`, { headers: { cookie: aliceCookie } })
    assert.equal(rKeysPage.status, 200)
    assert.ok((await rKeysPage.text()).includes('我的模型密钥管理'))

    const rAliceClaude = await fetch(`${BASE}/api/dsh-server/keys`, {
      method: 'POST',
      headers: { cookie: aliceCookie, 'content-type': 'application/json' },
      body: JSON.stringify({
        provider: 'anthropic',
        label: 'Alice Claude',
        apiKey: 'sk-ant-alice-personal-9999',
        defaultModel: 'claude-sonnet-4-20250514',
      }),
    })
    assert.equal(rAliceClaude.status, 201)
    const aliceKeysRes = (await (await fetch(`${BASE}/api/dsh-server/keys`, { headers: { cookie: aliceCookie } })).json()) as {
      userKeys: Array<{ provider: string; keyHint: string }>
      platformProviders: Array<{ provider: string }>
    }
    assert.equal(aliceKeysRes.userKeys.length, 1)
    assert.equal(aliceKeysRes.userKeys[0]!.provider, 'anthropic')
    assert.equal(aliceKeysRes.userKeys[0]!.keyHint, 'sk-a****9999')
    assert.equal(aliceKeysRes.platformProviders[0]?.provider, 'deepseek')

    // 10c. Verify P0-3 Frontend UI Role Gate on live booted DSH 0.4.0-rc.2
    const parseBoot = (html: string): { entries: Array<{ id: string }>; batches: Array<{ entries: string[] }> } => {
      const m = /globalThis\["__DSH_BOOT__"\]\s*=\s*(\{[\s\S]*?\})<\/script>/.exec(html)
      assert.ok(m?.[1], 'Expected globalThis["__DSH_BOOT__"] JSON in rendered DSH index.html')
      return JSON.parse(m[1]!)
    }
    const rIndexAlice = await fetch(`${BASE}/`, { headers: { cookie: aliceCookie, accept: 'text/html' } })
    assert.equal(rIndexAlice.status, 200)
    const aliceHtml = await rIndexAlice.text()
    const adminBoot = parseBoot(adminHtml)
    const aliceBoot = parseBoot(aliceHtml)
    const adminIds = new Set(adminBoot.entries.map((e) => e.id))
    const aliceIds = new Set(aliceBoot.entries.map((e) => e.id))
    const aliceBatchIds = new Set(aliceBoot.batches.flatMap((b) => b.entries))
    assert.ok(adminIds.has('@deepseek-ai/dsh-cordis-client-runner'), 'Admin __DSH_BOOT__ must keep Cordis runner')
    assert.ok(adminIds.has('@deepseek-ai/dsh-client-ui-cordis'), 'Admin __DSH_BOOT__ must keep Cordis UI')
    assert.ok(adminIds.has('@deepseek-ai/dsh-client-ui-settings-models'), 'Admin __DSH_BOOT__ must keep Model Settings UI')
    assert.ok(!aliceIds.has('@deepseek-ai/dsh-cordis-client-runner'), 'Non-admin __DSH_BOOT__ must strip Cordis runner')
    assert.ok(!aliceIds.has('@deepseek-ai/dsh-client-ui-cordis'), 'Non-admin __DSH_BOOT__ must strip Cordis UI')
    assert.ok(!aliceIds.has('@deepseek-ai/dsh-client-ui-settings-models'), 'Non-admin __DSH_BOOT__ must strip Model Settings UI')
    assert.ok(!aliceIds.has('@deepseek-ai/dsh-client-ui-plugin-manager'), 'Non-admin __DSH_BOOT__ must not contain Plugin Manager')
    assert.ok(!aliceBatchIds.has('@deepseek-ai/dsh-cordis-client-runner'), 'Non-admin batches must stay consistent with entries')
    assert.ok(aliceIds.has('@deepseek-ai/dsh-client-ui-conversation'), 'Non-admin __DSH_BOOT__ must keep Conversation UI')
    assert.ok(aliceIds.has('@deepseek-ai/dsh-client-ui-sidebar-browser'), 'Default user __DSH_BOOT__ must include official sidebar iframe browser')
    assert.ok(aliceIds.has('@dsh-server/feature-openui'), 'Default user __DSH_BOOT__ must include OpenUI client plugin')
    assert.ok(aliceIds.has('@dsh-server/feature-user-theme'), 'Default user __DSH_BOOT__ must include User Theme client plugin')
    console.log(`[E2E] UI Role Gate + Feature Boot verified: Admin=${adminIds.size} client plugins -> User=${aliceIds.size} client plugins`)

    // 10c2. Verify Phases 1-4 live on DSH 0.4.0-rc.2:
    // Two simultaneous users (Alice & Bob) with completely different themes, feature flags, and compiled frontend Cordis plugins!
    const rRegBob = await fetch(`${BASE}/api/dsh-server/auth/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        inviteCode,
        username: 'bob',
        displayName: 'Bob Customizer',
        password: 'bob-password-123',
      }),
    })
    assert.equal(rRegBob.status, 201)
    const bobCookie = extractCookie(rRegBob)
    const bobId = ((await rRegBob.json()) as { capabilities: { user: { id: string } } }).capabilities.user.id

    // Verify /studio HTML & starter templates API
    const rStudio = await fetch(`${BASE}/studio`, { headers: { cookie: aliceCookie } })
    assert.equal(rStudio.status, 200)
    assert.ok((await rStudio.text()).includes('工作台定制与个人前端插件'))

    const rTpls = await fetch(`${BASE}/api/dsh-server/frontend/templates`, { headers: { cookie: aliceCookie } })
    assert.equal(rTpls.status, 200)
    const tplsJson = (await rTpls.json()) as {
      templates: Array<{ slug: string; name: string; targetSlots: string[]; defaultConfig: Record<string, unknown>; sourceCode: string }>
    }
    assert.ok(tplsJson.templates.length >= 3)
    const tplLeftCard = tplsJson.templates.find((t) => t.slug === 'left-sidebar-card')!
    const tplHero = tplsJson.templates.find((t) => t.slug === 'custom-hero-banner')!

    // Compiler security check: forbidden `node:fs` import MUST be rejected with HTTP 400
    const rBadPlugin = await fetch(`${BASE}/api/dsh-server/frontend/plugins`, {
      method: 'POST',
      headers: { cookie: aliceCookie, 'content-type': 'application/json' },
      body: JSON.stringify({
        slug: 'evil-node-fs',
        name: 'Evil Node FS',
        sourceCode: `import fs from 'node:fs'\nexport function apply() { console.log(fs) }`,
      }),
    })
    assert.equal(rBadPlugin.status, 400)

    // Alice configures custom theme + installs `left-sidebar-card` (keeps OpenUI ON & sidebarBrowser ON)
    const rAliceProf = await fetch(`${BASE}/api/dsh-server/frontend/profile`, {
      method: 'PUT',
      headers: { cookie: aliceCookie, 'content-type': 'application/json' },
      body: JSON.stringify({
        theme: { brandName: 'Alice Space', accentColor: '#ec4899' },
        features: { openui: true, sidebarBrowser: true, userTheme: true },
      }),
    })
    assert.equal(rAliceProf.status, 200)

    const rAlicePlug = await fetch(`${BASE}/api/dsh-server/frontend/plugins`, {
      method: 'POST',
      headers: { cookie: aliceCookie, 'content-type': 'application/json' },
      body: JSON.stringify({
        slug: tplLeftCard.slug,
        name: tplLeftCard.name,
        targetSlots: tplLeftCard.targetSlots,
        config: { title: 'Alice Quick Card' },
        sourceCode: tplLeftCard.sourceCode,
        enabled: true,
      }),
    })
    assert.equal(rAlicePlug.status, 201)
    const alicePluginId = ((await rAlicePlug.json()) as { plugin: { id: string } }).plugin.id

    // Bob disables OpenUI & sidebarBrowser and installs `custom-hero-banner`
    const rBobProf = await fetch(`${BASE}/api/dsh-server/frontend/profile`, {
      method: 'PUT',
      headers: { cookie: bobCookie, 'content-type': 'application/json' },
      body: JSON.stringify({
        theme: { brandName: 'Bob Minimal' },
        features: { openui: false, sidebarBrowser: false, userTheme: true },
      }),
    })
    assert.equal(rBobProf.status, 200)

    const rBobPlug = await fetch(`${BASE}/api/dsh-server/frontend/plugins`, {
      method: 'POST',
      headers: { cookie: bobCookie, 'content-type': 'application/json' },
      body: JSON.stringify({
        slug: tplHero.slug,
        name: tplHero.name,
        targetSlots: tplHero.targetSlots,
        config: { greeting: 'Welcome Bob' },
        sourceCode: tplHero.sourceCode,
        enabled: true,
      }),
    })
    assert.equal(rBobPlug.status, 201)

    // Fetch live DSH index.html for Alice, Bob, and Alice Safe Mode concurrently!
    const [rAliceCustom, rBobCustom, rAliceSafe] = await Promise.all([
      fetch(`${BASE}/`, { headers: { cookie: aliceCookie, accept: 'text/html' } }),
      fetch(`${BASE}/`, { headers: { cookie: bobCookie, accept: 'text/html' } }),
      fetch(`${BASE}/?safe_mode=1`, { headers: { cookie: aliceCookie, accept: 'text/html' } }),
    ])
    const aliceBoot2 = parseBoot(await rAliceCustom.text())
    const bobBoot2 = parseBoot(await rBobCustom.text())
    const aliceSafeBoot = parseBoot(await rAliceSafe.text())

    const aliceIds2 = new Set(aliceBoot2.entries.map((e) => e.id))
    const bobIds2 = new Set(bobBoot2.entries.map((e) => e.id))
    const aliceSafeIds = new Set(aliceSafeBoot.entries.map((e) => e.id))

    const aliceBootPluginId = `user-plugin/${aliceId}/left-sidebar-card`
    const bobBootPluginId = `user-plugin/${bobId}/custom-hero-banner`

    // Alice has her plugin + OpenUI + sidebarBrowser, NOT Bob's plugin
    assert.ok(aliceIds2.has(aliceBootPluginId), 'Alice must receive her own compiled frontend plugin')
    assert.ok(!aliceIds2.has(bobBootPluginId), 'Alice must NOT receive Bob frontend plugin')
    assert.ok(aliceIds2.has('@dsh-server/feature-openui'), 'Alice must have OpenUI enabled')
    assert.ok(aliceIds2.has('@deepseek-ai/dsh-client-ui-sidebar-browser'), 'Alice must have sidebar browser enabled')
    const aliceThemeEntry = aliceBoot2.entries.find((e) => e.id === '@dsh-server/feature-user-theme') as
      | { config?: { brandName?: string } }
      | undefined
    assert.equal(aliceThemeEntry?.config?.brandName, 'Alice Space')

    // Bob has his plugin, NO OpenUI, NO sidebarBrowser, NO Alice plugin
    assert.ok(bobIds2.has(bobBootPluginId), 'Bob must receive his own compiled frontend plugin')
    assert.ok(!bobIds2.has(aliceBootPluginId), 'Bob must NOT receive Alice frontend plugin')
    assert.ok(!bobIds2.has('@dsh-server/feature-openui'), 'Bob disabled OpenUI')
    assert.ok(!bobIds2.has('@deepseek-ai/dsh-client-ui-sidebar-browser'), 'Bob disabled sidebar browser')

    // Safe mode skips Alice's user plugin + theme + OpenUI
    assert.ok(!aliceSafeIds.has(aliceBootPluginId), 'Safe mode must skip user frontend plugins')
    assert.ok(!aliceSafeIds.has('@dsh-server/feature-user-theme'), 'Safe mode must skip user theme plugin')
    assert.ok(!aliceSafeIds.has('@dsh-server/feature-openui'), 'Safe mode must skip OpenUI overlay')

    // Cross-user bundle endpoint protection: Alice 200, Bob 403, unauthenticated 401!
    const rAliceBundle = await fetch(`${BASE}/api/dsh-server/u-plugins/${encodeURIComponent(alicePluginId)}/client.js`, {
      headers: { cookie: aliceCookie },
    })
    assert.equal(rAliceBundle.status, 200)
    assert.ok((await rAliceBundle.text()).includes('window.__ModuleLoader__.load'))

    const rBobSteal = await fetch(`${BASE}/api/dsh-server/u-plugins/${encodeURIComponent(alicePluginId)}/client.js`, {
      headers: { cookie: bobCookie },
    })
    assert.equal(rBobSteal.status, 403, 'Bob MUST be denied fetching Alice private frontend plugin bundle')

    const rOpenUiBundle = await fetch(`${BASE}/api/dsh-server/features/openui/client.js`, {
      headers: { cookie: aliceCookie },
    })
    assert.equal(rOpenUiBundle.status, 200)
    assert.ok((await rOpenUiBundle.text()).includes('@dsh-server/feature-openui'))
    assert.equal((await fetch(`${BASE}/api/dsh-server/features/openui/client.js`)).status, 401)
    console.log('[E2E] Per-User Boot Composer, Multi-User Frontend Plugins, Cross-User 403 Isolation, OpenUI & Safe Mode PASSED!')


    // 10d. Verify P1-7 User Self-Service `/account`, usage breakdown & password change (revokes other device)
    const rAcctPage = await fetch(`${BASE}/account`, { headers: { cookie: aliceCookie } })
    assert.equal(rAcctPage.status, 200)
    assert.ok((await rAcctPage.text()).includes('我的账号与资源用量'))

    const rUsage = await fetch(`${BASE}/api/dsh-server/account/usage?days=7`, { headers: { cookie: aliceCookie } })
    assert.equal(rUsage.status, 200)
    const usageJson = (await rUsage.json()) as {
      usage: { today: { requests: number; sandboxExecs: number } }
      workspaceBytes: number
      workspaceQuotaMb: number
    }
    assert.ok(usageJson.usage.today.sandboxExecs >= 2, 'Expected sandbox execs reflected in usage summary')
    assert.ok(usageJson.workspaceBytes > 0, 'Expected Alice app.py counted in workspaceBytes')
    assert.ok(usageJson.workspaceQuotaMb >= 64)

    // Create a second login for Alice to verify changing password revokes the other device while keeping current alive
    const rAliceDevice2 = await fetch(`${BASE}/api/dsh-server/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username: 'alice', password: 'alice-password-123' }),
    })
    assert.equal(rAliceDevice2.status, 200)
    const aliceDevice2Cookie = extractCookie(rAliceDevice2)

    const rChPw = await fetch(`${BASE}/api/dsh-server/account/password`, {
      method: 'POST',
      headers: { cookie: aliceCookie, 'content-type': 'application/json' },
      body: JSON.stringify({ currentPassword: 'alice-password-123', newPassword: 'alice-new-pass-456' }),
    })
    assert.equal(rChPw.status, 200)
    assert.equal((await fetch(`${BASE}/api/dsh-server/me`, { headers: { cookie: aliceCookie } })).status, 200)
    assert.equal((await fetch(`${BASE}/api/dsh-server/me`, { headers: { cookie: aliceDevice2Cookie } })).status, 401)

    // 10e. Verify P1-7 Admin Live Ops (`/admin/live`, `/sessions/:sid/terminate`, `/users/:id/kick`)
    const rLive = await fetch(`${BASE}/api/dsh-server/admin/live`, { headers: { cookie: adminCookie } })
    assert.equal(rLive.status, 200)
    const liveJson = (await rLive.json()) as { sessions: unknown[]; sandboxQueue: { limits: { maxConcurrentGlobal: number } } }
    assert.ok(Array.isArray(liveJson.sessions))
    assert.ok(liveJson.sandboxQueue.limits.maxConcurrentGlobal >= 1)

    const rTerm = await fetch(`${BASE}/api/dsh-server/admin/sessions/fake_stuck_sess/terminate`, {
      method: 'POST',
      headers: { cookie: adminCookie },
    })
    assert.equal(rTerm.status, 200)

    // Kick Alice -> immediately revokes her active session!
    const rKick = await fetch(`${BASE}/api/dsh-server/admin/users/${encodeURIComponent(aliceId)}/kick`, {
      method: 'POST',
      headers: { cookie: adminCookie },
    })
    assert.equal(rKick.status, 200)
    assert.equal((await fetch(`${BASE}/api/dsh-server/me`, { headers: { cookie: aliceCookie } })).status, 401)

    // Alice logs back in with her NEW password, then Admin deletes her with `?workspaceAction=archive`
    const rRelogin = await fetch(`${BASE}/api/dsh-server/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username: 'alice', password: 'alice-new-pass-456' }),
    })
    assert.equal(rRelogin.status, 200)
    const aliceReloginCookie = extractCookie(rRelogin)

    // 11. Admin disables Alice -> Alice's session is IMMEDIATELY revoked, then deletes with archive
    const rDisable = await fetch(`${BASE}/api/dsh-server/admin/users/${encodeURIComponent(aliceId)}`, {
      method: 'PATCH',
      headers: { cookie: adminCookie, 'content-type': 'application/json' },
      body: JSON.stringify({ status: 'disabled' }),
    })
    assert.equal(rDisable.status, 200)
    const rRevoked = await fetch(`${BASE}/api/dsh-server/me`, { headers: { cookie: aliceReloginCookie } })
    assert.equal(rRevoked.status, 401, 'Disabled user session must be immediately revoked')

    const rDeleteArchive = await fetch(
      `${BASE}/api/dsh-server/admin/users/${encodeURIComponent(aliceId)}?workspaceAction=archive`,
      { method: 'DELETE', headers: { cookie: adminCookie } },
    )
    assert.equal(rDeleteArchive.status, 200)
    const delJson = (await rDeleteArchive.json()) as { ok: boolean; workspace: { action: string; archivePath?: string } }
    assert.equal(delJson.workspace.action, 'archive')
    assert.ok(delJson.workspace.archivePath && delJson.workspace.archivePath.includes('archives'))
    const archivedApp = await fs.readFile(path.join(delJson.workspace.archivePath!, 'workspace', 'app.py'), 'utf8')
    assert.equal(archivedApp.trim(), 'alice-code-ok')

    // 12. Audit log captured security & admin actions
    const rAudit = await fetch(`${BASE}/api/dsh-server/admin/audit?limit=50`, { headers: { cookie: adminCookie } })
    const audit = (await rAudit.json()) as { logs: Array<{ action: string }> }
    const actions = new Set(audit.logs.map((x) => x.action))
    assert.ok(actions.has('server.setup'))
    assert.ok(actions.has('invite.create'))
    assert.ok(actions.has('auth.register'))
    assert.ok(actions.has('admin.denied'))
    assert.ok(actions.has('rbac.denied'))
    assert.ok(actions.has('user.password_change'))
    assert.ok(actions.has('user.kick'))
    assert.ok(actions.has('session.terminate'))
    assert.ok(actions.has('user.update'))
    assert.ok(actions.has('user.delete'))

    console.log('[E2E] ALL 16 LIVE END-TO-END ASSERTIONS PASSED ON REAL DSH 0.4.0-rc.2!')
  } finally {
    child.kill('SIGTERM')
    await Promise.race([exitPromise, new Promise((r) => setTimeout(r, 5000))])
    if (!child.killed) child.kill('SIGKILL')
    await fs.rm(tmpHome, { recursive: true, force: true })
  }
}

main().catch((err) => {
  console.error('[E2E] FAILED:', err)
  process.exit(1)
})
