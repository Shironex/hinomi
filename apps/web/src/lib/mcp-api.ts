import {
  generateMcpTokenResponseSchema,
  mcpSettingsSchema,
  type UpdateMcpRequest,
} from '@hinomi/shared'
import { queryOptions } from '@tanstack/react-query'
import { api, request } from './api'

/** The MCP endpoint for agents. The token is only in the answer to the POST that made it. */

const BASE = '/settings/mcp'

export const mcpSettingsKey = ['settings', 'mcp'] as const

export const mcpSettingsQuery = queryOptions({
  queryKey: mcpSettingsKey,
  queryFn: ({ signal }) => api.get(BASE, mcpSettingsSchema, { signal }),
})

export const updateMcpSettings = (body: UpdateMcpRequest) =>
  request(BASE, mcpSettingsSchema, { method: 'PATCH', json: body })

/** Generates or replaces the token. The answer holds it once, with the settings after. */
export const generateMcpToken = () => api.post(`${BASE}/token`, generateMcpTokenResponseSchema)

export const revokeMcpToken = () =>
  request(`${BASE}/token`, mcpSettingsSchema, { method: 'DELETE' })

/** The environment variable the Codex config reads the token from. */
const TOKEN_ENV = 'HINOMI_MCP_TOKEN'

/** The commands that connect Claude Code and Codex, with the token when it was just made. */
export function connectCommands(endpoint: string, token: string | null) {
  const value = token ?? '<token>'
  return {
    claude: `claude mcp add --transport http hinomi ${endpoint} --header "Authorization: Bearer ${value}"`,
    codexEnv: `export ${TOKEN_ENV}=${value}`,
    codexConfig: `[mcp_servers.hinomi]\nurl = "${endpoint}"\nbearer_token_env_var = "${TOKEN_ENV}"`,
  }
}
