import { currentTime } from '@hinomi/shared'
import type { MiddlewareHandler } from 'hono'
import {
  checkCrossSite,
  createHostAllowlist,
  createListedOriginCheck,
  parseIp,
  type AccessOptions,
} from './access/index.js'
import { errorBody } from './api/http.js'
import { remoteAddress } from './api/routes/access.js'
import type { Logger } from './log.js'

// The two request guards of a login-less Hinomi, as Hono middleware: the Host allowlist against
// DNS rebinding (every route but the webhook receivers) and the cross-site check on the API's
// state-changing routes. The pure checks live in access/.

/** Refused Host names logged per process, so a scanner cannot fill the log. */
const MAX_LOGGED_HOSTS = 100
/** Longest Host value written to the log. */
const MAX_LOGGED_HOST_LENGTH = 200
/** A refused cross-site request is logged at most this often; a hostile page may send many. */
const CROSS_SITE_LOG_EVERY_MS = 60_000

export interface RequestGuardOptions {
  access: AccessOptions
  /** HINOMI_ALLOWED_HOSTS entries, validated by the config. */
  allowedHosts: readonly string[]
  /** The public base URL (Settings, Notifications), read on demand. */
  publicBaseUrl: () => string | null
  log: Logger
}

/** The socket peer is listed in HINOMI_TRUSTED_PROXIES. Loopback alone does not count. */
function fromTrustedProxy(peer: string | undefined, access: AccessOptions): boolean {
  const ip = parseIp(peer)
  return ip !== null && access.isTrustedProxy?.(ip) === true
}

/**
 * Refuses a Host header Hinomi is not known by with 421. Passes without a look at the Host:
 * - a request from a trusted proxy, which routes by Host before it forwards anything (so
 *   listing a peer in HINOMI_TRUSTED_PROXIES also turns this check off for it);
 * - a request with a Cloudflare Access token that verifies, which only Cloudflare's edge adds
 *   for this application (a rebinding page reaches the origin directly, without one).
 */
export function hostGuard(options: RequestGuardOptions): MiddlewareHandler {
  const allowed = createHostAllowlist(options)
  const logged = new Set<string>()
  let capNoted = false
  return async (c, next) => {
    const verdict = allowed(c.req.header('host'))
    if (verdict.ok) return next()
    if (fromTrustedProxy(remoteAddress(c), options.access)) return next()
    const token = c.req.header('cf-access-jwt-assertion')?.trim()
    if (token && options.access.cfAccess) {
      const result = await options.access.cfAccess.verify(token)
      if (result.status === 'valid') return next()
    }
    const host = (verdict.hostname ?? c.req.header('host') ?? '').slice(0, MAX_LOGGED_HOST_LENGTH)
    if (!logged.has(host) && logged.size < MAX_LOGGED_HOSTS) {
      logged.add(host)
      options.log.warn(
        'access: refused a request for a Host Hinomi is not known by (DNS rebinding guard). If you reach Hinomi at this name, add it to HINOMI_ALLOWED_HOSTS',
        { host },
      )
    } else if (!logged.has(host) && !capNoted) {
      capNoted = true
      options.log.warn(
        'access: the refused Host log is full; further refused hosts are not logged until a restart',
        { loggedHosts: MAX_LOGGED_HOSTS },
      )
    }
    return c.json(
      errorBody(
        'host_not_allowed',
        'This host name is not allowed. Add it to HINOMI_ALLOWED_HOSTS if you reach Hinomi by it.',
      ),
      421,
    )
  }
}

/** Refuses a state-changing API request a browser sent from another site, with 403. */
export function crossSiteGuard(options: RequestGuardOptions): MiddlewareHandler {
  const listedOrigin = createListedOriginCheck(options.allowedHosts)
  let lastLogged = Number.NEGATIVE_INFINITY
  return async (c, next) => {
    const verdict = checkCrossSite(
      { method: c.req.method, url: c.req.url, header: (name) => c.req.header(name) },
      {
        publicBaseUrl: options.publicBaseUrl,
        trustedProxy: fromTrustedProxy(remoteAddress(c), options.access),
        listedOrigin,
      },
    )
    if (verdict.ok) return next()
    const at = currentTime().getTime()
    if (at - lastLogged >= CROSS_SITE_LOG_EVERY_MS) {
      lastLogged = at
      options.log.warn('access: refused a cross-site request', {
        method: c.req.method,
        path: c.req.path,
        reason: verdict.reason,
      })
    }
    return c.json(
      errorBody('cross_site_request', 'Changes from another website are not accepted'),
      403,
    )
  }
}
