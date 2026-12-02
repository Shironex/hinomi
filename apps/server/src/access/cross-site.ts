// Cross-site write protection for the API. Hinomi has no login, so a page on another site that
// the user visits could otherwise send form posts or body-less fetches to state-changing routes
// (it cannot read the answers, but the change is made). Browsers send Origin on every such
// request, and Sec-Fetch-Site on secure origins; command line and server-to-server callers send
// neither header and pass.

/** Methods that change something. GET, HEAD and OPTIONS are never refused here. */
const STATE_CHANGING = new Set(['POST', 'PUT', 'PATCH', 'DELETE'])

/** Sec-Fetch-Site values that pass: the page is this origin, or the user acted directly. */
const PASSING_FETCH_SITES = new Set(['same-origin', 'none'])

export interface CrossSiteRequest {
  method: string
  /** The request URL as the server sees it (scheme from the socket, host from Host). */
  url: string
  header(name: string): string | undefined
}

export interface CrossSiteOptions {
  /** The public base URL (Settings, Notifications), or null when not set. */
  publicBaseUrl: () => string | null
  /**
   * The socket peer is a trusted proxy (HINOMI_TRUSTED_PROXIES), so its X-Forwarded-Proto and
   * X-Forwarded-Host describe the origin the browser used.
   */
  trustedProxy: boolean
  /** An Origin whose host the operator listed in HINOMI_ALLOWED_HOSTS (see hosts.ts). */
  listedOrigin?: (origin: string) => boolean
}

export type CrossSiteVerdict = { ok: true } | { ok: false; reason: string }

/** `scheme://host[:port]` with the default port dropped, or null for `null` and junk. */
export function originOf(value: string): string | null {
  try {
    const origin = new URL(value).origin
    return origin === 'null' ? null : origin
  } catch {
    return null
  }
}

function firstValue(value: string | undefined): string | undefined {
  const first = value?.split(',')[0]?.trim()
  return first === '' ? undefined : first
}

/** The origin this request was addressed to, as the browser would write it in Origin. */
export function ownOrigin(req: CrossSiteRequest, trustedProxy: boolean): string | null {
  const url = new URL(req.url)
  const proto = (trustedProxy && firstValue(req.header('x-forwarded-proto'))) || url.protocol
  const host =
    (trustedProxy && firstValue(req.header('x-forwarded-host'))) || req.header('host') || url.host
  return originOf(`${proto.replace(/:$/, '')}://${host}`)
}

/**
 * Refuses a state-changing request a browser sent from another site. Two paths, both primary:
 * 1. Sec-Fetch-Site decides when it is there: `same-origin` and `none` pass; `cross-site` and
 *    `same-site` (a sibling subdomain, a different port or scheme) are refused. Browsers send
 *    it only to secure origins (https, or http on localhost), page script cannot change it,
 *    and the browser compares scheme, host and port itself, which stays exact behind a proxy
 *    that ends TLS.
 * 2. The Origin check is the main path over plain HTTP (`http://<tailnet-ip>:3000`, a LAN
 *    name), where browsers send no Sec-Fetch-* at all. Do not treat it as a legacy fallback:
 *    removing it leaves plain HTTP installs open. Origin must be the public base URL's origin,
 *    the request's own origin, or a name listed in HINOMI_ALLOWED_HOSTS (for a proxy that
 *    rewrites Host). `Origin: null` (a sandboxed frame, a file) is refused.
 * 3. Neither header: not a browser, so it passes.
 * DNS rebinding makes a hostile page look same-origin; the Host allowlist handles that.
 */
export function checkCrossSite(req: CrossSiteRequest, options: CrossSiteOptions): CrossSiteVerdict {
  if (!STATE_CHANGING.has(req.method.toUpperCase())) return { ok: true }
  const site = req.header('sec-fetch-site')?.trim().toLowerCase()
  if (site !== undefined && site !== '') {
    return PASSING_FETCH_SITES.has(site)
      ? { ok: true }
      : { ok: false, reason: `Sec-Fetch-Site is ${site}` }
  }
  const header = req.header('origin')
  if (header === undefined) return { ok: true }
  const origin = originOf(header)
  if (origin === null) return { ok: false, reason: 'the Origin is null or not a URL' }
  const base = options.publicBaseUrl()
  if (base && originOf(base) === origin) return { ok: true }
  if (ownOrigin(req, options.trustedProxy) === origin) return { ok: true }
  if (options.listedOrigin?.(origin)) return { ok: true }
  return { ok: false, reason: 'the Origin is not this Hinomi' }
}
