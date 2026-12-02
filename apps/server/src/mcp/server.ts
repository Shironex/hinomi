import { McpServer, type CallToolResult } from '@modelcontextprotocol/server'
import { z } from 'zod'
import {
  finding,
  listRepos,
  McpToolError,
  overview,
  repoFindings,
  SEVERITIES,
  type McpToolDeps,
} from './tools.js'

// The MCP server one request is served by: four read only tools over the findings. A fresh
// instance per request (stateless serving), so nothing is shared between agents or calls.

/** Most repos one list_repos page returns. */
export const MAX_REPOS_PAGE = 100
/** Most findings one repo_findings page returns. */
export const MAX_FINDINGS_PAGE = 200

const INSTRUCTIONS = `Hinomi joins deployed apps with the vulnerability advisories of the repos they run. Every tool is read only.

Typical flow: call list_repos (most urgent repo first), then for each repo call repo_findings to see which packages to bump and to which version, and finding for the full record of one finding.

"Exposed" means a critical or high advisory in a runtime dependency of a repo that runs on a public deployment, not fixed, snoozed or accepted. Snoozed, accepted, fixed, dismissed upstream and already patched findings are left out of every list.

Long lists inside a result are capped (for example 200 packages, 50 deployments). An object with a capped list has a "truncated" field naming each cut list with its full length.`

const READ_ONLY = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
} as const

const severity = z
  .enum(SEVERITIES)
  .describe('Lowest severity to count: critical, high, moderate or low.')

function result(data: Record<string, unknown>): CallToolResult {
  return { content: [{ type: 'text', text: JSON.stringify(data) }], structuredContent: data }
}

function failure(message: string): CallToolResult {
  return { content: [{ type: 'text', text: message }], isError: true }
}

/** Runs a tool body; a McpToolError becomes a tool error the agent can read and correct. */
function run(body: () => Record<string, unknown>): CallToolResult {
  try {
    return result(body())
  } catch (error) {
    if (error instanceof McpToolError) return failure(error.message)
    throw error
  }
}

export function createHinomiMcpServer(deps: McpToolDeps, version: string): McpServer {
  const server = new McpServer({ name: 'hinomi', version }, { instructions: INSTRUCTIONS })

  server.registerTool(
    'overview',
    {
      title: 'Overview',
      description:
        'Counts of actionable advisory findings by severity, the exposed ones among them and how many repos they are in, the last scan and its status, and the health of every source. Call it first to see whether the data is fresh: a failed or old scan means the findings may be stale.',
      inputSchema: z.object({}),
      annotations: READ_ONLY,
    },
    () => run(() => overview(deps)),
  )

  server.registerTool(
    'list_repos',
    {
      title: 'List repos by urgency',
      description:
        'Repos with actionable advisory findings, most urgent first: exposed critical, exposed high, known exploited (KEV), highest EPSS, then all critical and high. Each repo has its GitHub owner, name and default branch (to find the local checkout), the deployments that run it, counts by severity, its latest fix plan summary and any fix run Hinomi already has in progress (skip or coordinate with those). Page with offset and nextOffset.',
      inputSchema: z.object({
        minSeverity: severity.default('low'),
        exposedOnly: z
          .boolean()
          .default(false)
          .describe('Only count exposed findings, and only list repos that have one.'),
        ecosystem: z
          .string()
          .trim()
          .min(1)
          .max(50)
          .optional()
          .describe('Only count advisories of this ecosystem, for example npm or rust.'),
        limit: z.number().int().min(1).max(MAX_REPOS_PAGE).default(20),
        offset: z.number().int().min(0).max(100_000).default(0),
      }),
      annotations: READ_ONLY,
    },
    (input) => run(() => listRepos(deps, input)),
  )

  server.registerTool(
    'repo_findings',
    {
      title: 'Findings of one repo',
      description:
        'The actionable advisory findings of one repo, most urgent first, and the same findings folded per package (what to bump). Each finding has its advisory ids (GHSA, CVE), severity, KEV and EPSS when known, package and ecosystem, installed version, first patched version (or noFix), the target version of the repo\'s fix plan when it has one, lockfile paths, direct or transitive when known, the deployments it reaches and its state. Name the repo by repoId or by repo ("owner/name"). Page findings with offset and nextOffset; packages cover every matching finding, not only the page, up to 200 packages (truncated says when more were cut).',
      inputSchema: z.object({
        repoId: z.number().int().positive().optional().describe('Repo id from list_repos.'),
        repo: z
          .string()
          .trim()
          .regex(/^[\w.-]+\/[\w.-]+$/, 'Use owner/name')
          .optional()
          .describe('GitHub owner/name, used when repoId is not given.'),
        minSeverity: severity.default('low'),
        exposedOnly: z.boolean().default(false).describe('Only exposed findings.'),
        includeDev: z
          .boolean()
          .default(true)
          .describe('Include findings in dev dependencies (not shipped at runtime).'),
        limit: z.number().int().min(1).max(MAX_FINDINGS_PAGE).default(50),
        offset: z.number().int().min(0).max(100_000).default(0),
      }),
      annotations: READ_ONLY,
    },
    (input) =>
      run(() => {
        if (input.repoId === undefined && input.repo === undefined) {
          throw new McpToolError('Give repoId or repo ("owner/name").')
        }
        return repoFindings(deps, input)
      }),
  )

  server.registerTool(
    'finding',
    {
      title: 'One finding',
      description:
        "One finding in full: the advisory (description, vulnerable ranges, first patched version, links), why it ranks where it does, the dependency chain and lockfiles, guard or image scan evidence, the steps of the repo's latest fix plan that cover it (or why no version clears it), the latest fix run of the repo and the last 20 history events.",
      inputSchema: z.object({
        id: z.number().int().positive().describe('Finding id from repo_findings.'),
      }),
      annotations: READ_ONLY,
    },
    ({ id }) => run(() => finding(deps, id)),
  )

  return server
}
