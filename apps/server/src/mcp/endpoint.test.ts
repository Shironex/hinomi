import { mcpSettingsSchema, MCP_TOKEN_PREFIX } from '@hinomi/shared'
import { describe, expect, it } from 'vitest'
import { createApp } from '../app.js'
import { createTestApi, seedWorld } from '../api/testing.js'
import { createMcpEndpoint } from './endpoint.js'
import { failureKey } from './rate-limit.js'
import { MCP_SETTING_KEYS } from './settings.js'
import { connectClient, enableMcp, MCP_URL, postMcp } from './testing.js'
import { hashMcpToken, verifyMcpToken } from './token.js'

// The /mcp endpoint: switch, token, rate limit, Origin check and the settings API. Every name
// and domain is fictional.

const LIST_TOOLS = { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }
const LEGACY = { 'mcp-protocol-version': '2025-06-18' }

const auth = (token: string) => ({ ...LEGACY, authorization: `Bearer ${token}` })

describe('MCP endpoint switch', () => {
  it('answers 404 like an unknown route while off, with or without a token', async () => {
    const api = createTestApi()
    const res = await postMcp(api, LIST_TOOLS)
    expect(res.status).toBe(404)
    expect(await res.json()).toEqual({
      error: { code: 'not_found', message: 'No such API route' },
    })

    const generated = await api.call('POST', '/settings/mcp/token')
    const { token } = generated.json as { token: string }
    expect((await postMcp(api, LIST_TOOLS, auth(token))).status).toBe(404)
  })

  it('answers 404 on a server built without the endpoint', async () => {
    expect((await createApp().request('/mcp', { method: 'POST' })).status).toBe(404)
  })

  it('cannot be turned on before a token exists', async () => {
    const api = createTestApi()
    const res = await api.call('PATCH', '/settings/mcp', { enabled: true })
    expect(res.status).toBe(409)
    expect(mcpSettingsSchema.parse((await api.call('GET', '/settings/mcp')).json).enabled).toBe(
      false,
    )
  })

  it('says there is no OAuth instead of serving the SPA to a discovery probe', async () => {
    const api = createTestApi()
    const res = await api.app.request('/.well-known/oauth-protected-resource/mcp')
    expect(res.status).toBe(404)
  })
})

describe('MCP bearer token', () => {
  it('refuses a request without a token with a Bearer challenge', async () => {
    const api = createTestApi()
    await enableMcp(api)
    const res = await postMcp(api, LIST_TOOLS, LEGACY)
    expect(res.status).toBe(401)
    expect(res.headers.get('www-authenticate')).toBe('Bearer realm="hinomi"')
    expect(await res.json()).toMatchObject({ error: { code: 'unauthorized' } })
  })

  it('refuses a wrong token, a token in another scheme and a malformed one', async () => {
    const api = createTestApi()
    const token = await enableMcp(api)
    const wrong = `${MCP_TOKEN_PREFIX}${'A'.repeat(43)}`
    const res = await postMcp(api, LIST_TOOLS, auth(wrong))
    expect(res.status).toBe(401)
    expect(res.headers.get('www-authenticate')).toBe('Bearer realm="hinomi", error="invalid_token"')
    expect(
      (await postMcp(api, LIST_TOOLS, { ...LEGACY, authorization: `Basic ${token}` })).status,
    ).toBe(401)
    expect((await postMcp(api, LIST_TOOLS, auth(`${token}x`))).status).toBe(401)
    expect((await postMcp(api, LIST_TOOLS, auth(token.slice(0, -1)))).status).toBe(401)
  })

  it('answers a valid token and records when it was used', async () => {
    const api = createTestApi()
    const token = await enableMcp(api)
    expect(mcpSettingsSchema.parse((await api.call('GET', '/settings/mcp')).json).lastUsedAt).toBe(
      null,
    )
    const res = await postMcp(api, LIST_TOOLS, auth(token))
    expect(res.status).toBe(200)
    expect(res.headers.get('cache-control')).toBe('no-store')
    expect(await res.text()).toContain('"repo_findings"')
    const view = mcpSettingsSchema.parse((await api.call('GET', '/settings/mcp')).json)
    expect(view.lastUsedAt).not.toBeNull()
    expect(view.failedAttempts).toBe(0)
  })

  it('refuses the old token after a rotation and every token after a revocation', async () => {
    const api = createTestApi()
    const first = await enableMcp(api)
    const rotated = await api.call('POST', '/settings/mcp/token')
    const second = (rotated.json as { token: string }).token
    expect(second).not.toBe(first)
    expect((await postMcp(api, LIST_TOOLS, auth(first))).status).toBe(401)
    expect((await postMcp(api, LIST_TOOLS, auth(second))).status).toBe(200)

    const revoked = mcpSettingsSchema.parse((await api.call('DELETE', '/settings/mcp/token')).json)
    expect(revoked).toMatchObject({ enabled: true, tokenSet: false, tokenCreatedAt: null })
    expect((await postMcp(api, LIST_TOOLS, auth(second))).status).toBe(401)
  })

  it('stores only a hash of the token and never logs it', async () => {
    const api = createTestApi()
    const token = await enableMcp(api)
    await postMcp(api, LIST_TOOLS, auth(token.replace(/.$/, (c) => (c === 'A' ? 'B' : 'A'))))
    await postMcp(api, LIST_TOOLS, auth(token))
    const stored = JSON.stringify(api.repos.settings.all())
    expect(stored).not.toContain(token)
    expect(stored).not.toContain(token.slice(MCP_TOKEN_PREFIX.length))
    expect(stored).toContain(hashMcpToken(token))
    expect(api.logger.text()).not.toContain(token.slice(MCP_TOKEN_PREFIX.length, 20))
    expect(api.logger.text()).toContain('mcp: a request was refused')
    expect((await api.call('GET', '/settings/mcp')).text).not.toContain(token)
  })

  it('compares tokens of the expected shape only', () => {
    const token = `${MCP_TOKEN_PREFIX}${'x'.repeat(43)}`
    expect(verifyMcpToken(token, hashMcpToken(token))).toBe(true)
    expect(verifyMcpToken('short', hashMcpToken('short'))).toBe(false)
    expect(verifyMcpToken(token, 'not-hex')).toBe(false)
  })
})

describe('MCP failure rate limit', () => {
  function limitedApp(clock: { now: Date }) {
    const api = createTestApi()
    const mcp = createMcpEndpoint({
      repositories: api.repos,
      scheduler: { progress: () => null, nextScanAt: () => null },
      version: 'test',
      now: () => clock.now,
      maxFailures: 3,
      failureWindowMs: 60_000,
    })
    return { api, mcp }
  }

  const request = (token: string) =>
    new Request(MCP_URL, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        ...auth(token),
      },
      body: JSON.stringify(LIST_TOOLS),
    })

  it('refuses an address with too many failures, even with the right token, until the window ends', async () => {
    const clock = { now: new Date('2026-12-02T10:00:00.000Z') }
    const { mcp } = limitedApp(clock)
    const token = mcp.settings.rotate(clock.now)
    mcp.settings.setEnabled(true)
    for (let i = 0; i < 3; i++) {
      expect((await mcp.handle(request('wrong'), '203.0.113.7')).status).toBe(401)
    }
    const limited = await mcp.handle(request(token), '203.0.113.7')
    expect(limited.status).toBe(429)
    expect(Number(limited.headers.get('retry-after'))).toBeGreaterThan(0)
    // Another address is not affected.
    expect((await mcp.handle(request(token), '203.0.113.8')).status).toBe(200)
    clock.now = new Date(clock.now.getTime() + 60_000)
    expect((await mcp.handle(request(token), '203.0.113.7')).status).toBe(200)
    expect(mcp.view().failedAttempts).toBe(4)
  })

  it('counts IPv6 failures per /64, so a host cannot rotate through its addresses', async () => {
    const clock = { now: new Date('2026-12-02T10:00:00.000Z') }
    const { mcp } = limitedApp(clock)
    const token = mcp.settings.rotate(clock.now)
    mcp.settings.setEnabled(true)
    for (const address of ['2001:db8:1:2::1', '2001:db8:1:2:a:b:c:d', '2001:db8:1:2:ffff::2']) {
      expect((await mcp.handle(request('wrong'), address)).status).toBe(401)
    }
    expect((await mcp.handle(request(token), '2001:db8:1:2:9::9')).status).toBe(429)
    // The next /64 is another network.
    expect((await mcp.handle(request(token), '2001:db8:1:3::1')).status).toBe(200)
  })

  it('does not let one tailnet node lock out the others over IPv6', async () => {
    const clock = { now: new Date('2026-12-02T10:00:00.000Z') }
    const { mcp } = limitedApp(clock)
    const token = mcp.settings.rotate(clock.now)
    mcp.settings.setEnabled(true)
    for (let i = 0; i < 3; i++) {
      expect((await mcp.handle(request('wrong'), 'fd7a:115c:a1e0::1:2')).status).toBe(401)
    }
    expect((await mcp.handle(request(token), 'fd7a:115c:a1e0::1:2')).status).toBe(429)
    expect((await mcp.handle(request(token), 'fd7a:115c:a1e0::1:3')).status).toBe(200)
  })
})

describe('failureKey', () => {
  it('keeps IPv4 and folds IPv6 into its /64', () => {
    expect(failureKey('203.0.113.7')).toBe('203.0.113.7')
    expect(failureKey(null)).toBe('unknown')
    expect(failureKey('2001:db8:1:2::1')).toBe('2001:db8:1:2::/64')
    expect(failureKey('2001:DB8:1:2:a:b:c:d')).toBe('2001:db8:1:2::/64')
    expect(failureKey('2001:db8::1')).toBe('2001:db8:0:0::/64')
  })

  it('unwraps IPv4-mapped addresses itself', () => {
    expect(failureKey('::ffff:203.0.113.7')).toBe('203.0.113.7')
    expect(failureKey('::FFFF:203.0.113.7')).toBe('203.0.113.7')
  })

  it('keeps Tailscale, other ULA, link local and loopback IPv6 per full address', () => {
    expect(failureKey('fd7a:115c:a1e0::1:2')).toBe('fd7a:115c:a1e0:0:0:0:1:2')
    expect(failureKey('fd7a:115c:a1e0::1:3')).not.toBe(failureKey('fd7a:115c:a1e0::1:2'))
    // Two spellings of one address are one key.
    expect(failureKey('FD7A:115C:A1E0:0::1:2')).toBe(failureKey('fd7a:115c:a1e0::1:2'))
    expect(failureKey('fd00:1:2:3::5')).toBe('fd00:1:2:3:0:0:0:5')
    expect(failureKey('fe80::1')).toBe('fe80:0:0:0:0:0:0:1')
    expect(failureKey('::1')).toBe('0:0:0:0:0:0:0:1')
  })
})

describe('MCP Origin check', () => {
  it('lets clients without an Origin through and refuses other web pages', async () => {
    const api = createTestApi()
    const token = await enableMcp(api)
    expect((await postMcp(api, LIST_TOOLS, auth(token))).status).toBe(200)
    const evil = await postMcp(api, LIST_TOOLS, {
      ...auth(token),
      origin: 'https://evil.example.dev',
    })
    expect(evil.status).toBe(403)
    expect(await evil.json()).toMatchObject({ error: { code: 'forbidden' } })
    expect((await postMcp(api, LIST_TOOLS, { ...auth(token), origin: 'null' })).status).toBe(403)
  })

  it('compares scheme, host and port, not only the host name', async () => {
    const api = createTestApi()
    const token = await enableMcp(api)
    await api.call('PATCH', '/notifications/settings', {
      publicBaseUrl: 'https://hinomi.example.dev:8443',
    })
    const from = (origin: string) => postMcp(api, LIST_TOOLS, { ...auth(token), origin })
    expect((await from('https://hinomi.example.dev:8443')).status).toBe(200)
    expect((await from('http://hinomi.example.dev:8443')).status).toBe(403)
    expect((await from('https://hinomi.example.dev')).status).toBe(403)
    expect((await from('https://hinomi.example.dev:9443')).status).toBe(403)
  })

  it("accepts a page on this Hinomi's own public address", async () => {
    const api = createTestApi()
    const token = await enableMcp(api)
    await api.call('PATCH', '/notifications/settings', {
      publicBaseUrl: 'https://hinomi.example.dev',
    })
    const own = await postMcp(api, LIST_TOOLS, {
      ...auth(token),
      origin: 'https://hinomi.example.dev',
    })
    expect(own.status).toBe(200)
  })
})

describe('MCP settings API', () => {
  it('shows the token once and only its state afterwards', async () => {
    const api = createTestApi({ withSecret: false })
    const initial = mcpSettingsSchema.parse((await api.call('GET', '/settings/mcp')).json)
    expect(initial).toEqual({
      enabled: false,
      tokenSet: false,
      tokenCreatedAt: null,
      lastUsedAt: null,
      lastFailureAt: null,
      failedAttempts: 0,
      path: '/mcp',
    })
    // A hash needs no HINOMI_SECRET_KEY.
    const generated = await api.call('POST', '/settings/mcp/token')
    expect(generated.status).toBe(201)
    const { token, settings } = generated.json as { token: string; settings: unknown }
    expect(token).toMatch(new RegExp(`^${MCP_TOKEN_PREFIX}[A-Za-z0-9_-]{43}$`))
    expect(mcpSettingsSchema.parse(settings).tokenSet).toBe(true)
    const off = await api.call('PATCH', '/settings/mcp', { enabled: false })
    expect(mcpSettingsSchema.parse(off.json).enabled).toBe(false)
    expect((await api.call('PATCH', '/settings/mcp', { other: true })).status).toBe(400)
    expect(api.repos.settings.all()[MCP_SETTING_KEYS.config]).toMatchObject({
      tokenHash: hashMcpToken(token),
    })
  })
})

describe('MCP clients', () => {
  it.each(['legacy', 'modern'] as const)(
    'serves the four tools to a %s era client',
    async (era) => {
      const api = createTestApi()
      seedWorld(api.repos)
      const token = await enableMcp(api)
      const client = await connectClient(api, token, era)
      const { tools } = await client.listTools()
      expect(tools.map((t) => t.name)).toEqual([
        'overview',
        'list_repos',
        'repo_findings',
        'finding',
      ])
      expect(tools.every((t) => t.annotations?.readOnlyHint === true)).toBe(true)
      const listed = await client.callTool({ name: 'list_repos', arguments: {} })
      expect(listed.isError).toBeFalsy()
      await client.close()
    },
  )
})
