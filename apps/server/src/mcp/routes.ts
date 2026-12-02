import {
  generateMcpTokenResponseSchema,
  mcpSettingsSchema,
  updateMcpRequestSchema,
} from '@hinomi/shared'
import { Hono } from 'hono'
import { HttpError, readJson, send } from '../api/index.js'
import type { McpEndpoint } from './endpoint.js'

/**
 * Settings of the optional MCP endpoint, mounted at /api/settings/mcp. As private as the rest of
 * the API: the token is only ever shown in the answer to the POST that made it.
 */
export function mcpSettingsRoutes(endpoint: McpEndpoint, now: () => Date) {
  const app = new Hono()

  app.get('/', (c) => send(c, mcpSettingsSchema, endpoint.view()))

  app.patch('/', async (c) => {
    const { enabled } = await readJson(c, updateMcpRequestSchema)
    if (enabled && endpoint.settings.read().tokenHash === null) {
      throw new HttpError(409, 'conflict', 'Generate a token before turning the MCP endpoint on')
    }
    endpoint.settings.setEnabled(enabled)
    return send(c, mcpSettingsSchema, endpoint.view())
  })

  /** Makes a new token and shows it once. Requests with the old one are refused from now on. */
  app.post('/token', (c) => {
    const token = endpoint.settings.rotate(now())
    c.header('cache-control', 'no-store')
    return send(c, generateMcpTokenResponseSchema, { token, settings: endpoint.view() }, 201)
  })

  /** Revokes the token. The endpoint refuses every request until a new one is generated. */
  app.delete('/token', (c) => {
    endpoint.settings.revoke()
    return send(c, mcpSettingsSchema, endpoint.view())
  })

  return app
}
