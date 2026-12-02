import { MCP_PATH, currentTime, type ApiErrorCode, type McpSettingsDto } from '@hinomi/shared'
import { createMcpHandler } from '@modelcontextprotocol/server'
import { silentLogger, type Logger } from '../log.js'
import { readNotifySettings } from '../notify/index.js'
import type { Repositories } from '../repository/index.js'
import type { Scheduler } from '../scheduler/index.js'
import { failureKey, FailureLimiter } from './rate-limit.js'
import { createHinomiMcpServer } from './server.js'
import { createMcpSettings, type McpSettings } from './settings.js'
import { bearerToken, verifyMcpToken } from './token.js'

// The /mcp endpoint. Off by default and then a 404 like any unknown route. When on, every
// request needs the bearer token; failures are counted per client address (per /64 for IPv6)
// and an address with too many is refused for a while. Requests from a browser page are refused
// unless the page is this Hinomi's own public origin, so a website cannot drive the endpoint;
// agents on the command line send no Origin and pass. The token is never logged.

/** Largest request body read. A tool call is a few hundred bytes. */
export const MCP_MAX_BODY_BYTES = 64 * 1024
/** Failed attempts an address may make in one window before it is refused. */
const MAX_FAILURES = 10
const FAILURE_WINDOW_MS = 15 * 60 * 1000
/** Last use is written at most this often, so a busy agent does not write on every call. */
const RECORD_USE_EVERY_MS = 60_000
/** A refused request is logged at most this often; every one is still counted. */
const FAILURE_LOG_EVERY_MS = 60_000

export interface McpEndpointOptions {
  repositories: Repositories
  scheduler: Pick<Scheduler, 'progress' | 'nextScanAt'>
  /** The running version, reported to clients as the server version. */
  version: string
  log?: Logger
  now?: () => Date
  maxFailures?: number
  failureWindowMs?: number
}

export interface McpEndpoint {
  readonly settings: McpSettings
  /**
   * Answers one request to /mcp. `clientAddress` is the address failures are counted against:
   * the socket peer, or the forwarded client behind a trusted proxy (IPv6 by its /64). Never
   * throws.
   */
  handle(request: Request, clientAddress: string | null): Promise<Response>
  /** The settings with the use and failure state, for the settings API. */
  view(): McpSettingsDto
}

function json(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', 'cache-control': 'no-store', ...headers },
  })
}

function failure(
  status: number,
  code: ApiErrorCode,
  message: string,
  headers?: Record<string, string>,
): Response {
  return json(status, { error: { code, message } }, headers)
}

/** `scheme://host[:port]` with the default port dropped; null for `null` and anything else. */
function originOf(value: string): string | null {
  try {
    const origin = new URL(value).origin
    return origin === 'null' ? null : origin
  } catch {
    return null
  }
}

/**
 * No Origin (a command line agent) passes. A browser Origin must be this Hinomi's public address
 * exactly: scheme, host and port, so `http://` or another port on the same name is refused.
 */
function originAllowed(header: string | null, repositories: Repositories): boolean {
  if (header === null) return true
  const origin = originOf(header)
  const base = readNotifySettings(repositories.settings).publicBaseUrl
  return origin !== null && base !== null && originOf(base) === origin
}

export function createMcpEndpoint(options: McpEndpointOptions): McpEndpoint {
  const { repositories } = options
  const log = options.log ?? silentLogger
  const now = options.now ?? currentTime
  const settings = createMcpSettings(repositories.settings)
  const limiter = new FailureLimiter({
    max: options.maxFailures ?? MAX_FAILURES,
    windowMs: options.failureWindowMs ?? FAILURE_WINDOW_MS,
  })
  const handler = createMcpHandler(
    () =>
      createHinomiMcpServer({ repositories, scheduler: options.scheduler, now }, options.version),
    {
      legacy: 'stateless',
      responseMode: 'auto',
      maxRequestBodySize: MCP_MAX_BODY_BYTES,
      onerror: (error) => log.warn('mcp: a request failed', { error: error.message }),
    },
  )
  let failed = 0
  let lastFailureAt: Date | null = null
  let lastLoggedFailure = Number.NEGATIVE_INFINITY
  let lastRecordedUse = Number.NEGATIVE_INFINITY

  function noteFailure(reason: string, address: string | null): void {
    const at = now()
    failed++
    lastFailureAt = at
    if (at.getTime() - lastLoggedFailure < FAILURE_LOG_EVERY_MS) return
    lastLoggedFailure = at.getTime()
    log.warn('mcp: a request was refused', { reason, address, failedSinceStart: failed })
  }

  function recordUse(): void {
    const at = now()
    const recent = at.getTime() - lastRecordedUse < RECORD_USE_EVERY_MS
    // A new token clears the last use; the first request with it is recorded at once.
    if (recent && settings.lastUsedAt() !== null) return
    lastRecordedUse = at.getTime()
    settings.recordUse(at)
  }

  function unauthorized(presented: boolean): Response {
    const challenge = presented
      ? 'Bearer realm="hinomi", error="invalid_token"'
      : 'Bearer realm="hinomi"'
    return failure(401, 'unauthorized', 'A valid Hinomi MCP token is required', {
      'www-authenticate': challenge,
    })
  }

  async function handle(request: Request, clientAddress: string | null): Promise<Response> {
    const config = settings.read()
    if (!config.enabled) return failure(404, 'not_found', 'No such API route')

    if (!originAllowed(request.headers.get('origin'), repositories)) {
      noteFailure('origin not allowed', clientAddress)
      return failure(403, 'forbidden', 'Requests from a web page are not accepted here')
    }

    const key = failureKey(clientAddress)
    const retryAfter = limiter.retryAfter(key, now().getTime())
    if (retryAfter !== null) {
      noteFailure('too many failed attempts', clientAddress)
      return failure(429, 'rate_limited', 'Too many failed attempts. Try again later.', {
        'retry-after': String(retryAfter),
      })
    }

    const token = bearerToken(request.headers.get('authorization'))
    if (token === null || config.tokenHash === null || !verifyMcpToken(token, config.tokenHash)) {
      limiter.fail(key, now().getTime())
      noteFailure(
        token === null
          ? 'no bearer token'
          : config.tokenHash === null
            ? 'no token is set'
            : 'wrong token',
        clientAddress,
      )
      return unauthorized(token !== null)
    }

    recordUse()
    const response = await handler.fetch(request)
    const headers = new Headers(response.headers)
    headers.set('cache-control', 'no-store')
    return new Response(response.body, { status: response.status, headers })
  }

  return {
    settings,

    async handle(request, clientAddress) {
      try {
        return await handle(request, clientAddress)
      } catch (error) {
        log.error('mcp: handling a request failed', {
          error: error instanceof Error ? error.message : String(error),
        })
        return failure(500, 'internal', 'Something went wrong on the server')
      }
    },

    view() {
      const config = settings.read()
      return {
        enabled: config.enabled,
        tokenSet: config.tokenHash !== null,
        tokenCreatedAt: config.tokenCreatedAt?.toISOString() ?? null,
        lastUsedAt: settings.lastUsedAt()?.toISOString() ?? null,
        lastFailureAt: lastFailureAt?.toISOString() ?? null,
        failedAttempts: failed,
        path: MCP_PATH,
      }
    },
  }
}
