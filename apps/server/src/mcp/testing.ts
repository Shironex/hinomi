import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client'
import { generateMcpTokenResponseSchema } from '@hinomi/shared'
import type { createTestApi } from '../api/testing.js'

// Test helpers for the MCP endpoint. Every name and domain is fictional.

type TestApi = ReturnType<typeof createTestApi>

export const MCP_URL = 'http://hinomi.example.dev/mcp'

/** Generates a token and turns the endpoint on, as the Settings section does. */
export async function enableMcp(api: TestApi): Promise<string> {
  const generated = await api.call('POST', '/settings/mcp/token')
  const { token } = generateMcpTokenResponseSchema.parse(generated.json)
  await api.call('PATCH', '/settings/mcp', { enabled: true })
  return token
}

/** One raw JSON-RPC POST to /mcp, the way a 2025 era client sends it. */
export async function postMcp(
  api: TestApi,
  body: unknown,
  headers: Record<string, string> = {},
): Promise<Response> {
  return api.app.request(MCP_URL, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      ...headers,
    },
    body: JSON.stringify(body),
  })
}

/** A real MCP client connected to the app through app.request, with the token as a header. */
export async function connectClient(
  api: TestApi,
  token: string,
  era: 'legacy' | 'modern' = 'legacy',
): Promise<Client> {
  const client = new Client(
    { name: 'test-agent', version: '1.0.0' },
    era === 'modern' ? { versionNegotiation: { mode: { pin: '2026-07-28' } } } : {},
  )
  const transport = new StreamableHTTPClientTransport(new URL(MCP_URL), {
    requestInit: { headers: { authorization: `Bearer ${token}` } },
    fetch: (url, init) => Promise.resolve(api.app.request(String(url), init)),
  })
  await client.connect(transport)
  return client
}

/** Calls a tool and returns its structured result; fails the test on a tool error. */
export async function callTool(
  client: Client,
  name: string,
  args: Record<string, unknown> = {},
): Promise<Record<string, unknown>> {
  const result = await client.callTool({ name, arguments: args })
  if (result.isError) throw new Error(`${name} failed: ${JSON.stringify(result.content)}`)
  return result.structuredContent as Record<string, unknown>
}

/** Calls a tool that should fail and returns its message. */
export async function toolError(
  client: Client,
  name: string,
  args: Record<string, unknown> = {},
): Promise<string> {
  const result = await client.callTool({ name, arguments: args })
  if (!result.isError) throw new Error(`${name} did not fail`)
  const [first] = result.content as { type: string; text?: string }[]
  return first?.text ?? ''
}
