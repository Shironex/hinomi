import { lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { FixDispatchStep } from '@hinomi/shared'
import type { Command } from '../exec.js'
import { isJsonObject, parseJsonFile } from '../json-file.js'
import { choosePhp } from '../php-version.js'
import { PACKAGIST_API } from '../registry.js'
import { repoJoin, type RepoFs } from '../repo-fs.js'
import type { Applier, EditOutcome, ProjectContext } from './types.js'

// Composer with composer.lock. A step is a lockfile_update: one `composer update` with the
// partial update syntax `<vendor/package>:<to>` for every step, `--minimal-changes` so other
// packages stay where they are, and `--no-install`, so no package is downloaded or installed
// and, with `config.bump-after-update` refused (configProblem), only composer.lock is written.
// `--no-scripts` keeps the root composer.json scripts (and
// every package script) from running and `--no-plugins` keeps plugins from loading, so no
// package code runs. composer.json is not edited: a root requirement whose range excludes
// `to` makes the update fail, and the step is reported as install_failed. A composer.json
// with a repository composer reads through git, hg, svn and the like, or from a folder or
// archives of the repo's choosing, is refused before composer runs (repositoryProblem).

/** Flags of every composer command the runner starts (install has no `--no-audit`). */
export const COMPOSER_SAFE_FLAGS = [
  '--no-scripts',
  '--no-plugins',
  '--no-interaction',
  '--no-progress',
  // PHP extensions only matter at run time; the runner's PHP lacking one must not block a
  // lockfile update. The php version itself is still checked.
  '--ignore-platform-req=ext-*',
] as const

/**
 * Environment of every composer command: no audit (update audits by default and would call
 * out to Packagist's advisories), and the vendor and bin folders where composer puts them by
 * default, so a composer.json `config.vendor-dir` cannot send the install outside the checkout.
 */
export const COMPOSER_ENV: Readonly<Record<string, string>> = {
  COMPOSER_NO_AUDIT: '1',
  COMPOSER_VENDOR_DIR: 'vendor',
  COMPOSER_BIN_DIR: 'vendor/bin',
}

/**
 * Folders composer writes to or cleans, each set through its environment variable, which wins
 * over composer.json `config`: the cache and its three parts (composer's cache garbage
 * collection deletes old files under `cache-files-dir`, so a repo pointing it elsewhere would
 * have composer delete files there), the data folder and COMPOSER_HOME (global config and
 * auth; composer already ignores a `home` set in composer.json). All live in one folder of this
 * runner process, outside every checkout.
 */
let runnerDirs: { base: string; dirs: Readonly<Record<string, string>> } | null = null

function composerDirs(): Readonly<Record<string, string>> {
  if (runnerDirs) return runnerDirs.dirs
  const base = mkdtempSync(join(tmpdir(), 'hinomi-composer-'))
  const dirs = {
    COMPOSER_HOME: join(base, 'home'),
    COMPOSER_DATA_DIR: join(base, 'data'),
    COMPOSER_CACHE_DIR: join(base, 'cache'),
    COMPOSER_CACHE_FILES_DIR: join(base, 'cache', 'files'),
    COMPOSER_CACHE_REPO_DIR: join(base, 'cache', 'repo'),
    COMPOSER_CACHE_VCS_DIR: join(base, 'cache', 'vcs'),
  }
  for (const dir of Object.values(dirs)) mkdirSync(dir, { recursive: true })
  runnerDirs = { base, dirs }
  return dirs
}

/**
 * Removes the folder composerDirs created (cache, data, home), when there is one: the step is
 * over, and with it every composer process. Only the exact path this process made is removed,
 * and the next composer command makes a new one.
 */
export function removeComposerDirs(): void {
  if (!runnerDirs) return
  const { base } = runnerDirs
  runnerDirs = null
  try {
    rmSync(base, { recursive: true, force: true, maxRetries: 3 })
  } catch {
    // Best effort: a folder left in the runner's temp dir must not fail a finished step.
  }
}

/**
 * Path settings of composer.json `config` that no environment variable overrides. Composer
 * only uses `archive-dir` for `composer archive`, which the runner never runs, but a step is
 * refused rather than trusting that every command composer runs ignores it.
 */
const UNOVERRIDABLE_PATH_KEYS = ['archive-dir'] as const

const BUMP_KEY = 'bump-after-update'

/** The root version when composer.json gives none: what composer guesses on a main branch. */
export const DEFAULT_ROOT_VERSION = 'dev-main'

const ROOT_VERSION = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,63}$/

/**
 * The version of the root package, for COMPOSER_ROOT_VERSION: composer.json's `version`, else
 * the first `dev-` branch of `extra.branch-alias` (so the alias applies as on that branch),
 * else DEFAULT_ROOT_VERSION. Without it composer guesses the version by running git, then hg,
 * fossil and svn in the project folder, where a committed bare repository or `.hg/hgrc` can
 * name commands they run. composer.lock does not record the root version; it only matters to a
 * package that requires the root package itself.
 */
export function rootVersionOf(composerJson: string | null): string {
  let data: unknown
  try {
    data = composerJson === null ? null : parseJsonFile(composerJson).data
  } catch {
    return DEFAULT_ROOT_VERSION
  }
  if (!isJsonObject(data)) return DEFAULT_ROOT_VERSION
  if (typeof data.version === 'string' && ROOT_VERSION.test(data.version.trim())) {
    return data.version.trim()
  }
  const extra = isJsonObject(data.extra) ? data.extra : null
  const aliases = extra && isJsonObject(extra['branch-alias']) ? extra['branch-alias'] : null
  const branch = Object.keys(aliases ?? {}).find(
    (key) => key.startsWith('dev-') && ROOT_VERSION.test(key),
  )
  return branch ?? DEFAULT_ROOT_VERSION
}

/** The project's composer.json read synchronously, null when it cannot be read. */
function composerJsonOf(fs: RepoFs, root: string): string | null {
  try {
    return readFileSync(fs.absolute(repoJoin(root, 'composer.json')), 'utf8')
  } catch {
    return null
  }
}

/**
 * COMPOSER_ENV, the runner's own folders for everything composer writes outside the project
 * (composerDirs), and COMPOSER_ROOT_VERSION, so composer runs no version control tool to guess
 * the root version.
 */
export function composerEnv(rootVersion: string): Record<string, string> {
  return { ...COMPOSER_ENV, ...composerDirs(), COMPOSER_ROOT_VERSION: rootVersion }
}

/**
 * A composer command with composerEnv. Every composer process the runner starts is built here,
 * the version probe included, so none can run without the root version or the folders.
 */
export function composerCommand(
  args: readonly string[],
  rootVersion = DEFAULT_ROOT_VERSION,
): Command {
  return { file: 'composer', args: [...args], env: composerEnv(rootVersion) }
}

/**
 * Why composer.json's `config` sets something the runner cannot override, null when it does
 * not: a path no environment variable overrides, or `bump-after-update`. With it set (`true`,
 * `"dev"` or `"no-dev"`; composer bumps for anything but `false`) `composer update` also
 * rewrites composer.json and records the bumped content-hash in composer.lock. The patch carries
 * no composer.json, so the published lock would not match the repo's. Composer reads it from
 * `config` only (no environment variable) and its `--bump-after-update` flag can only turn
 * bumping on, so the step is refused.
 */
export function configProblem(data: unknown): string | null {
  const config = isJsonObject(data) && isJsonObject(data.config) ? data.config : null
  if (config === null) return null
  const key = UNOVERRIDABLE_PATH_KEYS.find((name) => Object.hasOwn(config, name))
  if (key) return `composer.json sets config.${key}, a path Hinomi cannot override`
  if (Object.hasOwn(config, BUMP_KEY) && config[BUMP_KEY] !== false) {
    return `composer.json sets config.${BUMP_KEY}, which would rewrite composer.json and make the lock not match it; Hinomi cannot turn it off`
  }
  return null
}

/** How deep under vendor a committed symlink is looked for (vendor/<vendor>/<package>). */
const VENDOR_DEPTH = 2

/**
 * The first committed symlink composer install would write through: vendor or vendor/bin
 * themselves, or an entry under vendor down to a package folder. Null when there is none.
 */
export function vendorSymlink(fs: RepoFs, root: string): string | null {
  const isLink = (path: string) => {
    try {
      return lstatSync(fs.absolute(path)).isSymbolicLink()
    } catch {
      return false
    }
  }
  const vendor = repoJoin(root, COMPOSER_ENV.COMPOSER_VENDOR_DIR ?? 'vendor')
  const bin = repoJoin(root, COMPOSER_ENV.COMPOSER_BIN_DIR ?? 'vendor/bin')
  for (const path of [vendor, bin]) if (isLink(path)) return path
  let level = [vendor]
  for (let depth = 0; depth < VENDOR_DEPTH; depth++) {
    const next: string[] = []
    for (const dir of level) {
      let names: string[]
      try {
        names = readdirSync(fs.absolute(dir))
      } catch {
        continue
      }
      for (const name of names) {
        const path = repoJoin(dir, name)
        if (isLink(path)) return path
        next.push(path)
      }
    }
    level = next
  }
  return null
}

/** composer.lock records packages from Packagist with this notification URL. */
const PACKAGIST_NOTIFY = 'https://packagist.org/downloads/'

export interface LockedComposerPackage {
  /** Lowercase `vendor/package`. */
  name: string
  /** Without a leading `v`, as Hinomi stores Packagist versions. */
  version: string
  fromPackagist: boolean
}

/** Every package of a composer.lock, `packages` and `packages-dev`. */
export function composerLockPackages(text: string): LockedComposerPackage[] {
  const { data } = parseJsonFile(text)
  if (!isJsonObject(data)) return []
  const out: LockedComposerPackage[] = []
  for (const key of ['packages', 'packages-dev']) {
    const list = data[key]
    if (!Array.isArray(list)) continue
    for (const pkg of list) {
      if (!isJsonObject(pkg) || typeof pkg.name !== 'string' || typeof pkg.version !== 'string') {
        continue
      }
      out.push({
        name: pkg.name.toLowerCase(),
        version: pkg.version.trim().replace(/^v(?=\d)/i, ''),
        fromPackagist: pkg['notification-url'] === PACKAGIST_NOTIFY,
      })
    }
  }
  return out
}

/**
 * Whether the project's composer.json leaves Packagist as the only repository. Any entry under
 * `repositories` (a vcs, path, package or composer repository, or Packagist turned off) can
 * serve the package instead, whatever the lockfile recorded before.
 */
export async function onlyPackagist(ctx: ProjectContext): Promise<boolean> {
  const text = await ctx.fs.read(repoJoin(ctx.root, 'composer.json'))
  if (text === null) return false
  try {
    const { data } = parseJsonFile(text)
    if (!isJsonObject(data)) return false
    const repositories = data.repositories
    if (repositories === undefined) return true
    if (Array.isArray(repositories)) return repositories.length === 0
    return isJsonObject(repositories) && Object.keys(repositories).length === 0
  } catch {
    return false
  }
}

async function lockedPackages(ctx: ProjectContext, name: string): Promise<LockedComposerPackage[]> {
  const text = await ctx.fs.read(ctx.lockfile)
  if (text === null) return []
  try {
    const wanted = name.toLowerCase()
    return composerLockPackages(text).filter((pkg) => pkg.name === wanted)
  } catch {
    return []
  }
}

/** The single `composer update` for the steps of one attempt, null when there is none. */
export function composerUpdateCommand(
  steps: readonly FixDispatchStep[],
  rootVersion = DEFAULT_ROOT_VERSION,
): Command | null {
  const targets = steps.flatMap(({ apply }) =>
    apply.type === 'lockfile_update' ? [`${apply.packageName}:${apply.to}`] : [],
  )
  if (targets.length === 0) return null
  return composerCommand(
    [
      'update',
      ...targets,
      '--no-install',
      '--minimal-changes',
      '--no-audit',
      ...COMPOSER_SAFE_FLAGS,
    ],
    rootVersion,
  )
}

/**
 * Repository types composer reads without a version control tool: a composer repository
 * (packages.json over HTTP or from a file) and inline package definitions. Every other type
 * runs git, hg, svn, fossil or perforce, or reads a folder or archives the repo names (`vcs`,
 * `git`, `github`, `gitlab`, `bitbucket`, `git-bitbucket`, `hg`, `svn`, `fossil`, `perforce`,
 * `path`, `artifact`): a vcs or path repository pointing inside the checkout would have composer
 * run git in a folder the repo chose, where a committed bare repository's config can name
 * commands git runs.
 */
const READ_ONLY_REPOSITORY_TYPES = new Set(['composer', 'package'])

/** Keys that turn Packagist off rather than add a repository: `{ "packagist.org": false }`. */
const PACKAGIST_KEYS = new Set(['packagist', 'packagist.org'])

/** Why composer.json's repositories could make composer run a VCS tool, null when they cannot. */
export function repositoryProblem(data: unknown): string | null {
  if (!isJsonObject(data) || data.repositories === undefined) return null
  const { repositories } = data
  const entries: [string | null, unknown][] = Array.isArray(repositories)
    ? repositories.map((entry) => [null, entry])
    : isJsonObject(repositories)
      ? Object.entries(repositories)
      : [[null, repositories]]
  for (const [key, entry] of entries) {
    if (key !== null && PACKAGIST_KEYS.has(key) && entry === false) continue
    if (isJsonObject(entry)) {
      const keys = Object.keys(entry)
      if (keys.length === 1 && PACKAGIST_KEYS.has(keys[0] ?? '') && entry[keys[0] ?? ''] === false)
        continue
      const type = typeof entry.type === 'string' ? entry.type.toLowerCase() : null
      if (type !== null && READ_ONLY_REPOSITORY_TYPES.has(type)) continue
      return `composer.json declares a ${type ?? 'untyped'} repository, which composer reads with a version control tool or from a folder the repo chooses`
    }
    return 'composer.json declares a repository Hinomi cannot read'
  }
  return null
}

async function checkStep(ctx: ProjectContext, step: FixDispatchStep): Promise<EditOutcome> {
  const { apply } = step
  if (apply.type !== 'lockfile_update' || apply.tool !== 'composer') {
    return {
      status: 'failed',
      reason: 'edit_failed',
      detail: `${apply.type} is not a composer update`,
    }
  }
  // Refused before composer runs, so neither the update nor the full install starts.
  const text = await ctx.fs.read(repoJoin(ctx.root, 'composer.json'))
  let data: unknown = null
  try {
    data = text === null ? null : parseJsonFile(text).data
  } catch {
    // composer reports an unreadable composer.json itself, before it reads any repository.
  }
  const problem = repositoryProblem(data) ?? configProblem(data) ?? choosePhp(text).problem
  if (problem) {
    return {
      status: 'skipped',
      reason: 'manual_specifier',
      detail: `Not updated by Hinomi: ${problem}`.slice(0, 500),
    }
  }
  return { status: 'edited', files: [] }
}

export const composerApplier: Applier = {
  packageManager: 'composer',
  lockfiles: ['composer.lock'],
  // A getter, so the probe gets composerEnv like every other composer process: without
  // COMPOSER_ROOT_VERSION even `composer --version` guesses the root version with git in the
  // project folder.
  get versionCommand() {
    return composerCommand(['--version', '--no-plugins', '--no-interaction'])
  },
  // It also prints the PHP version and a hint about `composer diagnose`.
  versionLine: (lines) => lines.find((line) => line.startsWith('Composer version')),

  async resolvedVersions(ctx, name) {
    return [...new Set((await lockedPackages(ctx, name)).map((pkg) => pkg.version))]
  },

  // Hinomi's floor applies; a cooldown the repo sets in composer.json is enforced by composer
  // itself during the update and the runner never turns it off.
  releaseAgeGate: () => Promise.resolve(null),

  async publishedAt(ctx, name, version) {
    const locked = await lockedPackages(ctx, name)
    // A package from another repository has no Packagist publish time to trust.
    if (locked.length === 0 || !locked.every((pkg) => pkg.fromPackagist)) return null
    // Where the update would fetch it from now, not only where it came from before.
    if (!(await onlyPackagist(ctx))) return null
    return ctx.publishTimes.publishedAt(name.toLowerCase(), version, PACKAGIST_API)
  },

  applyStep: checkStep,

  // The lock step writes composer.lock alone once config.bump-after-update is refused; a
  // composer.json that changed under it anyway would leave the published lock not matching it.
  untouchedByLockfileInstall: (ctx) => [repoJoin(ctx.root, 'composer.json')],

  lockfileInstall(ctx, { steps }) {
    return composerUpdateCommand(steps, rootVersionOf(composerJsonOf(ctx.fs, ctx.root))) ?? []
  },

  // Downloads and installs the locked packages without running any script or plugin, and not
  // through a committed symlink that would send the files outside the checkout.
  fullInstall(ctx) {
    const link = vendorSymlink(ctx.fs, ctx.root)
    if (link) {
      return { refused: `${link} is a symlink, so composer install could write outside the repo` }
    }
    return composerCommand(
      ['install', ...COMPOSER_SAFE_FLAGS],
      rootVersionOf(composerJsonOf(ctx.fs, ctx.root)),
    )
  },

  checks: () => Promise.resolve([]),
}
