import type { McpSettingsDto } from '@hinomi/shared'
import { ago } from './dataset'

/**
 * The MCP endpoint for agents in the states the settings section shows. Pick one with
 * `?fixture=<name>` in fixture mode; every other scenario serves `agents-on`.
 */
export const AGENTS_SCENARIOS = ['agents-new', 'agents-off', 'agents-on', 'agents-refused'] as const
export type AgentsScenario = (typeof AGENTS_SCENARIOS)[number]

export const isAgentsScenario = (value: string | null): value is AgentsScenario =>
  AGENTS_SCENARIOS.some((name) => name === value)

/** What generating a token answers in fixture mode. Fictional, and not a real credential. */
export const MCP_TOKEN = 'hinomi_mcp_fixtureTOKENnotREAL0123456789abcdefghijk'

const base: McpSettingsDto = {
  enabled: false,
  tokenSet: false,
  tokenCreatedAt: null,
  lastUsedAt: null,
  lastFailureAt: null,
  failedAttempts: 0,
  path: '/mcp',
}

const SET = { tokenSet: true, tokenCreatedAt: ago(30) }
const ON = { ...SET, enabled: true, lastUsedAt: ago(0.2) }

export function mcpFor(scenario: string): McpSettingsDto {
  switch (scenario) {
    case 'agents-new':
      return base
    case 'agents-off':
      return { ...base, ...SET }
    case 'agents-refused':
      return { ...base, ...ON, failedAttempts: 4, lastFailureAt: ago(0.5) }
    default:
      return { ...base, ...ON }
  }
}
