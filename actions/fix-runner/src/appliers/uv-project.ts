import { readdirSync, realpathSync, statSync } from 'node:fs'
import { isAbsolute, posix, relative } from 'node:path'
import { FixRunnerError } from '../errors.js'
import { repoDirname, repoJoin, type RepoFs } from '../repo-fs.js'
import { isTomlTable, tomlDocument, type TomlTable, type TomlValue } from '../toml.js'

// What a uv project is made of, and whether `uv lock --no-build` can lock it without running
// any of its code. `--no-build` only stops uv from building packages it downloads: the project
// itself, its workspace members and its path (or editable) sources are still asked for their
// metadata, and when that metadata is not static uv runs their PEP 517 backend for it (an
// in-tree backend-path, or hatchling from PyPI with a hatch_build.py hook). So every one of
// those pyproject.toml files must carry a static [project] name and version and no `dynamic`
// fields, or Hinomi does not touch the lockfile. Git and URL sources, and direct URL
// requirements, would be built too, and are refused the same way.
//
// uv finds the workspace upward as well: from the project folder it looks for a parent
// pyproject.toml with [tool.uv.workspace] that lists the project as a member, and then locks
// the whole workspace, root included. So every pyproject.toml above the project, up to the
// repo root, is read too, and one with [tool.uv.workspace] is checked like the project's own
// root. Its settings, and those of any uv.toml on the way, are where uv takes its indexes from.
//
// Every file is read into nested tables (tomlDocument), so `[project]`, `project.name = ...`
// and `project = { ... }` are the same thing here, and a value of a shape Hinomi does not
// expect is refused rather than skipped.

/** One configuration file of the project, parsed. */
export interface UvProjectFile {
  /** Repo relative path of the pyproject.toml or uv.toml. */
  path: string
  doc: TomlTable
  /**
   * The file's uv settings: [tool.uv] of a pyproject.toml, the whole of a uv.toml. Empty when
   * it has none.
   */
  uv: TomlTable
  /**
   * `project`: uv reads its metadata (the root, a member, a path source). `config`: a
   * pyproject.toml above the project without a workspace, or a uv.toml, read for settings only.
   */
  role: 'project' | 'config'
}

export type UvProject = { ok: true; files: UvProjectFile[] } | { ok: false; problem: string }

/** Most configuration files followed before the project is given up on. */
const MAX_FILES = 200

/** A refusal with its reason, thrown inside this module and turned into `{ ok: false }`. */
function refuse(problem: string): never {
  throw new FixRunnerError(problem)
}

/** The strings of an array, or a refusal when it is anything else. */
function stringArray(value: TomlValue, what: string): string[] {
  if (!Array.isArray(value)) return refuse(`${what} is not a list`)
  return value.map((item) =>
    typeof item === 'string' ? item : refuse(`${what} is not a list of strings`),
  )
}

/** The table at `key`, an empty one when missing, a refusal when it is something else. */
function tableOf(table: TomlTable, key: string, what: string): TomlTable {
  const value = table.get(key)
  if (value === undefined) return new Map()
  return isTomlTable(value) ? value : refuse(`${what} is not a table`)
}

/** `name @ url`: a requirement uv fetches from a URL, which it would build. */
export function isDirectUrlRequirement(requirement: string): boolean {
  return /^\s*[A-Za-z0-9][A-Za-z0-9._-]*\s*(?:\[[^\]]*\])?\s*@/.test(requirement)
}

/** uv settings that hold lists of PEP 508 requirements. */
const UV_REQUIREMENT_SETTINGS = [
  'dev-dependencies',
  'override-dependencies',
  'constraint-dependencies',
  'build-constraint-dependencies',
]

/** The requirement strings of a file: its project tables (project files) and its uv settings. */
export function requirementsOf(file: UvProjectFile): string[] {
  const out: string[] = []
  for (const key of UV_REQUIREMENT_SETTINGS) {
    const value = file.uv.get(key)
    if (value !== undefined) out.push(...stringArray(value, `${file.path} ${key}`))
  }
  if (file.role !== 'project') return out
  const project = file.doc.get('project')
  if (isTomlTable(project)) {
    const deps = project.get('dependencies')
    if (deps !== undefined) out.push(...stringArray(deps, `${file.path} project.dependencies`))
    const optional = tableOf(project, 'optional-dependencies', `${file.path} optional-dependencies`)
    for (const [extra, list] of optional) {
      out.push(...stringArray(list, `${file.path} optional-dependencies.${extra}`))
    }
  }
  for (const [group, list] of tableOf(
    file.doc,
    'dependency-groups',
    `${file.path} dependency-groups`,
  )) {
    if (!Array.isArray(list)) refuse(`${file.path} dependency-groups.${group} is not a list`)
    for (const item of list) {
      if (typeof item === 'string') out.push(item)
      // `{ include-group = "name" }` names another group of the same table.
      else if (
        !isTomlTable(item) ||
        item.size !== 1 ||
        typeof item.get('include-group') !== 'string'
      ) {
        refuse(`${file.path} dependency-groups.${group} has an entry Hinomi cannot read`)
      }
    }
  }
  return out
}

/** Keys a [tool.uv.sources] entry may carry. */
const SOURCE_KEYS = new Set([
  'path',
  'editable',
  'package',
  'git',
  'url',
  'index',
  'workspace',
  'marker',
  'extra',
  'group',
  'branch',
  'tag',
  'rev',
  'subdirectory',
  'lfs',
])

export interface UvSource {
  /** The package as written. */
  name: string
  /** One table per source (a package may list several, each with a marker). */
  sources: TomlTable[]
}

/** The `sources` of a file's uv settings, a refusal for any entry of a shape Hinomi cannot read. */
export function sourcesOf(file: UvProjectFile): UvSource[] {
  const out: UvSource[] = []
  for (const [name, value] of tableOf(file.uv, 'sources', `${file.path} tool.uv.sources`)) {
    const list = Array.isArray(value) ? value : [value]
    const sources = list.map((source) => {
      if (!isTomlTable(source) || [...source.keys()].some((key) => !SOURCE_KEYS.has(key))) {
        return refuse(`${file.path} has a source for ${name} Hinomi cannot read`)
      }
      return source
    })
    out.push({ name, sources })
  }
  return out
}

/** Why a pyproject.toml's metadata would need its build backend, null when it is static. */
function dynamicProblem(file: UvProjectFile, virtualAllowed: boolean): string | null {
  const project = file.doc.get('project')
  if (project === undefined) {
    return virtualAllowed ? null : `${file.path} has no [project] table, so uv would build it`
  }
  if (!isTomlTable(project)) return `${file.path} has a project key Hinomi cannot read`
  const dynamic = project.get('dynamic')
  if (dynamic !== undefined && !(Array.isArray(dynamic) && dynamic.length === 0)) {
    return `${file.path} declares dynamic metadata, which uv gets by running its build backend`
  }
  for (const name of ['name', 'version']) {
    if (typeof project.get(name) !== 'string') {
      return `${file.path} has no static project ${name}, which uv gets by running its build backend`
    }
  }
  return null
}

/** Whether `dir` is a directory, following a symlink, which must stay inside the checkout. */
function memberDirectory(fs: RepoFs, dir: string): boolean {
  const full = fs.absolute(dir)
  let real: string
  try {
    if (!statSync(full).isDirectory()) return false
    real = realpathSync(full)
  } catch {
    return false
  }
  const rel = relative(realpathSync(fs.root), real)
  if (rel.startsWith('..') || isAbsolute(rel)) {
    refuse(`${dir} is a symlink that leaves the repo, and uv would follow it`)
  }
  return true
}

/**
 * Directories of the repo matching one workspace glob, null for a pattern Hinomi will not
 * expand. Symlinked folders count, as uv follows them; one that leaves the repo is refused.
 */
function expandMembers(fs: RepoFs, root: string, pattern: string): string[] | null {
  if (!/^[A-Za-z0-9._*/-]+$/.test(pattern) || pattern.includes('**')) return null
  let dirs = [root]
  for (const segment of pattern.split('/').filter((part) => part !== '' && part !== '.')) {
    if (segment === '..') return null
    if (!segment.includes('*')) {
      dirs = dirs.map((dir) => repoJoin(dir, segment))
      continue
    }
    const match = new RegExp(`^${segment.replace(/[.]/g, '\\.').replace(/\*/g, '[^/]*')}$`)
    dirs = dirs.flatMap((dir) => {
      let names: string[]
      try {
        names = readdirSync(fs.absolute(dir))
      } catch {
        return []
      }
      return names
        .filter((name) => match.test(name))
        .map((name) => repoJoin(dir, name))
        .filter((member) => memberDirectory(fs, member))
    })
  }
  return dirs
}

/**
 * Reads and parses one configuration file; null when it does not exist. Any other failure (a
 * symlink that leaves the repo, a folder in its place, no permission) is a refusal: uv may
 * still read it.
 */
async function readFile(
  fs: RepoFs,
  path: string,
  role: UvProjectFile['role'],
): Promise<UvProjectFile | null> {
  let text: string | null
  try {
    text = await fs.read(path)
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    refuse(`${path} could not be read (${reason.slice(0, 120)})`)
  }
  if (text === null) return null
  let doc: TomlTable
  try {
    doc = tomlDocument(text)
  } catch {
    refuse(`${path} could not be read`)
  }
  const uv = path.endsWith('uv.toml')
    ? doc
    : tableOf(tableOf(doc, 'tool', `${path} tool`), 'uv', `${path} tool.uv`)
  return { path, doc, uv, role }
}

/** The direct URL requirement of a file, as a refusal. */
function checkRequirements(file: UvProjectFile) {
  const url = requirementsOf(file).find(isDirectUrlRequirement)
  if (url) refuse(`${file.path} requires a direct URL (${url.slice(0, 80)}), which uv would build`)
}

/** The workspace table of a file, null when it declares none. */
function workspaceOf(file: UvProjectFile): TomlTable | null {
  return file.uv.has('workspace') ? tableOf(file.uv, 'workspace', `${file.path} workspace`) : null
}

async function walk(fs: RepoFs, root: string): Promise<UvProjectFile[]> {
  const files: UvProjectFile[] = []
  /**
   * How each project file was checked: `strict` when a missing [project] was refused (a member
   * or path source), `members` when its workspace members were followed. A file comes back to
   * the queue only for a stricter check (a config file above the project may still be one).
   */
  const checked = new Map<string, { strict: boolean; members: boolean }>()
  const add = (file: UvProjectFile) => {
    files.push(file)
    if (files.length > MAX_FILES) refuse(`more than ${MAX_FILES} configuration files`)
  }

  // The project folder and every folder above it, up to the repo root: a uv.toml there gives
  // settings, a pyproject.toml above the project gives settings, and one that declares a
  // workspace is a root uv may lock the project with.
  const queue: { path: string; virtualAllowed: boolean; members: boolean }[] = [
    { path: repoJoin(root, 'pyproject.toml'), virtualAllowed: true, members: true },
  ]
  for (let dir = root; ; dir = repoDirname(dir)) {
    const config = await readFile(fs, repoJoin(dir, 'uv.toml'), 'config')
    if (config) {
      checkRequirements(config)
      add(config)
    }
    if (dir !== root) {
      const path = repoJoin(dir, 'pyproject.toml')
      const parent = await readFile(fs, path, 'config')
      if (parent && workspaceOf(parent)) {
        queue.push({ path, virtualAllowed: true, members: true })
      } else if (parent) {
        checkRequirements(parent)
        sourcesOf(parent)
        add(parent)
      }
    }
    if (dir === '.') break
  }

  while (queue.length > 0) {
    const next = queue.shift()
    if (!next) continue
    const before = checked.get(next.path)
    if (before && (before.strict || next.virtualAllowed) && (before.members || !next.members)) {
      continue
    }
    checked.set(next.path, {
      strict: (before?.strict ?? false) || !next.virtualAllowed,
      members: (before?.members ?? false) || next.members,
    })
    const file = await readFile(fs, next.path, 'project')
    if (!file) refuse(`${repoDirname(next.path)} has no pyproject.toml, so uv would build it`)
    const project = file
    const problem = dynamicProblem(project, next.virtualAllowed)
    if (problem) refuse(problem)
    checkRequirements(project)
    add(project)
    const dir = repoDirname(next.path)
    for (const { name, sources } of sourcesOf(project)) {
      for (const source of sources) {
        if (source.has('git') || source.has('url')) {
          refuse(`${next.path} takes ${name} from a git or URL source, which uv would build`)
        }
        const target = source.get('path')
        if (target === undefined) {
          if (source.has('index') || source.get('workspace') === true) continue
          refuse(`${next.path} has a source for ${name} Hinomi cannot read`)
        }
        if (typeof target !== 'string') {
          refuse(`${next.path} has a source path for ${name} Hinomi cannot read`)
        }
        const joined = posix.normalize(posix.join(dir, target))
        if (posix.isAbsolute(target) || joined === '..' || joined.startsWith('../')) {
          refuse(`${next.path} takes ${name} from a path outside the repo`)
        }
        if (joined.endsWith('.whl')) continue
        if (/\.(?:tar\.gz|tgz|zip|tar\.bz2|tar\.xz)$/.test(joined)) {
          refuse(`${next.path} takes ${name} from a source archive, which uv would build`)
        }
        queue.push({
          path: repoJoin(joined, 'pyproject.toml'),
          virtualAllowed: false,
          members: false,
        })
      }
    }
    const workspace = workspaceOf(project)
    if (next.members && workspace) {
      const globs = (key: string) => {
        const value = workspace.get(key)
        return value === undefined ? [] : stringArray(value, `${next.path} workspace ${key}`)
      }
      const excluded = new Set<string>()
      for (const pattern of globs('exclude')) {
        const dirs = expandMembers(fs, dir, pattern)
        if (dirs === null) refuse(`${next.path} has a workspace exclude Hinomi does not expand`)
        for (const member of dirs) excluded.add(member)
      }
      for (const pattern of globs('members')) {
        const dirs = expandMembers(fs, dir, pattern)
        if (dirs === null) refuse(`${next.path} has a workspace member glob Hinomi does not expand`)
        for (const member of dirs) {
          if (excluded.has(member) || !(await fs.exists(repoJoin(member, 'pyproject.toml'))))
            continue
          queue.push({
            path: repoJoin(member, 'pyproject.toml'),
            virtualAllowed: false,
            members: false,
          })
        }
      }
    }
  }
  return files
}

/**
 * Every configuration file uv would read when it locks the project at `root`: the root, its
 * workspace members and the directories its path sources name (followed through their own
 * sources), every pyproject.toml above it up to the repo root (one with a workspace checked
 * like a root, with its members) and every uv.toml on the way. Fails with the reason when any
 * project file would need a build backend, when the project uses a git or URL source, a direct
 * URL requirement or a workspace glob Hinomi does not expand, or when a value has a shape
 * Hinomi cannot read.
 */
export async function readUvProject(fs: RepoFs, root: string): Promise<UvProject> {
  try {
    return { ok: true, files: await walk(fs, root) }
  } catch (error) {
    if (error instanceof FixRunnerError) return { ok: false, problem: error.message }
    throw error
  }
}
