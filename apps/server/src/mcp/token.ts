import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { MCP_TOKEN_PREFIX } from '@hinomi/shared'

// The MCP bearer token: 256 random bits behind a recognisable prefix. Only its SHA-256 is stored.
// A slow password hash buys nothing here: the token is random, not chosen by a person, so there
// is nothing to guess from the hash.

/** Bytes of a new token: 256 bits, written as 43 base64url characters. */
const TOKEN_BYTES = 32

const TOKEN = new RegExp(`^${MCP_TOKEN_PREFIX}[A-Za-z0-9_-]{43}$`)

/** A new random token. */
export function generateMcpToken(): string {
  return `${MCP_TOKEN_PREFIX}${randomBytes(TOKEN_BYTES).toString('base64url')}`
}

/** The stored form of a token: its SHA-256 in hex. */
export function hashMcpToken(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('hex')
}

/**
 * True when `presented` is the token behind `storedHash`. Both sides are compared as 32 byte
 * digests with timingSafeEqual, so the time taken does not depend on how much of it matched.
 */
export function verifyMcpToken(presented: string, storedHash: string): boolean {
  const expected = Buffer.from(storedHash, 'hex')
  const sent = createHash('sha256').update(presented, 'utf8').digest()
  const shaped = TOKEN.test(presented)
  return expected.length === sent.length && timingSafeEqual(sent, expected) && shaped
}

/** The token of an `Authorization: Bearer <token>` header, or null. */
export function bearerToken(header: string | undefined | null): string | null {
  const match = /^Bearer[ \t]+(\S+)[ \t]*$/i.exec(header ?? '')
  return match?.[1] ?? null
}
