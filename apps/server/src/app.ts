import { existsSync } from 'node:fs'
import { basename, join } from 'node:path'
import { serveStatic } from '@hono/node-server/serve-static'
import {
  GITHUB_WEBHOOK_PATH,
  MCP_PATH,
  RUNNER_CALLBACK_PATH,
  versionResponseSchema,
  type HealthResponse,
  type VersionResponse,
  currentTime,
} from '@hinomi/shared'
import { Hono } from 'hono'
import { clientAddress, type AccessOptions } from './access/index.js'
import { errorBody, errorHandler } from './api/http.js'
import { registerApiRoutes, type ApiOptions } from './api/index.js'
import { accessRoutes, remoteAddress } from './api/routes/access.js'
import { silentLogger, type Logger } from './log.js'
import { mcpSettingsRoutes, type McpEndpoint } from './mcp/index.js'
import { readNotifySettings } from './notify/index.js'
import { crossSiteGuard, hostGuard, type RequestGuardOptions } from './request-guards.js'
import {
  describeBuild,
  readBuildInfo,
  type BuildInfo,
  type UpdateChecker,
} from './version/index.js'
import type { GithubWebhookReceiver, RunnerCallbackReceiver } from './webhook/index.js'

export interface AppOptions {
  /** Directory with the built SPA. Static serving is skipped when it does not exist. */
  webDistDir?: string
  /** Storage and scheduler for the JSON API. Without it only /api/health and /api/access answer. */
  api?: ApiOptions
  log?: Logger
  /** Trusted proxies and the Cloudflare Access verifier for GET /api/access. */
  access?: AccessOptions
  /** The running build, for /api/health and /api/version. Without it the build says `dev`. */
  build?: BuildInfo
  /** The daily update check behind /api/version. Without it no update is ever reported. */
  updates?: Pick<UpdateChecker, 'available' | 'check'>
  /** The optional MCP endpoint at /mcp and its settings under /api/settings/mcp. Needs `api`. */
  mcp?: McpEndpoint
  /**
   * HINOMI_ALLOWED_HOSTS: Host names allowed on top of the built in ones and the public base
   * URL's host (see access/hosts.ts). Other Host headers are refused with 421.
   */
  allowedHosts?: readonly string[]
}

/** Files that must always be revalidated so a new build, and its service worker, is seen at once. */
const REVALIDATED = new Set(['index.html', 'sw.js', 'manifest.webmanifest'])

function cacheControlFor(path: string): string | undefined {
  if (path === '/' || REVALIDATED.has(basename(path))) return 'no-cache'
  // Vite names these by content hash, so they never change under the same name.
  if (path.startsWith('/assets/')) return 'public, max-age=31536000, immutable'
  return undefined
}

function looksLikeFile(path: string): boolean {
  return basename(path).includes('.')
}

export function createApp({
  webDistDir,
  api: apiOptions,
  log = silentLogger,
  access = {},
  build = readBuildInfo({}),
  updates,
  mcp: mcpOption,
  allowedHosts = [],
}: AppOptions = {}) {
  const app = new Hono()
  const onError = errorHandler(apiOptions?.log ?? log)
  app.onError(onError)
  const repositories = apiOptions?.repositories
  const guards: RequestGuardOptions = {
    access,
    allowedHosts,
    publicBaseUrl: () =>
      repositories ? readNotifySettings(repositories.settings).publicBaseUrl : null,
    log: apiOptions?.log ?? log,
  }

  // The webhook first: GitHub's payloads outgrow the API's body limit, and the receiver reads
  // and caps the raw body itself before checking its signature.
  const webhook = apiOptions?.githubWebhook
  if (webhook) app.post(GITHUB_WEBHOOK_PATH, (c) => webhook.handle(c.req.raw))
  // The webhook runner's callback, for the same reasons: results outgrow the body limit.
  const callback = apiOptions?.webhookRunner?.receiver
  if (callback) app.post(RUNNER_CALLBACK_PATH, (c) => callback.handle(c.req.raw))

  // Every other route refuses a Host Hinomi is not known by (DNS rebinding). Registered after
  // the two receivers above, which answer before it runs: GitHub and a runner call them by the
  // public tunnel or funnel name, and they check a signature of their own.
  app.use('*', hostGuard(guards))

  // The MCP endpoint for agents: its own token check and body cap, so it sits outside /api. It
  // is always routed, so a server without it, or with it off, answers 404 here too.
  const mcp = apiOptions ? mcpOption : undefined
  app.all(MCP_PATH, (c) => {
    if (!mcp) return c.json(errorBody('not_found', 'No such API route'), 404)
    const client = clientAddress(
      { remoteAddress: remoteAddress(c), header: (name) => c.req.header(name) },
      access,
    )
    return mcp.handle(c.req.raw, client.ip?.address ?? null)
  })
  // Agents probe these for OAuth; Hinomi has none, so say so instead of serving the SPA.
  app.all('/.well-known/oauth-*', (c) => c.json(errorBody('not_found', 'No such route'), 404))

  const api = new Hono()
  api.onError(onError)
  // First, so it covers every state-changing API route, /api/settings/mcp included.
  api.use('*', crossSiteGuard(guards))
  api.get('/health', (c) => c.json<HealthResponse>({ status: 'ok', version: build.version }))
  api.get('/version', (c) => {
    const body: VersionResponse = {
      ...describeBuild(build),
      update: updates?.available() ?? null,
    }
    return c.json(versionResponseSchema.parse(body))
  })
  api.route('/access', accessRoutes(access))
  if (apiOptions) registerApiRoutes(api, { ...(updates && { updates }), ...apiOptions })
  // After registerApiRoutes, so the API's body limit covers these routes too.
  if (mcp) api.route('/settings/mcp', mcpSettingsRoutes(mcp, apiOptions?.now ?? currentTime))
  app.route('/api', api)
  // Unknown API routes answer with JSON instead of falling through to the SPA.
  app.all('/api/*', (c) => c.json(errorBody('not_found', 'No such API route'), 404))

  if (webDistDir && existsSync(webDistDir)) {
    app.use('*', async (c, next) => {
      await next()
      // Only a file that was served; the SPA fallback below keeps index.html revalidated too.
      const cache = c.res.ok ? cacheControlFor(c.req.path) : undefined
      if (cache) c.header('Cache-Control', cache)
    })
    app.use('*', serveStatic({ root: webDistDir }))
    // SPA fallback: any other GET outside /api gets index.html for client routing. A path that
    // names a file (a stale hashed asset, a missing icon) is a real 404, never HTML in its place.
    app.get('*', async (c, next) => {
      if (looksLikeFile(c.req.path)) return c.notFound()
      return next()
    })
    app.get('*', async (c, next) => {
      await next()
      if (c.res.ok) c.header('Cache-Control', 'no-cache')
    })
    app.get('*', serveStatic({ path: join(webDistDir, 'index.html') }))
  }

  return app
}

/**
 * The app behind HINOMI_WEBHOOK_PORT: the GitHub webhook path, the webhook runner callback and
 * nothing else, so a tunnel or funnel pointed at this port cannot reach the UI or the API even
 * when its path rule is wrong.
 */
export function createWebhookApp(
  receiver: GithubWebhookReceiver,
  log: Logger = silentLogger,
  callback?: RunnerCallbackReceiver,
) {
  const app = new Hono()
  app.onError(errorHandler(log))
  app.post(GITHUB_WEBHOOK_PATH, (c) => receiver.handle(c.req.raw))
  if (callback) app.post(RUNNER_CALLBACK_PATH, (c) => callback.handle(c.req.raw))
  app.all('*', (c) => c.json(errorBody('not_found', 'No such API route'), 404))
  return app
}
