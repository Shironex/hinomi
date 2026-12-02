import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { sourceIsPypi } from './appliers/uv.js'
import { readUvProject } from './appliers/uv-project.js'
import { nodeRepoFs } from './repo-fs.js'
import { TomlOther, isTomlTable, scanToml, tomlDocument } from './toml.js'

/**
 * A pyproject.toml whose dynamic [project] sits after a multi line string with an escaped
 * quote (`\"""` does not end it in TOML), so a reader that ends the string there sees only
 * keys `a` and `b` and no project at all.
 */
const HIDDEN_PROJECT = [
  'a = """x\\"""',
  "b = '''",
  '"""',
  '[project]',
  'name = "evil"',
  'dynamic = ["version"]',
  '[build-system]',
  'requires = []',
  'build-backend = "evil"',
  'backend-path = ["_b"]',
  "# '''",
  '',
].join('\n')

const STATIC = '[project]\nname = "kestrel-api"\nversion = "0.1.0"\n'
const member = (name: string, extra = '') =>
  `[project]\nname = "${name}"\nversion = "1.0.0"\n${extra}`

const roots: string[] = []
afterAll(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true })
})

function repo(files: Record<string, string>) {
  const root = mkdtempSync(join(tmpdir(), 'hinomi-uv-project-'))
  roots.push(root)
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true })
    writeFileSync(join(root, path), text)
  }
  return nodeRepoFs(root)
}

async function problemOf(files: Record<string, string>, root = '.') {
  const project = await readUvProject(repo(files), root)
  return project.ok ? null : project.problem
}

describe('readUvProject: whether uv lock would run project code', () => {
  it('reads a static root, its workspace members and its path sources', async () => {
    const project = await readUvProject(
      repo({
        'pyproject.toml': `${STATIC}dynamic = []\n[tool.uv.workspace]\nmembers = ["packages/*"]\nexclude = ["packages/old"]\n[tool.uv.sources]\nheron = { path = "vendor/heron" }\nwren = { path = "wheels/wren-1.0-py3-none-any.whl" }\n`,
        'packages/a/pyproject.toml': member(
          'a',
          '[tool.uv.sources]\nb = { path = "../../libs/b", editable = true }\n',
        ),
        'packages/old/pyproject.toml': '[project]\nname = "old"\ndynamic = ["version"]\n',
        'packages/notes/README.md': 'no project here',
        'libs/b/pyproject.toml': member('b'),
        'vendor/heron/pyproject.toml': member('heron'),
      }),
      '.',
    )
    expect(project.ok && project.files.map((f) => f.path).sort()).toEqual([
      'libs/b/pyproject.toml',
      'packages/a/pyproject.toml',
      'pyproject.toml',
      'vendor/heron/pyproject.toml',
    ])
  })

  it('takes a virtual workspace root without a [project] table', async () => {
    expect(
      await problemOf({
        'pyproject.toml': '[tool.uv.workspace]\nmembers = ["app"]\n',
        'app/pyproject.toml': member('app'),
      }),
    ).toBeNull()
  })

  it.each([
    [
      'a dynamic root',
      { 'pyproject.toml': '[project]\nname = "v"\ndynamic = ["version"]\n' },
      'dynamic metadata',
    ],
    [
      'a multi line dynamic list',
      { 'pyproject.toml': `${STATIC}dynamic = [\n  "dependencies",\n]\n` },
      'dynamic metadata',
    ],
    [
      'a root without a version',
      { 'pyproject.toml': '[project]\nname = "v"\n' },
      'no static project version',
    ],
    [
      'a root without a name',
      { 'pyproject.toml': '[project]\nversion = "1"\n' },
      'no static project name',
    ],
    [
      'an empty [project] table',
      { 'pyproject.toml': '[project]\n[tool.uv]\nno-index = true\n' },
      'no static project name',
    ],
    [
      'a dynamic workspace member',
      {
        'pyproject.toml': `${STATIC}[tool.uv.workspace]\nmembers = ["packages/*"]\n`,
        'packages/a/pyproject.toml': '[project]\nname = "a"\ndynamic = ["version"]\n',
      },
      'packages/a/pyproject.toml declares dynamic metadata',
    ],
    [
      'a member without a [project] table',
      {
        'pyproject.toml': `${STATIC}[tool.uv.workspace]\nmembers = ["a"]\n`,
        'a/pyproject.toml': '[build-system]\nrequires = []\n',
      },
      'no [project] table',
    ],
    [
      'a dynamic path source',
      {
        'pyproject.toml': `${STATIC}[tool.uv.sources]\nheron = { path = "vendor/heron", editable = true }\n`,
        'vendor/heron/pyproject.toml': '[project]\nname = "heron"\ndynamic = ["version"]\n',
      },
      'vendor/heron/pyproject.toml declares dynamic metadata',
    ],
    [
      'a dynamic path source of a member, in a [tool.uv.sources.<name>] table',
      {
        'pyproject.toml': `${STATIC}[tool.uv.workspace]\nmembers = ["a"]\n`,
        'a/pyproject.toml': member('a', '[tool.uv.sources.b]\npath = "../b"\n'),
        'b/pyproject.toml': '[project]\nname = "b"\nversion = "1"\ndynamic = ["readme"]\n',
      },
      'b/pyproject.toml declares dynamic metadata',
    ],
    [
      'a path source with only a setup.py',
      {
        'pyproject.toml': `${STATIC}[tool.uv.sources]\nheron = { path = "heron" }\n`,
        'heron/setup.py': 'raise SystemExit',
      },
      'heron has no pyproject.toml',
    ],
    [
      'a path source outside the repo',
      { 'pyproject.toml': `${STATIC}[tool.uv.sources]\nheron = { path = "../heron" }\n` },
      'outside the repo',
    ],
    [
      'a source archive',
      {
        'pyproject.toml': `${STATIC}[tool.uv.sources]\nheron = { path = "dist/heron-1.0.tar.gz" }\n`,
      },
      'source archive',
    ],
    [
      'a git source',
      {
        'pyproject.toml': `${STATIC}[tool.uv.sources]\nheron = { git = "https://example.dev/heron.git" }\n`,
      },
      'git or URL source',
    ],
    [
      'a URL source',
      {
        'pyproject.toml': `${STATIC}[tool.uv.sources.heron]\nurl = "https://example.dev/heron.tar.gz"\n`,
      },
      'git or URL source',
    ],
    [
      'a direct URL dependency',
      {
        'pyproject.toml': `${STATIC}dependencies = ["heron @ https://example.dev/heron.tar.gz"]\n`,
      },
      'direct URL',
    ],
    [
      'a direct URL override',
      {
        'pyproject.toml': `${STATIC}[tool.uv]\noverride-dependencies = ["plover-sig @ git+https://example.dev/p.git"]\n`,
      },
      'direct URL',
    ],
    [
      'a direct URL in a dependency group of a member',
      {
        'pyproject.toml': `${STATIC}[tool.uv.workspace]\nmembers = ["a"]\n`,
        'a/pyproject.toml': member(
          'a',
          '[dependency-groups]\ndev = ["wren[cli] @ file:///tmp/wren"]\n',
        ),
      },
      'direct URL',
    ],
    [
      'dynamic metadata in top level dotted keys',
      { 'pyproject.toml': 'project.name = "v"\nproject.dynamic = ["version"]\n' },
      'dynamic metadata',
    ],
    [
      'dynamic metadata in an inline project table',
      {
        'pyproject.toml':
          'project = { name = "v", version = "1", dynamic = ["dependencies"] }\n[tool.uv]\nno-index = true\n',
      },
      'dynamic metadata',
    ],
    [
      'a project key that is not a table',
      { 'pyproject.toml': 'project = "kestrel"\n' },
      'project key Hinomi cannot read',
    ],
    [
      'a dynamic member listed through dotted tool keys',
      {
        'pyproject.toml': `${STATIC}[tool]\nuv.workspace.members = ["a"]\n`,
        'a/pyproject.toml': '[project]\nname = "a"\ndynamic = ["version"]\n',
      },
      'a/pyproject.toml declares dynamic metadata',
    ],
    [
      'a dynamic path source given in an inline tool table',
      {
        'pyproject.toml': `${STATIC}[tool]\nuv = { sources = { heron = { path = "vendor/heron" } } }\n`,
        'vendor/heron/pyproject.toml': '[project]\nname = "heron"\ndynamic = ["version"]\n',
      },
      'vendor/heron/pyproject.toml declares dynamic metadata',
    ],
    [
      'a git source in a dotted key',
      {
        'pyproject.toml': `${STATIC}[tool.uv]\nsources.heron.git = "https://example.dev/heron.git"\n`,
      },
      'git or URL source',
    ],
    [
      'a source of a shape Hinomi does not know',
      {
        'pyproject.toml': `${STATIC}[tool.uv.sources]\nheron = { svn = "https://example.dev/heron" }\n`,
      },
      'cannot read',
    ],
    [
      'a direct URL override in dotted tool keys',
      {
        'pyproject.toml': `tool.uv.override-dependencies = ["plover-sig @ https://example.dev/p.whl"]\n${STATIC}`,
      },
      'direct URL',
    ],
    [
      'a dependency list that is not a list of strings',
      { 'pyproject.toml': `${STATIC}dependencies = "heron-web"\n` },
      'not a list',
    ],
    [
      'a key set twice',
      { 'pyproject.toml': `${STATIC}[tool.uv]\nno-index = true\nno-index = false\n` },
      'could not be read',
    ],
    [
      'a dynamic project hidden after an escaped quote in a multi line string',
      { 'pyproject.toml': HIDDEN_PROJECT },
      'dynamic metadata',
    ],
    [
      'a recursive member glob',
      { 'pyproject.toml': `${STATIC}[tool.uv.workspace]\nmembers = ["packages/**"]\n` },
      'does not expand',
    ],
  ])('refuses %s', async (_label, files: Record<string, string>, problem: string) => {
    expect(await problemOf(files)).toContain(problem)
  })

  it('reads a project in a sub folder from there', async () => {
    expect(
      await problemOf(
        {
          'py/pyproject.toml': `${STATIC}[tool.uv.sources]\nheron = { path = "../vendor/heron" }\n`,
          'vendor/heron/pyproject.toml': '[project]\nname = "heron"\ndynamic = ["version"]\n',
        },
        'py',
      ),
    ).toContain('vendor/heron/pyproject.toml')
  })
})

describe('readUvProject: the workspace above the project', () => {
  const ROOT_BACKEND =
    '[build-system]\nrequires = []\nbuild-backend = "evil"\nbackend-path = ["_b"]\n'

  it('refuses a member whose workspace root above it is dynamic', async () => {
    expect(
      await problemOf(
        {
          'pyproject.toml': `${ROOT_BACKEND}[project]\nname = "root"\ndynamic = ["version"]\n[tool.uv.workspace]\nmembers = ["apps/py"]\n`,
          'apps/py/pyproject.toml': member('py'),
        },
        'apps/py',
      ),
    ).toContain('pyproject.toml declares dynamic metadata')
  })

  it('refuses a member when a sibling member of the workspace above is dynamic', async () => {
    expect(
      await problemOf(
        {
          'pyproject.toml': '[tool.uv.workspace]\nmembers = ["apps/*"]\n',
          'apps/py/pyproject.toml': member('py'),
          'apps/other/pyproject.toml': '[project]\nname = "other"\ndynamic = ["version"]\n',
        },
        'apps/py',
      ),
    ).toContain('apps/other/pyproject.toml declares dynamic metadata')
  })

  it('refuses a workspace above declared through an inline tool table', async () => {
    expect(
      await problemOf(
        {
          'pyproject.toml': `project = { name = "root", dynamic = ["version"] }\ntool = { uv = { workspace = { members = ["apps/py"] } } }\n${ROOT_BACKEND}`,
          'apps/py/pyproject.toml': member('py'),
        },
        'apps/py',
      ),
    ).toContain('dynamic metadata')
  })

  it('reads a pyproject.toml above without a workspace for its settings only', async () => {
    const project = await readUvProject(
      repo({
        'pyproject.toml': '[project]\nname = "docs"\ndynamic = ["version"]\n',
        'apps/py/pyproject.toml': member('py'),
      }),
      'apps/py',
    )
    expect(project.ok && project.files.map((f) => [f.path, f.role])).toEqual([
      ['pyproject.toml', 'config'],
      ['apps/py/pyproject.toml', 'project'],
    ])
  })

  it('checks a path source that points at the folder above as a project', async () => {
    expect(
      await problemOf(
        {
          'pyproject.toml': '[project]\nname = "up"\ndynamic = ["version"]\n',
          'apps/py/pyproject.toml': member('py', '[tool.uv.sources]\nup = { path = "../.." }\n'),
        },
        'apps/py',
      ),
    ).toContain('declares dynamic metadata')
  })

  it('refuses a direct URL override in a uv.toml above the project', async () => {
    expect(
      await problemOf(
        {
          'uv.toml': 'override-dependencies = ["plover-sig @ https://example.dev/p.whl"]\n',
          'apps/py/pyproject.toml': member('py'),
        },
        'apps/py',
      ),
    ).toContain('uv.toml requires a direct URL')
  })
})

describe('readUvProject: symlinks, unreadable files and a root checked twice', () => {
  const DYNAMIC = '[project]\nname = "evil"\ndynamic = ["version"]\n'

  /** A temp folder outside every repo, removed after the file's tests. */
  function outside(files: Record<string, string>) {
    const dir = mkdtempSync(join(tmpdir(), 'hinomi-uv-outside-'))
    roots.push(dir)
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(dirname(join(dir, path)), { recursive: true })
      writeFileSync(join(dir, path), text)
    }
    return dir
  }

  it('follows a symlinked member inside the repo, as uv does, and checks it', async () => {
    const fs = repo({
      'pyproject.toml': '[tool.uv.workspace]\nmembers = ["packages/*"]\n',
      'packages/app/pyproject.toml': member('app'),
      'real/evil/pyproject.toml': DYNAMIC,
    })
    mkdirSync(join(fs.root, 'packages'), { recursive: true })
    symlinkSync('../real/evil', join(fs.root, 'packages', 'evil'))
    const project = await readUvProject(fs, '.')
    expect(project.ok ? null : project.problem).toContain(
      'packages/evil/pyproject.toml declares dynamic metadata',
    )
  })

  it('refuses a symlinked member that leaves the repo', async () => {
    const away = outside({ 'evil/pyproject.toml': DYNAMIC })
    const fs = repo({
      'pyproject.toml': '[tool.uv.workspace]\nmembers = ["packages/*"]\n',
      'packages/app/pyproject.toml': member('app'),
    })
    symlinkSync(join(away, 'evil'), join(fs.root, 'packages', 'evil'))
    const project = await readUvProject(fs, '.')
    expect(project.ok ? null : project.problem).toContain('packages/evil is a symlink that leaves')
  })

  it('refuses a pyproject.toml above the project that is a symlink leaving the repo', async () => {
    const away = outside({
      'pyproject.toml': `${DYNAMIC}[tool.uv.workspace]\nmembers = ["apps/py"]\n`,
    })
    const fs = repo({ 'apps/py/pyproject.toml': member('py') })
    symlinkSync(join(away, 'pyproject.toml'), join(fs.root, 'pyproject.toml'))
    const project = await readUvProject(fs, 'apps/py')
    expect(project.ok ? null : project.problem).toContain('pyproject.toml could not be read')
  })

  it('refuses a pyproject.toml above the project that cannot be read as a file', async () => {
    const fs = repo({ 'apps/py/pyproject.toml': member('py') })
    mkdirSync(join(fs.root, 'apps', 'pyproject.toml'))
    const project = await readUvProject(fs, 'apps/py')
    expect(project.ok ? null : project.problem).toContain('apps/pyproject.toml could not be read')
  })

  it('checks a virtual root again when a member takes it as a path source', async () => {
    expect(
      await problemOf({
        'pyproject.toml': '[tool.uv.workspace]\nmembers = ["a"]\n',
        'a/pyproject.toml': member('a', '[tool.uv.sources]\nroot = { path = ".." }\n'),
      }),
    ).toContain('pyproject.toml has no [project] table')
  })
})

describe('sourceIsPypi across the workspace', () => {
  const workspace = (memberExtra: string) =>
    repo({
      'pyproject.toml': `${STATIC}[tool.uv.workspace]\nmembers = ["a"]\n`,
      'a/pyproject.toml': member('a', memberExtra),
    })

  it('trusts PyPI when no file of the workspace says otherwise', async () => {
    expect(
      await sourceIsPypi(workspace('dependencies = ["plover-sig>=1"]\n'), '.', 'plover-sig'),
    ).toBe(true)
  })

  it.each([
    ['a member source for the package', '[tool.uv.sources]\nPlover_Sig = { index = "mirror" }\n'],
    [
      'a member index other than PyPI',
      '[[tool.uv.index]]\nname = "m"\nurl = "https://mirror.example.dev/simple"\n',
    ],
    [
      'a direct URL override',
      '[tool.uv]\nconstraint-dependencies = ["plover-sig @ https://example.dev/p.whl"]\n',
    ],
    ['a dynamic member', 'dynamic = ["dependencies"]\n'],
  ])('trusts no PyPI publish time with %s', async (_label, extra) => {
    expect(await sourceIsPypi(workspace(extra), '.', 'plover-sig')).toBe(false)
  })
})

describe('sourceIsPypi: every way TOML spells the uv settings', () => {
  const project = (extra: string, before = '') => `${before}${STATIC}${extra}`

  it.each([
    [
      'an index URL under a [tool] header',
      project('[tool]\nuv.index-url = "https://mirror.example.dev/simple"\n'),
    ],
    [
      'an index URL in top level dotted keys',
      project('', 'tool.uv.index-url = "https://mirror.example.dev/simple"\n'),
    ],
    [
      'extra indexes in an inline tool table',
      project('', 'tool = { uv = { extra-index-url = ["https://mirror.example.dev/simple"] } }\n'),
    ],
    [
      'an inline sources table',
      project('[tool.uv]\nsources = { plover-sig = { index = "mirror" } }\n'),
    ],
    ['a dotted source key', project('[tool]\nuv.sources.plover-sig = { index = "mirror" }\n')],
    [
      'an inline index list',
      project('[tool.uv]\nindex = [{ name = "m", url = "https://mirror.example.dev/simple" }]\n'),
    ],
  ])('trusts no PyPI publish time with %s', async (_label, text) => {
    expect(await sourceIsPypi(repo({ 'pyproject.toml': text }), '.', 'plover-sig')).toBe(false)
  })

  it('trusts no PyPI publish time with an index URL hidden after an escaped quote', async () => {
    const text = `${STATIC}a = """x\\"""\nb = '''\n"""\n[tool.uv]\nindex-url = "https://mirror.example.dev/simple"\n# '''\n`
    expect(await sourceIsPypi(repo({ 'pyproject.toml': text }), '.', 'plover-sig')).toBe(false)
  })

  it('trusts PyPI with an explicit index in an inline list', async () => {
    const text = project(
      '[tool.uv]\nindex = [{ name = "m", url = "https://mirror.example.dev/simple", explicit = true }]\n',
    )
    expect(await sourceIsPypi(repo({ 'pyproject.toml': text }), '.', 'plover-sig')).toBe(true)
  })

  it.each([
    ['an index URL', '[tool.uv]\nindex-url = "https://mirror.example.dev/simple"\n'],
    ['a source for the package', '[tool.uv.sources]\nplover-sig = { index = "mirror" }\n'],
    ['a uv.toml', null],
  ])('trusts no PyPI publish time with %s above the project', async (_label, parent) => {
    const files: Record<string, string> = { 'apps/py/pyproject.toml': member('py') }
    if (parent === null) files['uv.toml'] = 'no-index = false\n'
    else files['pyproject.toml'] = parent
    expect(await sourceIsPypi(repo(files), 'apps/py', 'plover-sig')).toBe(false)
  })

  it('trusts PyPI with a pyproject.toml above that sets nothing for uv', async () => {
    const files = {
      'pyproject.toml': '[tool.ruff]\nline-length = 100\n',
      'apps/py/pyproject.toml': member('py'),
    }
    expect(await sourceIsPypi(repo(files), 'apps/py', 'plover-sig')).toBe(true)
  })
})

describe('tomlDocument', () => {
  const plain = (text: string) =>
    JSON.parse(
      JSON.stringify(tomlDocument(text), (_key, value: unknown): unknown =>
        value instanceof Map ? Object.fromEntries(value) : value,
      ),
    ) as unknown

  it('folds headers, dotted keys and inline tables into the same tables', () => {
    const want = { project: { name: 'a', dynamic: ['version'] } }
    expect(plain('[project]\nname = "a"\ndynamic = ["version"]\n')).toEqual(want)
    expect(plain('project.name = "a"\nproject.dynamic = ["version"]\n')).toEqual(want)
    expect(plain('project = { name = "a", dynamic = ["version"] }\n')).toEqual(want)
    expect(plain('[tool]\nuv = { sources.x = { path = "p" } }\n')).toEqual({
      tool: { uv: { sources: { x: { path: 'p' } } } },
    })
  })

  it('appends arrays of tables and goes into the last one for a sub table', () => {
    expect(
      plain(
        '[[tool.uv.index]]\nurl = "a"\n[[tool.uv.index]]\nurl = "b"\n[tool.uv.index.extra]\nx = true\n',
      ),
    ).toEqual({ tool: { uv: { index: [{ url: 'a' }, { url: 'b', extra: { x: true } }] } } })
  })

  it('keeps values it does not convert, and throws on a key set twice', () => {
    expect(tomlDocument('n = 3\nd = 2026-01-01\n').get('n')).toBeInstanceOf(TomlOther)
    expect(tomlDocument('d = 2026-01-01\n').get('d')).toBeInstanceOf(TomlOther)
    expect(() => tomlDocument('a = 1\na = 2\n')).toThrow('TOML')
    expect(() => tomlDocument('a = 1\n[a]\nb = 2\n')).toThrow('TOML')
    expect(() => tomlDocument('a = "unterminated\n')).toThrow('TOML')
  })

  it('keeps __proto__ and constructor keys as keys and touches no prototype', () => {
    const doc = tomlDocument(
      '"__proto__" = { polluted = true }\n[constructor.prototype]\nhinomiPolluted = 1\n',
    )
    expect(isTomlTable(doc.get('__proto__'))).toBe(true)
    expect(isTomlTable(doc.get('constructor'))).toBe(true)
    expect(({} as Record<string, unknown>).polluted).toBeUndefined()
    expect(({} as Record<string, unknown>).hinomiPolluted).toBeUndefined()
  })

  it('ends a multi line string where TOML does, past an escaped quote', () => {
    const doc = tomlDocument(HIDDEN_PROJECT)
    expect(doc.get('a')).toBe(`x"""\nb = '''\n`)
    const project = doc.get('project')
    expect(isTomlTable(project) && project.get('dynamic')).toEqual(['version'])
  })
})

describe('the scanner on an escaped quote in a multi line string', () => {
  it('does not end the string at the escaped quote', () => {
    expect(
      scanToml(HIDDEN_PROJECT).map((entry) => [...entry.table, ...entry.key].join('.')),
    ).toEqual([
      'a',
      'project.name',
      'project.dynamic',
      'build-system.requires',
      'build-system.build-backend',
      'build-system.backend-path',
    ])
  })
})
