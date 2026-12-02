// Failed attempts per client address in a fixed window. Once an address reaches the limit, every
// request from it is refused until its window ends, a right token included, so guessing costs
// the same whatever the guess. In memory only: a restart forgets, which is fine for a limit
// whose job is to slow a guesser down, not to keep a record.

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
