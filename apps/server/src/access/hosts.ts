import { isIP } from 'node:net'

// The Host allowlist against DNS rebinding. A rebinding page is served from a DNS name the
// attacker controls (evil.example) that later resolves to this server, so the browser sends
// `Host: evil.example` and treats Hinomi's answers as the page's own. Refusing Host values
// Hinomi is not known by stops that. A request with no Host header (not a browser) passes.

/**
 * The host name of a Host header value or an allowlist entry: lower case, without the port and
 * without a trailing dot. IPv6 keeps its brackets (`[::1]`). Null when it is not a host.
 */
export function hostnameOf(value: string): string | null {
  const text = value.trim()
  if (text === '' || /[\s/\\?#@]/.test(text)) return null
  try {
    const hostname = new URL(`http://${text}`).hostname
    return hostname === '' ? null : hostname.replace(/\.$/, '')
  } catch {
    return null
  }
}

/** An IPv4 or IPv6 literal (`203.0.113.7`, `[2001:db8::1]`). A DNS name is not. */
export function isIpLiteral(hostname: string): boolean {
  const bare = hostname.startsWith('[') && hostname.endsWith(']') ? hostname.slice(1, -1) : hostname
  return isIP(bare) !== 0
}

/** One HINOMI_ALLOWED_HOSTS entry: a host name, `*.` and a domain for its subdomains, or `*`. */
export type HostPattern =
  | { kind: 'any' }
  | { kind: 'exact'; hostname: string; port: string | null }
  | { kind: 'subdomains'; domain: string; port: string | null }

/** The port written in a host value (`hinomi.lan:8080`), or null when there is none. */
function portOf(value: string): string | null {
  try {
    return new URL(`http://${value.trim()}`).port || null
  } catch {
    return null
  }
}

/**
 * Parses one entry. The Host check ignores the port; the port is kept for the Origin check (an
 * entry with a port matches an Origin on that port only). Null when the entry is not a host.
 */
export function parseHostPattern(entry: string): HostPattern | null {
  const text = entry.trim().toLowerCase()
  if (text === '*') return { kind: 'any' }
  if (text.startsWith('*.')) {
    const domain = hostnameOf(text.slice(2))
    return domain && !isIpLiteral(domain)
      ? { kind: 'subdomains', domain, port: portOf(text.slice(2)) }
      : null
  }
  const hostname = hostnameOf(text)
  return hostname ? { kind: 'exact', hostname, port: portOf(text) } : null
}

/**
 * The Origin check for names the operator listed in HINOMI_ALLOWED_HOSTS: an Origin whose host
 * is an explicit entry (`hinomi.lan`, `*.lan.example.dev`; with a port, on that port only).
 * Only explicit entries count: `*` and the built in names (IP literals, localhost, ...) do not,
 * since they say nothing about which page origins the operator uses. It is needed when a proxy
 * rewrites Host (nginx's default `Host $proxy_host`), so the request's own origin no longer
 * matches the browser's. A rebinding page controls neither this list nor which name its own
 * Origin carries, so it gains nothing here.
 */
export function createListedOriginCheck(allowedHosts: readonly string[]) {
  const patterns = allowedHosts
    .map(parseHostPattern)
    .filter((p): p is Exclude<HostPattern, { kind: 'any' }> => p !== null && p.kind !== 'any')
  return (origin: string): boolean => {
    let url: URL
    try {
      url = new URL(origin)
    } catch {
      return false
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return false
    const hostname = url.hostname.replace(/\.$/, '')
    return patterns.some((p) => (p.port === null || p.port === url.port) && matches(p, hostname))
  }
}

function matches(pattern: HostPattern, hostname: string): boolean {
  if (pattern.kind === 'any') return true
  if (pattern.kind === 'exact') return pattern.hostname === hostname
  return hostname.endsWith(`.${pattern.domain}`)
}

/**
 * Names that a rebinding page cannot be served from, so they are allowed without a setting:
 * - an IP literal: rebinding needs a DNS name, and a browser that sends an IP literal as Host
 *   really dialed that address;
 * - `localhost` and `*.localhost`, which browsers resolve to loopback themselves;
 * - a single label name (`hinomi`, a MagicDNS short name): it resolves only through the local
 *   search domain, which a website does not control;
 * - `*.ts.net`: Tailscale names (MagicDNS and `tailscale serve`), in a zone only Tailscale
 *   writes. A tailnet name resolves only inside its tailnet; a public Funnel name points at
 *   Tailscale's relays and serves only HTTPS on fixed ports, so a page rebound to your server
 *   fails the TLS name check before it can read anything.
 */
export function isAlwaysAllowedHost(hostname: string): boolean {
  return (
    isIpLiteral(hostname) ||
    hostname === 'localhost' ||
    hostname.endsWith('.localhost') ||
    !hostname.includes('.') ||
    hostname.endsWith('.ts.net')
  )
}

export interface HostAllowlistOptions {
  /** HINOMI_ALLOWED_HOSTS entries, already validated. */
  allowedHosts: readonly string[]
  /** The public base URL (Settings, Notifications), read when a Host is not otherwise allowed. */
  publicBaseUrl: () => string | null
}

/** `hostname` is null when the Host header is not a host at all. */
export type HostVerdict = { ok: true } | { ok: false; hostname: string | null }

/** Builds the check for one Host header value; undefined (no Host header) is allowed. */
export function createHostAllowlist(options: HostAllowlistOptions) {
  const patterns = options.allowedHosts
    .map(parseHostPattern)
    .filter((p): p is HostPattern => p !== null)
  return (host: string | undefined): HostVerdict => {
    if (host === undefined) return { ok: true }
    const hostname = hostnameOf(host)
    if (!hostname) return { ok: false, hostname: null }
    if (isAlwaysAllowedHost(hostname)) return { ok: true }
    if (patterns.some((p) => matches(p, hostname))) return { ok: true }
    const base = options.publicBaseUrl()
    if (base && publicHostname(base) === hostname) return { ok: true }
    return { ok: false, hostname }
  }
}

function publicHostname(base: string): string | null {
  try {
    return hostnameOf(new URL(base).host)
  } catch {
    return null
  }
}
