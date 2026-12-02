import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { GITHUB_WEBHOOK_PATH, RUNNER_CALLBACK_PATH, nowMs } from '@hinomi/shared'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { createCfAccessVerifier, createIpMatcher } from './access/index.js'
import {
  accessClaims,
  AUDIENCE,
  certsFetch,
  createSigner,
  TEAM_DOMAIN,
  type TestSigner,
} from './access/testing.js'
import { createTestApi } from './api/testing.js'
import { createApp } from './app.js'
import { signGithubPayload } from './webhook/index.js'

// The Host allowlist (DNS rebinding) and the cross-site check on the API's state-changing
// routes, through the whole app. Every host and address is fictional (example.dev, TEST-NET).

const PROXY = '172.20.0.5'
const TAILNET_PEER = '100.64.0.7'
const TOKEN_PATH = '/api/settings/mcp/token'

let api: ReturnType<typeof createTestApi>
afterEach(() => api.handle.close())

/** The node-server bindings getConnInfo reads, so the socket peer is `remoteAddress`. */
function fromPeer(remoteAddress: string) {
  return { incoming: { socket: { remoteAddress, remotePort: 51234, remoteFamily: 'IPv4' } } }
}

/** Rotates the MCP token, the state-changing request of the issue's example. */
function rotate(headers: Record<string, string>, peer = TAILNET_PEER) {
  return api.app.request(TOKEN_PATH, { method: 'POST', headers }, fromPeer(peer))
}

async function codeOf(res: Response): Promise<string | undefined> {
  const body = (await res.json()) as { error?: { code?: string } }
  return body.error?.code
}

describe('cross-site writes on /api', () => {
  it('refuses a cross-site form post, and nothing changes', async () => {
    api = createTestApi()
    const res = await rotate({
      host: '100.64.0.5:3000',
      'content-type': 'application/x-www-form-urlencoded',
      'sec-fetch-site': 'cross-site',
      origin: 'https://evil.example.dev',
    })
    expect(res.status).toBe(403)
    expect(await res.json()).toEqual({
      error: {
        code: 'cross_site_request',
        message: 'Changes from another website are not accepted',
      },
    })
    expect(api.mcp.view().tokenSet).toBe(false)
    expect(api.logger.lines).toContainEqual(
      expect.objectContaining({ level: 'warn', message: 'access: refused a cross-site request' }),
    )
  })

  it('refuses same-site requests (a sibling subdomain, another port or scheme)', async () => {
    api = createTestApi()
    const res = await rotate({ host: '100.64.0.5:3000', 'sec-fetch-site': 'same-site' })
    expect(res.status).toBe(403)
    expect(await codeOf(res)).toBe('cross_site_request')
  })

  it.each(['PUT', 'PATCH', 'DELETE'])('refuses a cross-site %s too', async (method) => {
    api = createTestApi()
    const res = await api.app.request('/api/settings/mcp', {
      method,
      headers: { 'sec-fetch-site': 'cross-site' },
    })
    expect(res.status).toBe(403)
  })

  it('lets reads through whatever their origin (the page cannot read the answer)', async () => {
    api = createTestApi()
    const res = await api.app.request('/api/settings/mcp', {
      headers: { 'sec-fetch-site': 'cross-site', origin: 'https://evil.example.dev' },
    })
    expect(res.status).toBe(200)
  })

  it.each([
    ['another site', 'https://evil.example.dev'],
    ['the same name on another port', 'http://100.64.0.5:8080'],
    ['the same name over another scheme', 'https://100.64.0.5:3000'],
    ['a sandboxed page', 'null'],
    ['junk', 'not a url'],
  ])('without Sec-Fetch-Site, refuses an Origin of %s', async (_, origin) => {
    api = createTestApi()
    const res = await rotate({ host: '100.64.0.5:3000', origin })
    expect(res.status).toBe(403)
    expect(await codeOf(res)).toBe('cross_site_request')
  })

  it('passes a request without either header (curl, scripts, server to server)', async () => {
    api = createTestApi()
    expect((await rotate({})).status).toBe(201)
  })

  it('passes same-origin and user-initiated requests by Sec-Fetch-Site', async () => {
    api = createTestApi()
    const headers = { host: '100.64.0.5:3000', origin: 'http://100.64.0.5:3000' }
    expect((await rotate({ ...headers, 'sec-fetch-site': 'same-origin' })).status).toBe(201)
    expect((await rotate({ ...headers, 'sec-fetch-site': 'none' })).status).toBe(201)
  })

  it("passes an Origin that is the request's own origin (an older browser)", async () => {
    api = createTestApi()
    const res = await rotate({ host: '100.64.0.5:3000', origin: 'http://100.64.0.5:3000' })
    expect(res.status).toBe(201)
  })

  it('passes the SPA through the Vite dev proxy, which keeps Host and Origin as localhost:5173', async () => {
    api = createTestApi()
    const headers = { host: 'localhost:5173', origin: 'http://localhost:5173' }
    expect(
      (await rotate({ ...headers, 'sec-fetch-site': 'same-origin' }, '127.0.0.1')).status,
    ).toBe(201)
    expect((await rotate(headers, '127.0.0.1')).status).toBe(201)
  })

  it('passes the public origin set under Settings, Notifications', async () => {
    api = createTestApi()
    await api.call('PATCH', '/notifications/settings', {
      publicBaseUrl: 'https://hinomi.example.dev',
    })
    const res = await rotate({ host: 'hinomi.example.dev', origin: 'https://hinomi.example.dev' })
    expect(res.status).toBe(201)
  })

  it('believes X-Forwarded-Proto and X-Forwarded-Host only from a trusted proxy', async () => {
    api = createTestApi({ access: { isTrustedProxy: createIpMatcher([PROXY]) } })
    const headers = {
      host: 'hinomi:3000',
      origin: 'https://hinomi.example.dev',
      'x-forwarded-proto': 'https',
      'x-forwarded-host': 'hinomi.example.dev',
    }
    expect((await rotate(headers, PROXY)).status).toBe(201)
    expect((await rotate(headers, TAILNET_PEER)).status).toBe(403)
  })
})

describe('behind a plain HTTP proxy that rewrites Host (nginx `Host $proxy_host`)', () => {
  const NGINX = '172.20.0.9'
  // nginx forwards to http://hinomi:3000 and sends that as Host; the browser is on hinomi.lan.
  const write = (origin = 'http://hinomi.lan') =>
    api.app.request(
      TOKEN_PATH,
      { method: 'POST', headers: { host: 'hinomi:3000', origin } },
      fromPeer(NGINX),
    )

  it('refuses browser writes with no setting, while reads pass', async () => {
    api = createTestApi()
    expect((await write()).status).toBe(403)
    const read = await api.app.request(
      '/api/settings/mcp',
      { headers: { host: 'hinomi:3000', origin: 'http://hinomi.lan' } },
      fromPeer(NGINX),
    )
    expect(read.status).toBe(200)
  })

  it('accepts an Origin listed in HINOMI_ALLOWED_HOSTS', async () => {
    api = createTestApi({ allowedHosts: ['hinomi.lan'] })
    expect((await write()).status).toBe(201)
    expect((await write('https://hinomi.lan')).status).toBe(201)
    expect((await write('http://other.lan')).status).toBe(403)
  })

  it('takes subdomain patterns, and an entry with a port matches that port only', async () => {
    api = createTestApi({ allowedHosts: ['*.home.example', 'hinomi.lan:8080'] })
    expect((await write('http://hinomi.home.example')).status).toBe(201)
    expect((await write('http://hinomi.lan:8080')).status).toBe(201)
    expect((await write('http://hinomi.lan')).status).toBe(403)
  })

  it('does not count `*` or the built in names as page origins', async () => {
    api = createTestApi({ allowedHosts: ['*'] })
    expect((await write()).status).toBe(403)
    expect((await write('http://100.64.0.9:3000')).status).toBe(403)
  })

  it('also works with the public address, which curl can set without an Origin', async () => {
    api = createTestApi()
    const set = await api.app.request(
      '/api/notifications/settings',
      {
        method: 'PATCH',
        headers: { host: 'hinomi:3000', 'content-type': 'application/json' },
        body: JSON.stringify({ publicBaseUrl: 'http://hinomi.lan' }),
      },
      fromPeer(NGINX),
    )
    expect(set.status).toBe(200)
    expect((await write()).status).toBe(201)
  })

  it('also works with nginx listed as a trusted proxy and X-Forwarded-Host set', async () => {
    api = createTestApi({ access: { isTrustedProxy: createIpMatcher([NGINX]) } })
    const res = await api.app.request(
      TOKEN_PATH,
      {
        method: 'POST',
        headers: {
          host: 'hinomi:3000',
          origin: 'http://hinomi.lan',
          'x-forwarded-host': 'hinomi.lan',
        },
      },
      fromPeer(NGINX),
    )
    expect(res.status).toBe(201)
  })
})

describe('the webhook receivers', () => {
  it('take a signed GitHub delivery whatever its Host, Origin or Sec-Fetch-Site', async () => {
    api = createTestApi()
    const { secret } = (await api.call('POST', '/settings/github-webhook/secret')).json as {
      secret: string
    }
    await api.call('PATCH', '/settings/github-webhook', { enabled: true })
    const body = JSON.stringify({ zen: 'Keep it logically awesome.', hook_id: 1 })
    const res = await api.app.request(GITHUB_WEBHOOK_PATH, {
      method: 'POST',
      headers: {
        host: 'hooks.example.dev',
        origin: 'https://evil.example.dev',
        'sec-fetch-site': 'cross-site',
        'content-type': 'application/json',
        'x-github-event': 'ping',
        'x-github-delivery': '72d3162e-cc78-11e3-81ab-4c9367dc0958',
        'x-hub-signature-256': signGithubPayload(secret, body),
      },
      body,
    })
    expect(res.status).toBeLessThan(300)
  })

  it('answer the runner callback with its own checks, not the guards', async () => {
    api = createTestApi()
    const res = await api.app.request(RUNNER_CALLBACK_PATH, {
      method: 'POST',
      headers: {
        host: 'hooks.example.dev',
        origin: 'https://evil.example.dev',
        'sec-fetch-site': 'cross-site',
        'content-type': 'application/json',
      },
      body: '{}',
    })
    expect(['host_not_allowed', 'cross_site_request']).not.toContain(await codeOf(res))
  })
})

describe('Host allowlist', () => {
  let dir: string
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'hinomi-hosts-'))
    writeFileSync(join(dir, 'index.html'), '<!doctype html><title>hinomi</title>')
  })
  afterAll(() => rmSync(dir, { recursive: true, force: true }))

  const get = (path: string, host: string, peer = TAILNET_PEER, headers = {}) =>
    api.app.request(path, { headers: { host, ...headers } }, fromPeer(peer))

  it('refuses a rebinding Host on the API, /mcp and the SPA with 421, and logs it once', async () => {
    api = createTestApi()
    const res = await get('/api/settings/mcp', 'evil.example.dev:3000')
    expect(res.status).toBe(421)
    expect(await res.json()).toEqual({
      error: {
        code: 'host_not_allowed',
        message:
          'This host name is not allowed. Add it to HINOMI_ALLOWED_HOSTS if you reach Hinomi by it.',
      },
    })
    expect((await get('/mcp', 'evil.example.dev')).status).toBe(421)
    // A trailing dot is the same name.
    expect((await get('/api/health', 'evil.example.dev.')).status).toBe(421)
    const warnings = api.logger.lines.filter((l) => l.message.includes('HINOMI_ALLOWED_HOSTS'))
    expect(warnings).toEqual([
      expect.objectContaining({ level: 'warn', data: { host: 'evil.example.dev' } }),
    ])

    const spa = createApp({ webDistDir: dir })
    expect((await spa.request('/findings', { headers: { host: 'evil.example.dev' } })).status).toBe(
      421,
    )
  })

  it.each([
    ['an IPv4 literal with a port', '100.64.0.5:3000'],
    ['an IPv6 literal', '[2001:db8::1]:3000'],
    ['localhost', 'localhost:3000'],
    ['a .localhost name', 'hinomi.localhost:5173'],
    ['a single label name (MagicDNS short name)', 'hinomi:3000'],
    ['a Tailscale name', 'hinomi.tail1234.ts.net'],
  ])('allows %s without a setting', async (_, host) => {
    api = createTestApi()
    expect((await get('/api/health', host)).status).toBe(200)
  })

  it('allows the public base URL host, whatever the port', async () => {
    api = createTestApi()
    expect((await get('/api/health', 'hinomi.example.dev')).status).toBe(421)
    await api.call('PATCH', '/notifications/settings', {
      publicBaseUrl: 'https://hinomi.example.dev',
    })
    expect((await get('/api/health', 'hinomi.example.dev')).status).toBe(200)
    expect((await get('/api/health', 'HINOMI.example.dev:443')).status).toBe(200)
  })

  it('allows the names in HINOMI_ALLOWED_HOSTS, with subdomain patterns', async () => {
    api = createTestApi({ allowedHosts: ['hinomi.home.example', '*.lan.example.dev'] })
    expect((await get('/api/health', 'hinomi.home.example:3000')).status).toBe(200)
    expect((await get('/api/health', 'nas.lan.example.dev')).status).toBe(200)
    expect((await get('/api/health', 'lan.example.dev')).status).toBe(421)
    expect((await get('/api/health', 'other.example.dev')).status).toBe(421)
  })

  it('logs one line once the per-start cap of logged hosts is full', async () => {
    api = createTestApi()
    for (let i = 0; i < 102; i++) await get('/api/health', `h${i}.evil.example.dev`)
    const lines = api.logger.lines.filter((l) => l.message.includes(' Host '))
    expect(lines).toHaveLength(101)
    expect(lines.at(-1)?.message).toMatch(/further refused hosts are not logged/)
  })

  it('turns off with HINOMI_ALLOWED_HOSTS=*', async () => {
    api = createTestApi({ allowedHosts: ['*'] })
    expect((await get('/api/health', 'anything.example.dev')).status).toBe(200)
  })

  it('leaves Host routing to a trusted proxy', async () => {
    api = createTestApi({ access: { isTrustedProxy: createIpMatcher([PROXY]) } })
    expect((await get('/api/health', 'hinomi.example.dev', PROXY)).status).toBe(200)
    expect((await get('/api/health', 'hinomi.example.dev', TAILNET_PEER)).status).toBe(421)
  })

  it('passes a request without a Host header (not a browser)', async () => {
    api = createTestApi()
    expect((await api.app.request('/api/health')).status).toBe(200)
  })

  describe('behind Cloudflare Access', () => {
    let signer: TestSigner
    beforeAll(async () => {
      signer = await createSigner()
    })

    it('allows the public hostname when the Access token verifies', async () => {
      api = createTestApi({
        access: {
          cfAccess: createCfAccessVerifier({
            teamDomain: TEAM_DOMAIN,
            audience: AUDIENCE,
            fetch: certsFetch(() => [signer.jwk]).fetch,
          }),
        },
      })
      const good = await signer.sign(accessClaims(nowMs()))
      const ok = await get('/api/health', 'hinomi.example.dev', '172.18.0.3', {
        'cf-access-jwt-assertion': good,
      })
      expect(ok.status).toBe(200)
      const forged = await get('/api/health', 'hinomi.example.dev', '172.18.0.3', {
        'cf-access-jwt-assertion': `${good}x`,
      })
      expect(forged.status).toBe(421)
    })
  })
})
