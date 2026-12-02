import { z } from 'zod'

// The optional MCP endpoint for coding agents: read only tools over the findings, behind a bearer
// token Hinomi generates and shows once (docs/mcp.md). Only a hash of the token is stored.

/** Where the Streamable HTTP endpoint is served, on the main port only. */
export const MCP_PATH = '/mcp'

/** Every token starts with this, so it is easy to recognise in a config file or a secret scan. */
export const MCP_TOKEN_PREFIX = 'hinomi_mcp_'

const isoDate = z.iso.datetime({ offset: true })

export const mcpSettingsSchema = z.object({
  /** Off by default. While off the endpoint answers 404 like any unknown route. */
  enabled: z.boolean(),
  /** A token was generated and not revoked. It is never returned after the call that made it. */
  tokenSet: z.boolean(),
  tokenCreatedAt: isoDate.nullable(),
  /** The last request a valid token made, recorded at most once a minute. */
  lastUsedAt: isoDate.nullable(),
  /** The last refused request (Origin, rate limit or token), since the server started. */
  lastFailureAt: isoDate.nullable(),
  /** Requests refused since the server started: Origin, rate limit or token. */
  failedAttempts: z.number().int().nonnegative(),
  /** The path to give the agent, after this Hinomi's address. */
  path: z.string(),
})
export type McpSettingsDto = z.infer<typeof mcpSettingsSchema>

export const updateMcpRequestSchema = z.strictObject({ enabled: z.boolean() })
export type UpdateMcpRequest = z.infer<typeof updateMcpRequestSchema>

/** The answer to generating a token: the only time it is shown. */
export const generateMcpTokenResponseSchema = z.object({
  token: z.string(),
  settings: mcpSettingsSchema,
})
export type GenerateMcpTokenResponse = z.infer<typeof generateMcpTokenResponseSchema>
