import { currentTime } from '@hinomi/shared'
import type { MiddlewareHandler } from 'hono'
import { checkCrossSite, parseIp, type AccessOptions } from './access/index.js'
import { errorBody } from './api/http.js'
import { remoteAddress } from './api/routes/access.js'
import type { Logger } from './log.js'

// The request guards of a login-less Hinomi, as Hono middleware: the cross-site check on the
// API's state-changing routes. The pure checks live in access/.

/** A refused cross-site request is logged at most this often; a hostile page may send many. */
const CROSS_SITE_LOG_EVERY_MS = 60_000

export interface RequestGuardOptions {
  access: AccessOptions
  /** The public base URL (Settings, Notifications), read on demand. */
  publicBaseUrl: () => string | null
  log: Logger
}

/** The socket peer is listed in HINOMI_TRUSTED_PROXIES. Loopback alone does not count. */
function fromTrustedProxy(peer: string | undefined, access: AccessOptions): boolean {
  const ip = parseIp(peer)
  return ip !== null && access.isTrustedProxy?.(ip) === true
}

/** Refuses a state-changing API request a browser sent from another site, with 403. */
export function crossSiteGuard(options: RequestGuardOptions): MiddlewareHandler {
  let lastLogged = Number.NEGATIVE_INFINITY
  return async (c, next) => {
    const verdict = checkCrossSite(
      { method: c.req.method, url: c.req.url, header: (name) => c.req.header(name) },
      {
        publicBaseUrl: options.publicBaseUrl,
        trustedProxy: fromTrustedProxy(remoteAddress(c), options.access),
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
