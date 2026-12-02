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

/** The environment variable both agent configs read the token from. */
export const TOKEN_ENV = 'HINOMI_MCP_TOKEN'

/**
 * How Claude Code and Codex connect. The token goes only into an environment variable, read at a
 * silent prompt, so it never lands in a command line (shell history) or a config file. Both
 * configs reference the variable: Claude Code expands `${VAR}` in `.mcp.json` headers, Codex
 * reads `bearer_token_env_var`.
 */
export function connectCommands(endpoint: string) {
  const claudeConfig = {
    mcpServers: {
      hinomi: {
        type: 'http',
        url: endpoint,
        headers: { Authorization: `Bearer \${${TOKEN_ENV}}` },
      },
    },
  }
  return {
    env: `read -rs ${TOKEN_ENV} && export ${TOKEN_ENV}`,
    claudeConfig: JSON.stringify(claudeConfig, null, 2),
    codexConfig: `[mcp_servers.hinomi]\nurl = "${endpoint}"\nbearer_token_env_var = "${TOKEN_ENV}"`,
  }
}
