import {
  imageScanEvidenceSchema,
  type DependencyRelationship,
  type FixPlanStep,
  type FixPlanUnfixed,
  type Severity,
} from '@hinomi/shared'
import {
  allSourceHealth,
  latestPlans,
  scanStatus,
  tierOf,
  toFindingEvent,
  toFindingGuard,
} from '../api/index.js'
import type { DeploymentRow, FixPlanRow, FixRunRow, RepoRow } from '../db/schema.js'
import type { Repositories } from '../repository/index.js'
import { isDeferred, isExposed, listRankedFindings, type RankedFinding } from '../scan/index.js'
import type { Scheduler } from '../scheduler/index.js'

// What the MCP tools answer, built from the same ranked findings, plans and source health the
// JSON API serves. Read only: nothing here writes, scans or dispatches. Nothing secret is ever
// copied: sources give their health only, never a token, URL credential or webhook address.

export interface McpToolDeps {
  repositories: Repositories
  scheduler: Pick<Scheduler, 'progress' | 'nextScanAt'>
  now: () => Date
}

export const SEVERITIES = ['critical', 'high', 'moderate', 'low'] as const satisfies Severity[]
const SEVERITY_WEIGHT: Record<Severity, number> = { critical: 4, high: 3, moderate: 2, low: 1 }

/** Longest advisory description a tool returns; the advisory URL has the rest. */
const MAX_DESCRIPTION = 4000
/** History events the finding tool returns, the newest ones. */
const MAX_HISTORY = 20
/**
 * Longest lists a tool returns inside one result. A list over its cap is cut, and the object
 * that holds it gets `truncated`: the cut field names with their full lengths. Objects with
 * nothing cut have no `truncated`, so it is only there when it matters.
 */
const MAX_DEPLOYMENTS = 50
const MAX_PACKAGES = 200
const MAX_SOURCES = 50
/** Lists of one finding or package: advisories, lockfiles, versions, the dependency path. */
const MAX_ITEMS = 50

/** Field name to full length, for the lists cut in one object. */
type Cut = Record<string, number>

function cap<T>(list: readonly T[], max: number, name: string, cut: Cut): T[] {
  if (list.length <= max) return [...list]
  cut[name] = list.length
  return list.slice(0, max)
}

function withCut<T extends object>(value: T, cut: Cut): T & { truncated?: Cut } {
  return Object.keys(cut).length > 0 ? { ...value, truncated: cut } : value
}

/** Every array at the top of an evidence object, capped; the cut ones go in `cut` as `prefix.key`. */
function capArrays<T extends object>(value: T, prefix: string, cut: Cut): T {
  const out: Record<string, unknown> = {}
  for (const [key, field] of Object.entries(value)) {
    out[key] = Array.isArray(field) ? cap(field, MAX_ITEMS, `${prefix}.${key}`, cut) : field
  }
  return out as T
}

const iso = (date: Date | null) => (date ? date.toISOString() : null)

/**
 * An advisory finding an agent can act on: not fixed, not dismissed upstream, not already
 * patched in the lockfile, and not snoozed or accepted while that decision is in force.
 */
export function isActionable(r: RankedFinding, now: Date): boolean {
  return (
    r.kind === 'advisory' &&
    r.advisory !== null &&
    r.state !== 'fixed' &&
    r.state !== 'dismissed_upstream' &&
    !r.patchedInLockfile &&
    !isDeferred(r, now)
  )
}

/** Actionable, and critical or high at runtime on a public deployment. */
export function isExposedNow(r: RankedFinding, now: Date): boolean {
  return isActionable(r, now) && isExposed(r)
}

function atLeast(r: RankedFinding, min: Severity): boolean {
  return SEVERITY_WEIGHT[r.factors.severity] >= SEVERITY_WEIGHT[min]
}

/** KEV and EPSS, known only for image scan findings (Coolify reports them). */
function exploitOf(r: RankedFinding): { kev: boolean | null; epss: number | null } {
  const evidence = imageScanEvidenceSchema.safeParse(r.finding.evidence)
  return evidence.success
    ? { kev: evidence.data.kev, epss: evidence.data.epss }
    : { kev: null, epss: null }
}

function emptyCounts() {
  return { critical: 0, high: 0, moderate: 0, low: 0, total: 0 }
}
type Counts = ReturnType<typeof emptyCounts>

function count(findings: RankedFinding[]): Counts {
  const counts = emptyCounts()
  for (const f of findings) {
    counts[f.factors.severity]++
    counts.total++
  }
  return counts
}

function toDeployment(d: DeploymentRow) {
  return { id: d.id, name: d.name, kind: d.kind, reach: d.reach, status: d.status }
}

function toFixRun(run: FixRunRow) {
  return { id: run.id, state: run.state, branch: run.branch, prUrl: run.prUrl }
}

/** The plan entries (steps, or unfixed packages) that cover one finding. */
function planEntriesFor(plan: FixPlanRow | undefined, findingId: number) {
  const steps: FixPlanStep[] =
    plan?.plan.steps.filter((s) => s.findingIds.includes(findingId)) ?? []
  const unfixed: FixPlanUnfixed[] =
    plan?.plan.unfixed.filter((u) => u.findingIds.includes(findingId)) ?? []
  return { steps, unfixed }
}

/** Direct or transitive: from the repo's plan when it names the finding, else the lockfile path. */
function relationshipOf(r: RankedFinding, plan: FixPlanRow | undefined): DependencyRelationship {
  const { steps, unfixed } = planEntriesFor(plan, r.finding.id)
  const fromPlan = [...steps, ...unfixed].find((e) => e.relationship !== 'unknown')?.relationship
  if (fromPlan) return fromPlan
  const path = r.finding.dependencyPath
  if (path && path.length > 0) return path.length === 1 ? 'direct' : 'transitive'
  return 'unknown'
}

/** The repo as an agent maps it to a local checkout. */
function toRepo(repo: RepoRow) {
  return {
    id: repo.id,
    owner: repo.owner,
    name: repo.name,
    fullName: `${repo.owner}/${repo.name}`,
    defaultBranch: repo.defaultBranch,
    archived: repo.archived,
    lastScannedAt: iso(repo.lastScannedAt),
  }
}

// ---------------------------------------------------------------------------
// overview

export function overview(deps: McpToolDeps) {
  const { repositories } = deps
  const now = deps.now()
  const ranked = listRankedFindings(repositories)
  const actionable = ranked.filter((r) => isActionable(r, now))
  const exposed = actionable.filter(isExposed)
  const lastScan = repositories.scanRuns.latest()
  const reposWithExposed = new Set(exposed.flatMap((r) => (r.repo ? [r.repo.id] : [])))
  const cut: Cut = {}
  const sources = cap(allSourceHealth(repositories), MAX_SOURCES, 'sources', cut)
  return withCut(
    {
      exposed: { ...count(exposed), repos: reposWithExposed.size },
      actionable: count(actionable),
      withoutRepo: {
        /** Actionable advisories on a deployment Hinomi could not map to a repo (image scan). */
        actionable: actionable.filter((r) => r.repo === null).length,
        exposed: exposed.filter((r) => r.repo === null).length,
      },
      repos: repositories.repos.list().length,
      deployments: repositories.deployments.list().length,
      lastScan: lastScan
        ? {
            id: lastScan.id,
            status: lastScan.status,
            trigger: lastScan.trigger,
            startedAt: iso(lastScan.startedAt),
            finishedAt: iso(lastScan.finishedAt),
          }
        : null,
      scan: scanStatus(repositories, deps.scheduler),
      sources: sources.map((s) => ({
        kind: s.kind,
        name: s.name,
        status: s.status,
        lastOkAt: s.lastOkAt,
        lastErrorAt: s.lastErrorAt,
        lastError: s.lastError,
      })),
    },
    cut,
  )
}

// ---------------------------------------------------------------------------
// list_repos

export interface ListReposInput {
  minSeverity: Severity
  exposedOnly: boolean
  ecosystem?: string | undefined
  limit: number
  offset: number
}

interface RepoGroup {
  repo: RepoRow
  findings: RankedFinding[]
}

function groupByRepo(findings: RankedFinding[]): RepoGroup[] {
  const groups = new Map<number, RepoGroup>()
  for (const f of findings) {
    if (!f.repo) continue
    let group = groups.get(f.repo.id)
    if (!group) {
      group = { repo: f.repo, findings: [] }
      groups.set(f.repo.id, group)
    }
    group.findings.push(f)
  }
  return [...groups.values()]
}

function ecosystemMatches(r: RankedFinding, ecosystem: string | undefined): boolean {
  return ecosystem === undefined || r.advisory?.ecosystem.toLowerCase() === ecosystem.toLowerCase()
}

export function listRepos(deps: McpToolDeps, input: ListReposInput) {
  const { repositories } = deps
  const now = deps.now()
  const matching = listRankedFindings(repositories).filter(
    (r) =>
      isActionable(r, now) &&
      atLeast(r, input.minSeverity) &&
      ecosystemMatches(r, input.ecosystem) &&
      (!input.exposedOnly || isExposed(r)),
  )
  const plans = latestPlans(repositories)
  const active = new Map<number, FixRunRow>()
  for (const run of repositories.fixRuns.listActive()) {
    if (!active.has(run.repoId)) active.set(run.repoId, run)
  }

  const rows = groupByRepo(matching).map(({ repo, findings }) => {
    const exposed = findings.filter(isExposed)
    const exploit = findings.map(exploitOf)
    const kev = exploit.filter((e) => e.kev === true).length
    const epss = exploit.reduce<number | null>(
      (max, e) => (e.epss === null ? max : Math.max(max ?? 0, e.epss)),
      null,
    )
    const deployments = new Map<number, DeploymentRow>()
    for (const f of findings) for (const d of f.deployments) deployments.set(d.id, d)
    const plan = plans.ref(repo.id)
    const run = active.get(repo.id)
    const cut: Cut = {}
    const shown = cap([...deployments.values()], MAX_DEPLOYMENTS, 'deployments', cut)
    return {
      sort: { exposed: count(exposed), open: count(findings), kev, epss },
      item: withCut(
        {
          repo: toRepo(repo),
          exposed: count(exposed),
          findings: count(findings),
          kev,
          maxEpss: epss,
          ecosystems: [...new Set(findings.map((f) => f.advisory!.ecosystem))].sort(),
          packageCount: new Set(
            findings.map((f) => `${f.advisory!.ecosystem}:${f.advisory!.packageName}`),
          ).size,
          deployments: shown.map(toDeployment),
          fixPlan: plan
            ? {
                scanRunId: plan.scanRunId,
                createdAt: plan.createdAt,
                safeSteps: plan.summary.steps.safe,
                riskySteps: plan.summary.steps.risky,
                findingsCleared: plan.summary.findings.cleared,
                packagesWithoutFix: plan.summary.unfixed,
              }
            : null,
          activeFixRun: run ? toFixRun(run) : null,
        },
        cut,
      ),
    }
  })

  rows.sort(
    (a, b) =>
      b.sort.exposed.critical - a.sort.exposed.critical ||
      b.sort.exposed.high - a.sort.exposed.high ||
      b.sort.kev - a.sort.kev ||
      (b.sort.epss ?? -1) - (a.sort.epss ?? -1) ||
      b.sort.open.critical - a.sort.open.critical ||
      b.sort.open.high - a.sort.open.high ||
      b.sort.open.moderate - a.sort.open.moderate ||
      b.sort.open.low - a.sort.open.low ||
      a.item.repo.fullName.localeCompare(b.item.repo.fullName),
  )
  const page = rows.slice(input.offset, input.offset + input.limit).map((r) => r.item)
  const end = input.offset + page.length
  return {
    total: rows.length,
    offset: input.offset,
    limit: input.limit,
    nextOffset: end < rows.length ? end : null,
    repos: page,
  }
}

// ---------------------------------------------------------------------------
// repo_findings

export interface RepoFindingsInput {
  repoId?: number | undefined
  repo?: string | undefined
  minSeverity: Severity
  exposedOnly: boolean
  includeDev: boolean
  limit: number
  offset: number
}

export class McpToolError extends Error {}

function findRepo(repositories: Repositories, input: RepoFindingsInput): RepoRow {
  if (input.repoId !== undefined) {
    const repo = repositories.repos.get(input.repoId)
    if (!repo) throw new McpToolError(`No repo with id ${input.repoId}. Call list_repos for ids.`)
    return repo
  }
  const [owner = '', name = ''] = (input.repo ?? '').split('/')
  const repo = repositories.repos.getByName(owner, name)
  if (!repo) throw new McpToolError(`No repo named ${input.repo}. Call list_repos for names.`)
  return repo
}

function toFindingItem(r: RankedFinding, plan: FixPlanRow | undefined) {
  const advisory = r.advisory!
  const { steps, unfixed } = planEntriesFor(plan, r.finding.id)
  const step = steps[0]
  return {
    id: r.finding.id,
    advisory: {
      key: advisory.advisoryKey,
      ghsaId: advisory.ghsaId,
      cveIds: advisory.cveIds,
      summary: advisory.summary,
      url: advisory.url,
    },
    severity: r.factors.severity,
    cvssScore: advisory.cvssScore,
    ...exploitOf(r),
    exposed: isExposed(r),
    tier: tierOf(r),
    package: { ecosystem: advisory.ecosystem, name: advisory.packageName },
    installedVersion: r.finding.installedVersion,
    fixedVersion: advisory.firstPatchedVersion,
    noFix: advisory.firstPatchedVersion === null,
    /** The version the repo's latest fix plan moves the package to; null when it has none. */
    planTarget: step
      ? { to: step.to, level: step.level, risk: step.risk, lockfile: step.lockfile }
      : null,
    /** The plan found no version that clears it. */
    planBlocker: unfixed[0]?.blocker ?? null,
    lockfiles: r.finding.manifestPaths,
    relationship: relationshipOf(r, plan),
    dependencyPath: r.finding.dependencyPath ?? null,
    scope: r.finding.scope,
    deployments: r.deployments.map((d) => d.name),
    state: r.state,
  }
}

/** Every matching finding of one package, folded into the bump an agent makes. */
function toPackages(items: ReturnType<typeof toFindingItem>[]) {
  const byPackage = new Map<string, ReturnType<typeof toFindingItem>[]>()
  for (const item of items) {
    const key = `${item.package.ecosystem}:${item.package.name}`
    byPackage.set(key, [...(byPackage.get(key) ?? []), item])
  }
  return [...byPackage.values()].map((group) => {
    const first = group[0]!
    const fixed = group.map((g) => g.fixedVersion)
    const cut: Cut = {}
    return withCut(
      {
        ecosystem: first.package.ecosystem,
        name: first.package.name,
        installed: cap(
          [...new Set(group.flatMap((g) => (g.installedVersion ? [g.installedVersion] : [])))],
          MAX_ITEMS,
          'installed',
          cut,
        ),
        worstSeverity: group
          .map((g) => g.severity)
          .sort((a, b) => SEVERITY_WEIGHT[b] - SEVERITY_WEIGHT[a])[0]!,
        exposed: group.some((g) => g.exposed),
        findings: group.length,
        advisories: cap(
          group.map((g) => g.advisory.key),
          MAX_ITEMS,
          'advisories',
          cut,
        ),
        /** Every advisory has a first patched version. */
        fixAvailable: fixed.every((v) => v !== null),
        planTarget: group.find((g) => g.planTarget !== null)?.planTarget ?? null,
        lockfiles: cap(
          [...new Set(group.flatMap((g) => g.lockfiles))],
          MAX_ITEMS,
          'lockfiles',
          cut,
        ),
        relationship: group.find((g) => g.relationship !== 'unknown')?.relationship ?? 'unknown',
      },
      cut,
    )
  })
}

/** One finding item as a tool returns it, its lists capped. */
function cappedItem(item: ReturnType<typeof toFindingItem>) {
  const cut: Cut = {}
  return withCut(
    {
      ...item,
      lockfiles: cap(item.lockfiles, MAX_ITEMS, 'lockfiles', cut),
      dependencyPath:
        item.dependencyPath && cap(item.dependencyPath, MAX_ITEMS, 'dependencyPath', cut),
      deployments: cap(item.deployments, MAX_DEPLOYMENTS, 'deployments', cut),
    },
    cut,
  )
}

/** Most urgent first: exposed, then severity, then the exposure rank. */
function byUrgency(a: RankedFinding, b: RankedFinding): number {
  return (
    Number(isExposed(b)) - Number(isExposed(a)) ||
    SEVERITY_WEIGHT[b.factors.severity] - SEVERITY_WEIGHT[a.factors.severity] ||
    b.rank - a.rank ||
    a.finding.id - b.finding.id
  )
}

export function repoFindings(deps: McpToolDeps, input: RepoFindingsInput) {
  const { repositories } = deps
  const now = deps.now()
  const repo = findRepo(repositories, input)
  const plan = repositories.fixPlans.forRepo(repo.id)
  const matching = listRankedFindings(repositories)
    .filter(
      (r) =>
        r.repo?.id === repo.id &&
        isActionable(r, now) &&
        atLeast(r, input.minSeverity) &&
        (input.includeDev || r.finding.scope !== 'dev') &&
        (!input.exposedOnly || isExposed(r)),
    )
    .sort(byUrgency)
  const items = matching.map((r) => toFindingItem(r, plan))
  const page = items.slice(input.offset, input.offset + input.limit).map(cappedItem)
  const end = input.offset + page.length
  const cut: Cut = {}
  const deployments = cap(
    repositories.deployments
      .list()
      .filter((d) => repositories.deployments.effectiveRepoIds(d.id).includes(repo.id)),
    MAX_DEPLOYMENTS,
    'deployments',
    cut,
  )
  const packages = cap(toPackages(items), MAX_PACKAGES, 'packages', cut)
  return withCut(
    {
      repo: toRepo(repo),
      deployments: deployments.map(toDeployment),
      fixPlan: plan
        ? {
            scanRunId: plan.scanRunId,
            createdAt: plan.createdAt.toISOString(),
            summary: plan.plan.summary,
          }
        : null,
      total: items.length,
      offset: input.offset,
      limit: input.limit,
      nextOffset: end < items.length ? end : null,
      packages,
      findings: page,
    },
    cut,
  )
}

// ---------------------------------------------------------------------------
// finding

export function finding(deps: McpToolDeps, id: number) {
  const { repositories } = deps
  const now = deps.now()
  const r = listRankedFindings(repositories).find((f) => f.finding.id === id)
  if (!r) throw new McpToolError(`No finding with id ${id}.`)
  const { advisory } = r
  const plan = r.repo ? repositories.fixPlans.forRepo(r.repo.id) : undefined
  const entries = planEntriesFor(plan, id)
  const image = imageScanEvidenceSchema.safeParse(r.finding.evidence)
  const runs = r.repo ? repositories.fixRuns.listByRepo(r.repo.id, { limit: 1 }) : []
  const cut: Cut = {}
  const events = repositories.findings.listEvents(id).map(toFindingEvent)
  if (events.length > MAX_HISTORY) cut.history = events.length
  const history = events.slice(-MAX_HISTORY)
  const guard = toFindingGuard(r)
  return withCut(
    {
      id: r.finding.id,
      kind: r.kind,
      state: r.state,
      stateReason: r.finding.stateReason,
      stateUntil: iso(r.finding.stateUntil),
      deferred: isDeferred(r, now),
      actionable: isActionable(r, now),
      exposed: isActionable(r, now) && isExposed(r),
      tier: tierOf(r),
      factors: r.factors,
      rank: r.rank,
      repo: r.repo ? toRepo(r.repo) : null,
      deployments: cap(r.deployments, MAX_DEPLOYMENTS, 'deployments', cut).map(toDeployment),
      advisory: advisory
        ? {
            key: advisory.advisoryKey,
            ghsaId: advisory.ghsaId,
            cveIds: cap(advisory.cveIds, MAX_ITEMS, 'advisory.cveIds', cut),
            aliases: cap(advisory.aliases, MAX_ITEMS, 'advisory.aliases', cut),
            ecosystem: advisory.ecosystem,
            packageName: advisory.packageName,
            severity: advisory.severity,
            cvssScore: advisory.cvssScore,
            cvssVector: advisory.cvssVector,
            summary: advisory.summary,
            description:
              advisory.description && advisory.description.length > MAX_DESCRIPTION
                ? `${advisory.description.slice(0, MAX_DESCRIPTION)}...`
                : advisory.description,
            url: advisory.url,
            vulnerableRanges: cap(
              advisory.vulnerableRanges,
              MAX_ITEMS,
              'advisory.vulnerableRanges',
              cut,
            ),
            firstPatchedVersion: advisory.firstPatchedVersion,
            publishedAt: iso(advisory.publishedAt),
            withdrawnAt: iso(advisory.withdrawnAt),
          }
        : null,
      ...exploitOf(r),
      installedVersion: r.finding.installedVersion,
      dependency: {
        scope: r.finding.scope,
        relationship: relationshipOf(r, plan),
        lockfiles: cap(r.finding.manifestPaths, MAX_ITEMS, 'dependency.lockfiles', cut),
        path: r.finding.dependencyPath
          ? cap(r.finding.dependencyPath, MAX_ITEMS, 'dependency.path', cut)
          : null,
      },
      reportedBy: r.finding.reportedBy,
      patchedInLockfile: r.patchedInLockfile,
      blindSpotType: r.finding.blindSpotType,
      guard: guard && { ...guard, evidence: capArrays(guard.evidence, 'guard.evidence', cut) },
      imageScan: image.success ? image.data : null,
      fixPlan: plan
        ? {
            scanRunId: plan.scanRunId,
            createdAt: plan.createdAt.toISOString(),
            steps: cap(entries.steps, MAX_ITEMS, 'fixPlan.steps', cut),
            unfixed: cap(entries.unfixed, MAX_ITEMS, 'fixPlan.unfixed', cut),
          }
        : null,
      latestFixRun: runs[0] ? toFixRun(runs[0]) : null,
      firstSeenAt: iso(r.finding.firstSeenAt),
      lastSeenAt: iso(r.finding.lastSeenAt),
      fixedAt: iso(r.finding.fixedAt),
      history,
    },
    cut,
  )
}
