import { describe, expect, it } from 'vitest'
import {
  createHostAllowlist,
  createListedOriginCheck,
  hostnameOf,
  isIpLiteral,
  parseHostPattern,
} from './hosts.js'

// Every host here is fictional (example.dev) or a documentation address.

describe('hostnameOf', () => {
  it.each([
    ['Hinomi.Example.dev:3000', 'hinomi.example.dev'],
    ['hinomi.example.dev.', 'hinomi.example.dev'],
    ['203.0.113.7:3000', '203.0.113.7'],
    ['[2001:DB8::1]:3000', '[2001:db8::1]'],
    ['hinomi', 'hinomi'],
  ])('reads %s as %s', (value, hostname) => {
    expect(hostnameOf(value)).toBe(hostname)
  })

  it.each(['', ' ', 'https://hinomi.example.dev', 'hinomi.example.dev/path', 'a b', 'user@host'])(
    'refuses %j',
    (value) => {
      expect(hostnameOf(value)).toBeNull()
    },
  )
})

describe('isIpLiteral', () => {
  it('tells addresses from names', () => {
    expect(isIpLiteral('100.64.0.5')).toBe(true)
    expect(isIpLiteral('[fd7a:115c:a1e0::1]')).toBe(true)
    expect(isIpLiteral('100.64.0.5.example.dev')).toBe(false)
  })
})

describe('parseHostPattern', () => {
  it('reads names, subdomain patterns and the switch off value', () => {
    expect(parseHostPattern('hinomi.example.dev:3000')).toEqual({
      kind: 'exact',
      hostname: 'hinomi.example.dev',
      port: '3000',
    })
    expect(parseHostPattern('*.Example.dev')).toEqual({
      kind: 'subdomains',
      domain: 'example.dev',
      port: null,
    })
    expect(parseHostPattern('*')).toEqual({ kind: 'any' })
  })

  it('refuses URLs, paths and wildcard addresses', () => {
    expect(parseHostPattern('https://hinomi.example.dev')).toBeNull()
    expect(parseHostPattern('hinomi.example.dev/x')).toBeNull()
    expect(parseHostPattern('*.203.0.113.7')).toBeNull()
    expect(parseHostPattern('*.')).toBeNull()
  })
})

describe('createHostAllowlist', () => {
  it('reads the public base URL only when the built in rules do not decide', () => {
    let reads = 0
    const allowed = createHostAllowlist({
      allowedHosts: [],
      publicBaseUrl: () => {
        reads++
        return 'https://hinomi.example.dev'
      },
    })
    expect(allowed('100.64.0.5:3000')).toEqual({ ok: true })
    expect(reads).toBe(0)
    expect(allowed('hinomi.example.dev')).toEqual({ ok: true })
    expect(allowed('evil.example.dev')).toEqual({ ok: false, hostname: 'evil.example.dev' })
    expect(allowed('bad host')).toEqual({ ok: false, hostname: null })
    expect(allowed(undefined)).toEqual({ ok: true })
  })
})

describe('createListedOriginCheck', () => {
  it('matches explicit entries only, with their port when they name one', () => {
    const listed = createListedOriginCheck(['hinomi.lan', '*.home.example', 'nas.lan:8080', '*'])
    expect(listed('http://hinomi.lan')).toBe(true)
    expect(listed('https://hinomi.lan:8443')).toBe(true)
    expect(listed('http://a.home.example')).toBe(true)
    expect(listed('http://home.example')).toBe(false)
    expect(listed('http://nas.lan:8080')).toBe(true)
    expect(listed('http://nas.lan')).toBe(false)
    expect(listed('http://evil.example.dev')).toBe(false)
    expect(listed('http://203.0.113.7')).toBe(false)
    expect(listed('http://localhost:5173')).toBe(false)
    expect(listed('file://hinomi.lan')).toBe(false)
  })
})
