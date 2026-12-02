import { GITHUB_WEBHOOK_PATH, RUNNER_CALLBACK_PATH } from '@hinomi/shared'
import { afterEach, describe, expect, it } from 'vitest'
import { createIpMatcher } from './access/index.js'
import { createTestApi } from './api/testing.js'
import { signGithubPayload } from './webhook/index.js'

// The cross-site check on the API's state-changing routes, through the whole app. Every host and address is fictional (example.dev, TEST-NET).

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
