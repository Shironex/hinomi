import { nowMs } from '@hinomi/shared'
import { screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { FIXED_NOW } from '@/fixtures/dataset'
import { connectCommands } from '@/lib/mcp-api'
import { mcpFor as fixtureFor, MCP_TOKEN } from '@/fixtures/mcp'
import { configuredRoutes, mockApi } from '@/test/mock-api'
import { renderApp } from '@/test/render-app'

async function agentsRegion() {
  return within(await screen.findByRole('region', { name: 'Agents' }))
}

/** The fixture states with their times moved to now, since tests run on the real clock. */
function mcpFor(scenario: string) {
  const shift = nowMs() - FIXED_NOW
  const move = (iso: string | null) =>
    iso ? new Date(Date.parse(iso) + shift).toISOString() : null
  const base = fixtureFor(scenario)
  return {
    ...base,
    tokenCreatedAt: move(base.tokenCreatedAt),
    lastUsedAt: move(base.lastUsedAt),
    lastFailureAt: move(base.lastFailureAt),
  }
}

const routesFor = (scenario: string, extra: Record<string, unknown> = {}) => ({
  ...configuredRoutes(),
  'GET /settings/mcp': mcpFor(scenario),
  ...extra,
})

describe('settings: agents', () => {
  afterEach(() => vi.unstubAllGlobals())

  it('lists the section with a summary', async () => {
    mockApi(routesFor('agents-on'))
    await renderApp('/settings')
    const list = within(await screen.findByRole('list', { name: 'Settings sections' }))
    expect(await list.findByText('On, last used 12 minutes ago')).toBeInTheDocument()
  })

  it('keeps the switch off until a token exists', async () => {
    mockApi(routesFor('agents-new'))
    await renderApp('/settings?sel=agents')
    const region = await agentsRegion()
    expect(await region.findByRole('button', { name: 'Generate token' })).toBeEnabled()
    expect(region.getByRole('switch', { name: 'Serve the MCP endpoint' })).toBeDisabled()
    expect(region.getByText(/Generate a token first/)).toBeInTheDocument()
    expect(region.queryByRole('button', { name: 'Revoke' })).not.toBeInTheDocument()
  })

  it('generates a token, shows it once and clears it from memory when dismissed', async () => {
    let settings = mcpFor('agents-new')
    const api = mockApi(
      routesFor('agents-new', {
        'GET /settings/mcp': () => settings,
        'POST /settings/mcp/token': () => {
          settings = mcpFor('agents-off')
          return { token: MCP_TOKEN, settings }
        },
      }),
    )
    const user = userEvent.setup()
    const { queryClient } = await renderApp('/settings?sel=agents')
    const region = await agentsRegion()
    await user.click(await region.findByRole('button', { name: 'Generate token' }))
    expect(await region.findByTestId('mcp-token')).toHaveTextContent(MCP_TOKEN)
    expect(region.getByText(/keeps only a hash/)).toBeInTheDocument()
    expect(api.called('POST', '/settings/mcp/token')).toHaveLength(1)
    expect(region.getByRole('switch', { name: 'Serve the MCP endpoint' })).toBeEnabled()
    const heldToken = () =>
      queryClient
        .getMutationCache()
        .getAll()
        .some((m) => JSON.stringify(m.state.data ?? null).includes(MCP_TOKEN))
    expect(heldToken()).toBe(true)
    await user.click(region.getByRole('button', { name: 'I copied it' }))
    expect(region.queryByTestId('mcp-token')).not.toBeInTheDocument()
    expect(region.queryByText(new RegExp(MCP_TOKEN))).not.toBeInTheDocument()
    await waitFor(() => expect(heldToken()).toBe(false))
  })

  it('shows configs that read the token from an environment variable, never inline', async () => {
    mockApi(routesFor('agents-on'))
    await renderApp('/settings?sel=agents')
    const region = await agentsRegion()
    const commands = connectCommands(`${window.location.origin}/mcp`)
    expect(await region.findByText(commands.env)).toBeInTheDocument()
    expect(commands.env).toBe('read -rs HINOMI_MCP_TOKEN && export HINOMI_MCP_TOKEN')
    expect(JSON.parse(commands.claudeConfig)).toEqual({
      mcpServers: {
        hinomi: {
          type: 'http',
          url: `${window.location.origin}/mcp`,
          headers: { Authorization: 'Bearer ${HINOMI_MCP_TOKEN}' },
        },
      },
    })
    expect(commands.codexConfig).toContain('bearer_token_env_var = "HINOMI_MCP_TOKEN"')
  })

  it('asks before revoking the token', async () => {
    const api = mockApi(
      routesFor('agents-on', { 'DELETE /settings/mcp/token': mcpFor('agents-new') }),
    )
    const user = userEvent.setup()
    await renderApp('/settings?sel=agents')
    const region = await agentsRegion()
    await user.click(await region.findByRole('button', { name: 'Revoke' }))
    const dialog = within(await screen.findByRole('dialog'))
    await user.click(dialog.getByRole('button', { name: 'Revoke token' }))
    await waitFor(() => expect(api.called('DELETE', '/settings/mcp/token')).toHaveLength(1))
    expect(await region.findByText('No token yet')).toBeInTheDocument()
  })

  it('reports refused requests', async () => {
    mockApi(routesFor('agents-refused'))
    await renderApp('/settings?sel=agents')
    const region = await agentsRegion()
    expect(await region.findByText(/4 requests were refused/)).toBeInTheDocument()
  })
})
