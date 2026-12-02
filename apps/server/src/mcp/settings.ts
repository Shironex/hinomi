import { z } from 'zod'
import type { SettingsRepository } from '../repository/index.js'
import { generateMcpToken, hashMcpToken } from './token.js'

// The MCP endpoint's stored settings. The settings table is not encrypted, so the token itself is
// never stored: only its SHA-256, which cannot be turned back into the token. That also means
// the endpoint works without HINOMI_SECRET_KEY.

export const MCP_SETTING_KEYS = {
  /** `{ enabled, tokenHash, tokenCreatedAt }`. */
  config: 'mcp.config',
  /** `{ at }` of the last request a valid token made. */
  lastUsed: 'mcp.lastUsed',
} as const

const storedSchema = z.object({
  enabled: z.boolean().default(false),
  tokenHash: z
    .string()
    .regex(/^[0-9a-f]{64}$/)
    .nullable()
    .default(null),
  tokenCreatedAt: z.iso.datetime({ offset: true }).nullable().default(null),
})
type Stored = z.infer<typeof storedSchema>

const lastUsedSchema = z.object({ at: z.iso.datetime({ offset: true }) })

export interface McpConfig {
  enabled: boolean
  tokenHash: string | null
  tokenCreatedAt: Date | null
}

export type McpSettings = ReturnType<typeof createMcpSettings>

export function createMcpSettings(settings: SettingsRepository) {
  function stored(): Stored {
    return settings.get(MCP_SETTING_KEYS.config, storedSchema) ?? storedSchema.parse({})
  }

  return {
    read(): McpConfig {
      const value = stored()
      return {
        enabled: value.enabled,
        tokenHash: value.tokenHash,
        tokenCreatedAt: value.tokenCreatedAt ? new Date(value.tokenCreatedAt) : null,
      }
    },

    setEnabled(enabled: boolean): void {
      settings.set(MCP_SETTING_KEYS.config, { ...stored(), enabled })
    },

    /**
     * Replaces the token with a new random one and returns it: the only time it is readable.
     * Requests with the old token are refused from now on.
     */
    rotate(now: Date): string {
      const token = generateMcpToken()
      settings.set(MCP_SETTING_KEYS.config, {
        ...stored(),
        tokenHash: hashMcpToken(token),
        tokenCreatedAt: now.toISOString(),
      })
      settings.remove(MCP_SETTING_KEYS.lastUsed)
      return token
    },

    /** Forgets the token. Every request is refused until a new one is generated. */
    revoke(): void {
      settings.set(MCP_SETTING_KEYS.config, { ...stored(), tokenHash: null, tokenCreatedAt: null })
      settings.remove(MCP_SETTING_KEYS.lastUsed)
    },

    recordUse(at: Date): void {
      settings.set(MCP_SETTING_KEYS.lastUsed, { at: at.toISOString() })
    },

    lastUsedAt(): Date | null {
      const value = settings.get(MCP_SETTING_KEYS.lastUsed, lastUsedSchema)
      return value ? new Date(value.at) : null
    },
  }
}
