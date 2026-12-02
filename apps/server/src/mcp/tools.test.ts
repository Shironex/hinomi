import { MCP_TOKEN_PREFIX } from '@hinomi/shared'
import { describe, expect, it } from 'vitest'
import type { RepoRow } from '../db/schema.js'
import type { Repositories } from '../repository/index.js'
import { saveScanPlans } from '../scan/index.js'
import { createTestApi, seedFixWorld } from '../api/testing.js'
import { callTool, connectClient, enableMcp, toolError } from './testing.js'

// The four MCP tools against seeded data (seedFixWorld): a public storefront, an internal
// ledger API and a docs repo nothing deploys. Every name is fictional.

const T0 = new Date('2026-11-02T06:00:00.000Z')

/** Runs the plan step of a scan for the given repos, as if OSV was off. */
async function planScan(repos: Repositories, scanned: RepoRow[]) {
  const run = repos.scanRuns.start('manual', T0)
  const skipped = { status: 'skipped', reason: 'off' } as const
  const scans = new Map(
    scanned.map((repo) => [
      repo.id,
      { repo, deployed: true, health: skipped, alerts: skipped, osv: skipped },
    ]),
  )
  await saveScanPlans(repos, run.id, scans, T0)
  repos.scanRuns.finish(run.id, { status: 'succeeded', sourceResults: {}, findingsOpened: 0 }, T0)
}

/** A repo whose only finding is a moderate one an image scan marked known exploited. */
function seedKevRepo(repos: Repositories, sourceId: number) {
  const billing = repos.repos.upsert({
    owner: 'kestrel-co',
    name: 'billing',
    defaultBranch: 'trunk',
  })
  const app = repos.deployments.upsert(
    {
      sourceId,
      externalId: 'app-billing',
      kind: 'application',
      name: 'billing-api',
      domains: [],
      reach: 'internal',
      status: 'running:healthy',
      repoId: billing.id,
    },
    T0,
  )
  const advisory = repos.advisories.upsert({
    advisoryKey: 'GHSA-kev1-aaaa-0101',
    cveIds: ['CVE-2026-0101'],
    ecosystem: 'npm',
    packageName: 'queue-lite',
    severity: 'moderate',
    firstPatchedVersion: '1.2.3',
  })
  repos.findings.observe(
    {
      kind: 'advisory',
      image: true,
      advisoryId: advisory.id,
      deploymentId: app.id,
      repoId: billing.id,
      installedVersion: '1.2.0',
      evidence: {
        imageScan: 'coolify',
        imageRefs: ['registry.example.dev/billing:1'],
        scannedAt: null,
        kev: true,
        epss: 0.42,
        risk: null,
        fixState: 'fixed',
        packageType: 'npm',
        ownerUuids: [],
      },
    },
    T0,
  )
  return billing
}

async function setup() {
  const api = createTestApi()
  const world = seedFixWorld(api.repos)
  const token = await enableMcp(api)
  const client = await connectClient(api, token)
  return { api, world, token, client }
}

type RepoItem = { repo: { fullName: string; defaultBranch: string | null }; kev: number }

describe('overview tool', () => {
  it('counts actionable and exposed findings and reports scan and source state', async () => {
    const { client, api } = await setup()
    await planScan(api.repos, [])
    const out = await callTool(client, 'overview')
    expect(out.exposed).toEqual({ critical: 2, high: 1, moderate: 0, low: 0, total: 3, repos: 1 })
    // Snoozed, accepted, dismissed, fixed and patched findings are left out.
    expect((out.actionable as { total: number }).total).toBe(9)
    expect(out.lastScan).toMatchObject({ status: 'succeeded' })
    expect(out.sources).toEqual(
      expect.arrayContaining([expect.objectContaining({ kind: 'coolify', name: 'main' })]),
    )
    expect(out.repos).toBe(3)
  })
})

describe('list_repos tool', () => {
  it('ranks repos by exposed findings, then KEV, with what an agent needs to find the checkout', async () => {
    const { client, api, world } = await setup()
    seedKevRepo(api.repos, world.web.sourceId)
    const out = await callTool(client, 'list_repos')
    const repos = out.repos as RepoItem[]
    expect(repos.map((r) => r.repo.fullName)).toEqual([
      'kestrel-co/storefront',
      'kestrel-co/billing',
      'kestrel-co/ledger',
      'kestrel-co/docs',
    ])
    expect(repos[1]).toMatchObject({
      repo: { owner: 'kestrel-co', name: 'billing', defaultBranch: 'trunk' },
      kev: 1,
      maxEpss: 0.42,
      deployments: [{ name: 'billing-api', reach: 'internal' }],
      activeFixRun: null,
    })
    expect(repos[0]).toMatchObject({
      exposed: { critical: 2, high: 1, total: 3 },
      deployments: [{ name: 'storefront-web', reach: 'public' }],
    })
    expect(out).toMatchObject({ total: 4, offset: 0, nextOffset: null })
  })

  it('filters by exposure, severity and ecosystem, and pages', async () => {
    const { client } = await setup()
    const exposed = await callTool(client, 'list_repos', { exposedOnly: true })
    expect((exposed.repos as RepoItem[]).map((r) => r.repo.fullName)).toEqual([
      'kestrel-co/storefront',
    ])
    const cargo = await callTool(client, 'list_repos', { ecosystem: 'cargo' })
    expect((cargo.repos as RepoItem[]).map((r) => r.repo.fullName)).toEqual(['kestrel-co/ledger'])
    const critical = await callTool(client, 'list_repos', { minSeverity: 'critical' })
    expect((critical.repos as RepoItem[]).map((r) => r.repo.fullName)).toEqual([
      'kestrel-co/storefront',
      'kestrel-co/ledger',
    ])
    const page = await callTool(client, 'list_repos', { limit: 1, offset: 1 })
    expect(page).toMatchObject({ total: 3, limit: 1, offset: 1, nextOffset: 2 })
    expect(await toolError(client, 'list_repos', { limit: 1000 })).toMatch(/limit/i)
  })
})

describe('repo_findings tool', () => {
  it('lists a repo by name, most urgent first, with each package and its plan target', async () => {
    const { client, api, world } = await setup()
    await planScan(api.repos, [world.storefront])
    const out = await callTool(client, 'repo_findings', { repo: 'kestrel-co/storefront' })
    const findings = out.findings as Record<string, unknown>[]
    expect(out.repo).toMatchObject({ id: world.storefront.id, fullName: 'kestrel-co/storefront' })
    expect(out.total).toBe(6)
    expect(findings[0]).toMatchObject({
      severity: 'critical',
      exposed: true,
      package: { ecosystem: 'npm' },
      state: 'open',
    })
    const http = (out.packages as Record<string, unknown>[]).find((p) => p.name === 'kestrel-http')
    expect(http).toMatchObject({
      ecosystem: 'npm',
      findings: 3,
      exposed: true,
      worstSeverity: 'critical',
      fixAvailable: true,
      planTarget: { to: '2.1.0' },
    })
    const pad = (out.packages as Record<string, unknown>[]).find((p) => p.name === 'pad-ng')
    expect(pad).toMatchObject({ fixAvailable: false, planTarget: null })
    const padFinding = findings.find((f) => (f.package as { name: string }).name === 'pad-ng')
    expect(padFinding).toMatchObject({ noFix: true, fixedVersion: null, planBlocker: 'no_patch' })
  })

  it('takes a repo id, filters dev and exposed findings, and pages', async () => {
    const { client, world } = await setup()
    const all = await callTool(client, 'repo_findings', { repoId: world.storefront.id })
    const noDev = await callTool(client, 'repo_findings', {
      repoId: world.storefront.id,
      includeDev: false,
    })
    expect(noDev.total).toBe((all.total as number) - 1)
    const exposed = await callTool(client, 'repo_findings', {
      repoId: world.storefront.id,
      exposedOnly: true,
      limit: 2,
    })
    expect(exposed).toMatchObject({ total: 3, limit: 2, nextOffset: 2 })
    expect((exposed.findings as unknown[]).length).toBe(2)
    // Packages fold every matching finding, not only the page.
    expect((exposed.packages as unknown[]).length).toBe(2)
  })

  it('says what to do when the repo is missing or unknown', async () => {
    const { client } = await setup()
    expect(await toolError(client, 'repo_findings', {})).toMatch(/repoId or repo/)
    expect(await toolError(client, 'repo_findings', { repoId: 9999 })).toMatch(/list_repos/)
    expect(await toolError(client, 'repo_findings', { repo: 'kestrel-co/nothing' })).toMatch(
      /list_repos/,
    )
  })
})

describe('finding tool', () => {
  it('returns one finding with its advisory, dependency and plan steps', async () => {
    const { client, api, world } = await setup()
    await planScan(api.repos, [world.storefront])
    const id = world.findings.httpCriticalStorefront.id
    const out = await callTool(client, 'finding', { id })
    expect(out).toMatchObject({
      id,
      kind: 'advisory',
      state: 'open',
      exposed: true,
      repo: { fullName: 'kestrel-co/storefront' },
      advisory: { key: 'GHSA-http1-aaaa-0001', packageName: 'kestrel-http', severity: 'critical' },
      dependency: { scope: 'runtime' },
      kev: null,
      epss: null,
      latestFixRun: null,
    })
    const plan = out.fixPlan as { steps: { to: string; findingIds: number[] }[] }
    expect(plan.steps[0]).toMatchObject({ to: '2.1.0' })
    expect(plan.steps[0]!.findingIds).toContain(id)
    expect(Array.isArray(out.history)).toBe(true)
  })

  it('serves non actionable findings too, marked as such, and fails on an unknown id', async () => {
    const { client, world } = await setup()
    const snoozed = await callTool(client, 'finding', { id: world.findings.xmlSnoozed.id })
    expect(snoozed).toMatchObject({ state: 'snoozed', actionable: false, exposed: false })
    expect(await toolError(client, 'finding', { id: 99999 })).toMatch(/No finding/)
  })
})

describe('secrets', () => {
  it('never puts a token, secret or webhook URL in any tool result', async () => {
    const { api, world, client, token } = await setup()
    const githubToken = 'ghp_fictionalTOKEN0123456789abcdefghijkl'
    api.repos.sources.create({ kind: 'github', name: 'gh', token: githubToken })
    const discordUrl =
      'https://discord.com/api/webhooks/1234567890/SECRETfictionalTOKENabcdefghijklmnop0123'
    await api.call('POST', '/notifications/channels', {
      kind: 'discord',
      name: 'ops',
      url: discordUrl,
      minSeverity: 'high',
    })
    const webhook = await api.call('POST', '/settings/github-webhook/secret')
    const webhookSecret = (webhook.json as { secret: string }).secret
    await api.call('POST', '/settings/registry-credentials', {
      host: 'registry.example.dev',
      username: 'robot',
      secret: 'registry-secret-fictional-0001',
    })
    await planScan(api.repos, [world.storefront, world.ledger])

    const outputs = [
      await callTool(client, 'overview'),
      await callTool(client, 'list_repos', { limit: 100 }),
      ...(await Promise.all(
        [world.storefront, world.ledger, world.docs].map((r) =>
          callTool(client, 'repo_findings', { repoId: r.id, limit: 200 }),
        ),
      )),
      ...(await Promise.all(
        Object.values(world.findings).map((f) => callTool(client, 'finding', { id: f.id })),
      )),
    ]
    const text = JSON.stringify(outputs)
    for (const secret of [
      token,
      MCP_TOKEN_PREFIX,
      githubToken,
      'coolify-token-fictional-0001',
      'SECRETfictionalTOKEN',
      webhookSecret,
      'registry-secret-fictional-0001',
    ]) {
      expect(text).not.toContain(secret)
    }
  })
})

describe('list caps', () => {
  it('caps the packages and deployments of a big repo and says what was cut', async () => {
    const api = createTestApi()
    const source = api.repos.sources.create({
      kind: 'coolify',
      name: 'big',
      baseUrl: 'https://coolify.example.dev',
      token: 'coolify-token-fictional-0002',
    })
    const repo = api.repos.repos.upsert({
      owner: 'kestrel-co',
      name: 'monolith',
      defaultBranch: 'main',
    })
    const apps = Array.from({ length: 55 }, (_, i) =>
      api.repos.deployments.upsert(
        {
          sourceId: source.id,
          externalId: `app-${i}`,
          kind: 'application',
          name: `monolith-${i}`,
          domains: [],
          reach: 'internal',
          status: 'running:healthy',
          repoId: repo.id,
        },
        T0,
      ),
    )
    for (let i = 0; i < 205; i++) {
      const advisory = api.repos.advisories.upsert({
        advisoryKey: `GHSA-cap${String(i).padStart(3, '0')}-aaaa-0001`,
        cveIds: [],
        ecosystem: 'npm',
        packageName: `pkg-${i}`,
        severity: 'low',
        firstPatchedVersion: '2.0.0',
      })
      api.repos.findings.observe(
        {
          kind: 'advisory',
          image: true,
          advisoryId: advisory.id,
          deploymentId: apps[0]!.id,
          repoId: repo.id,
          installedVersion: '1.0.0',
          evidence: {
            imageScan: 'coolify',
            imageRefs: ['registry.example.dev/monolith:1'],
            scannedAt: null,
            kev: false,
            epss: null,
            risk: null,
            fixState: 'fixed',
            packageType: 'npm',
            ownerUuids: [],
          },
        },
        T0,
      )
    }
    const client = await connectClient(api, await enableMcp(api))
    const out = await callTool(client, 'repo_findings', { repoId: repo.id, limit: 10 })
    expect(out.total).toBe(205)
    expect(out.packages).toHaveLength(200)
    expect(out.deployments).toHaveLength(50)
    expect(out.truncated).toEqual({ packages: 205, deployments: 55 })
    // A list under its cap carries no truncated.
    const first = (out.findings as Record<string, unknown>[])[0]
    expect(first).not.toHaveProperty('truncated')
  })
})
