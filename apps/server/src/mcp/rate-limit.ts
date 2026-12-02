// Failed attempts per client address in a fixed window. Once an address reaches the limit, every
// request from it is refused until its window ends, a right token included, so guessing costs
// the same whatever the guess. In memory only: a restart forgets, which is fine for a limit
// whose job is to slow a guesser down, not to keep a record.

import { isIPv6 } from 'node:net'

/** The eight 16 bit groups of an IPv6 address, or null when it is not one. */
function ipv6Groups(address: string): number[] | null {
  if (!isIPv6(address)) return null
  let text = address.toLowerCase()
  // A trailing dotted IPv4 (::ffff:192.0.2.1) becomes two groups.
  const v4 = /(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(text)
  if (v4) {
    const [a, b, c, d] = v4.slice(1).map(Number) as [number, number, number, number]
    text = `${text.slice(0, v4.index)}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`
  }
  const [head = '', tail] = text.split('::')
  const left = head === '' ? [] : head.split(':')
  const right = tail === undefined || tail === '' ? [] : tail.split(':')
  const fill = tail === undefined ? 0 : 8 - left.length - right.length
  return [...left, ...Array<string>(fill).fill('0'), ...right].map((g) => Number.parseInt(g, 16))
}

/**
 * The key failures are counted under. IPv4 (also written IPv4-mapped, `::ffff:192.0.2.1`) is
 * the address itself. Global unicast IPv6 (2000::/3) counts by its /64: one host usually holds
 * a whole /64 (SLAAC, privacy addresses) and could otherwise pick a fresh address per guess.
 * Every other IPv6 address counts on its own, notably Tailscale (fd7a:115c:a1e0::/48, where
 * every node of a tailnet shares one /64), the rest of ULA fc00::/7 and link local fe80::/10:
 * a /64 there would let one stale agent lock out every other node.
 */
export function failureKey(address: string | null): string {
  if (address === null) return 'unknown'
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(address.trim())
  if (mapped?.[1]) return mapped[1]
  const groups = ipv6Groups(address.trim())
  if (!groups) return address
  const hex = groups.map((g) => g.toString(16))
  // 2000::/3: the first three bits are 001.
  const globalUnicast = ((groups[0] ?? 0) & 0xe000) === 0x2000
  return globalUnicast ? `${hex.slice(0, 4).join(':')}::/64` : hex.join(':')
}

export interface FailureLimiterOptions {
  /** Failures an address may have in one window. */
  max: number
  windowMs: number
  /** Addresses remembered at most; the oldest are forgotten first. */
  maxKeys?: number
}

interface Entry {
  count: number
  since: number
}

export class FailureLimiter {
  readonly #entries = new Map<string, Entry>()
  readonly #max: number
  readonly #windowMs: number
  readonly #maxKeys: number

  constructor({ max, windowMs, maxKeys = 10_000 }: FailureLimiterOptions) {
    this.#max = max
    this.#windowMs = windowMs
    this.#maxKeys = maxKeys
  }

  #current(key: string, at: number): Entry | undefined {
    const entry = this.#entries.get(key)
    if (entry && at - entry.since >= this.#windowMs) {
      this.#entries.delete(key)
      return undefined
    }
    return entry
  }

  /** Seconds until the address may try again, or null when it is not limited. */
  retryAfter(key: string, at: number): number | null {
    const entry = this.#current(key, at)
    if (!entry || entry.count < this.#max) return null
    return Math.max(1, Math.ceil((entry.since + this.#windowMs - at) / 1000))
  }

  /** Counts one failure for the address. */
  fail(key: string, at: number): void {
    const entry = this.#current(key, at)
    if (entry) {
      entry.count++
      return
    }
    this.#entries.set(key, { count: 1, since: at })
    while (this.#entries.size > this.#maxKeys) {
      const oldest = this.#entries.keys().next()
      if (oldest.done) break
      this.#entries.delete(oldest.value)
    }
  }
}
