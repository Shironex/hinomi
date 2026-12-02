import { describe, expect, it } from 'vitest'
import { checkCrossSite, originOf, ownOrigin, type CrossSiteRequest } from './cross-site.js'

// The pure cross-site check. Every host is fictional (example.dev, TEST-NET addresses).

function req(
  method: string,
  headers: Record<string, string>,
  url = 'http://100.64.0.5:3000/api/x',
) {
  const lower = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]))
  return { method, url, header: (name: string) => lower[name] } satisfies CrossSiteRequest
}

const none = { publicBaseUrl: () => null, trustedProxy: false }

describe('originOf', () => {
  it('drops default ports and refuses null', () => {
    expect(originOf('https://hinomi.example.dev:443/path')).toBe('https://hinomi.example.dev')
    expect(originOf('http://hinomi.example.dev:8080')).toBe('http://hinomi.example.dev:8080')
    expect(originOf('null')).toBeNull()
  })
})

describe('ownOrigin', () => {
  it('uses forwarded headers only from a trusted proxy', () => {
    const r = req('POST', {
      host: 'hinomi:3000',
      'x-forwarded-proto': 'https, http',
      'x-forwarded-host': 'hinomi.example.dev',
    })
    expect(ownOrigin(r, true)).toBe('https://hinomi.example.dev')
    expect(ownOrigin(r, false)).toBe('http://hinomi:3000')
  })
})

describe('checkCrossSite', () => {
  it('never refuses a read', () => {
    expect(checkCrossSite(req('GET', { 'sec-fetch-site': 'cross-site' }), none).ok).toBe(true)
    expect(checkCrossSite(req('OPTIONS', { origin: 'null' }), none).ok).toBe(true)
  })

  it('decides by Sec-Fetch-Site when a browser sent it', () => {
    for (const site of ['cross-site', 'same-site']) {
      expect(checkCrossSite(req('POST', { 'sec-fetch-site': site }), none)).toEqual({
        ok: false,
        reason: `Sec-Fetch-Site is ${site}`,
      })
    }
    for (const site of ['same-origin', 'none']) {
      expect(checkCrossSite(req('DELETE', { 'sec-fetch-site': site }), none).ok).toBe(true)
    }
  })

  it('falls back to Origin: own origin or the public origin, scheme host and port', () => {
    const base = { publicBaseUrl: () => 'https://hinomi.example.dev', trustedProxy: false }
    const host = { host: '100.64.0.5:3000' }
    expect(
      checkCrossSite(req('POST', { ...host, origin: 'http://100.64.0.5:3000' }), base).ok,
    ).toBe(true)
    expect(
      checkCrossSite(req('POST', { ...host, origin: 'https://hinomi.example.dev' }), base).ok,
    ).toBe(true)
    expect(
      checkCrossSite(req('POST', { ...host, origin: 'http://hinomi.example.dev' }), base).ok,
    ).toBe(false)
    expect(
      checkCrossSite(req('POST', { ...host, origin: 'https://hinomi.example.dev:8443' }), base).ok,
    ).toBe(false)
    expect(
      checkCrossSite(req('POST', { ...host, origin: 'http://100.64.0.5:3001' }), base).ok,
    ).toBe(false)
  })

  it('passes a caller that sends neither header', () => {
    expect(checkCrossSite(req('PATCH', {}), none).ok).toBe(true)
  })
})
