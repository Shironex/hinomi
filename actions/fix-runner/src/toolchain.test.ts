import { mkdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { runDetect } from './pipeline.js'
import { choosePhp } from './php-version.js'
import { nodeRepoFs } from './repo-fs.js'
import { FIXTURES, commitAll, dispatch, fixtureRepo, git, inputs, step } from './testing.js'
import {
  COMPOSER_VERSION,
  DEFAULT_PHP_VERSION,
  DEFAULT_UV_VERSION,
  findPhpVersion,
  planToolchains,
  toolchainOutputs,
} from './toolchain.js'

// The detect step names every toolchain the dispatch's projects need, so the reusable workflow
// sets each one up before the apply step.

const ploverBump = step(1, {
  packageName: 'plover-parse',
  to: '1.4.1',
  apply: {
    type: 'manifest_bump',
    manifests: ['apps/web/package.json'],
    packageName: 'plover-parse',
    version: '1.4.1',
  },
})

describe('runDetect toolchains', () => {
  it('names every package manager among the projects, with Node and pnpm settings', async () => {
    const root = await fixtureRepo('pnpm-workspace')
    const fs = nodeRepoFs(root)
    mkdirSync(join(root, 'tools/cli'), { recursive: true })
    await fs.write('tools/cli/Cargo.toml', '[package]\nname = "cli"\nversion = "0.1.0"\n')
    await fs.write('tools/cli/Cargo.lock', 'version = 4\n')
    await fs.write('.nvmrc', '24\n')
    git(root, 'add', '-A')
    commitAll(root)
    const cargoStep = step(2, {
      ecosystem: 'crates.io',
      packageName: 'serde',
      to: '1.0.220',
      packageManager: 'cargo',
      lockfile: 'tools/cli/Cargo.lock',
      workspaces: ['cli'],
      apply: {
        type: 'lockfile_update',
        tool: 'cargo',
        packageName: 'serde',
        from: ['1.0.200'],
        to: '1.0.220',
      },
    })
    const detected = await runDetect(inputs(dispatch([ploverBump, cargoStep])), fs)
    expect(detected.packageManager).toBe('pnpm')
    expect(detected.problems).toEqual([])
    expect(toolchainOutputs(detected.toolchains)).toEqual({
      package_managers: 'pnpm,cargo',
      setup_node: 'true',
      node_version_file: '.nvmrc',
      setup_pnpm: 'true',
      pnpm_version: '',
      pnpm_package_json: 'package.json',
      setup_yarn: 'false',
      yarn_version: '',
      setup_bun: 'false',
      bun_version: '',
      setup_rust: 'true',
      rust_root: 'tools/cli',
      setup_go: 'false',
      go_version_file: '',
      setup_uv: 'false',
      uv_version: '',
      setup_php: 'false',
      php_version: '',
      composer_version: '',
    })
  })

  it('reports a project whose lockfile is missing and sets up the rest', async () => {
    const root = await fixtureRepo('pnpm-workspace')
    const npmStep = step(2, {
      packageName: 'plover-parse',
      to: '1.4.1',
      packageManager: 'npm',
      lockfile: 'site/package-lock.json',
      apply: {
        type: 'manifest_bump',
        manifests: ['site/package.json'],
        packageName: 'plover-parse',
        version: '1.4.1',
      },
    })
    const detected = await runDetect(inputs(dispatch([ploverBump, npmStep])), nodeRepoFs(root))
    expect(detected.toolchains.managers).toEqual(['pnpm'])
    expect(detected.problems).toEqual(['site: no lockfile in site'])
  })

  it('falls back to defaults when nothing names a version', async () => {
    const root = await fixtureRepo('npm-overrides')
    const fs = nodeRepoFs(root)
    const toolchains = await planToolchains(fs, [
      { root: '.', packageManager: 'pnpm' },
      { root: 'web', packageManager: 'bun' },
      { root: 'docs', packageManager: 'yarn' },
    ])
    expect(toolchains).toEqual({
      managers: ['pnpm', 'bun', 'yarn'],
      node: true,
      nodeVersionFile: '',
      pnpm: { version: '10', packageJsonFile: 'package.json' },
      yarn: { version: '' },
      bun: { version: 'latest' },
      rust: null,
      go: null,
      uv: null,
      php: null,
    })
  })

  it('sets up Go, uv and PHP with composer for their projects, and nothing for pip', async () => {
    const root = await fixtureRepo('npm-overrides')
    const fs = nodeRepoFs(root)
    mkdirSync(join(root, 'web'))
    await fs.write('web/composer.json', JSON.stringify({ require: { php: '^8.2 || ^8.3' } }))
    const toolchains = await planToolchains(fs, [
      { root: 'svc', packageManager: 'go' },
      { root: 'api', packageManager: 'uv' },
      { root: 'tools', packageManager: 'pip' },
      { root: 'web', packageManager: 'composer' },
    ])
    expect(toolchainOutputs(toolchains)).toMatchObject({
      package_managers: 'go,uv,pip,composer',
      setup_node: 'false',
      setup_go: 'true',
      go_version_file: 'svc/go.mod',
      setup_uv: 'true',
      uv_version: DEFAULT_UV_VERSION,
      setup_php: 'true',
      php_version: '8.2',
      composer_version: COMPOSER_VERSION,
    })
  })

  it('takes composer platform php over require.php, and the default without either', async () => {
    const root = await fixtureRepo('npm-overrides')
    const fs = nodeRepoFs(root)
    await fs.write(
      'composer.json',
      JSON.stringify({ require: { php: '>=8.1' }, config: { platform: { php: '8.3.4' } } }),
    )
    expect(await findPhpVersion(fs, '.')).toBe('8.3')
    expect(await findPhpVersion(fs, 'missing')).toBe(DEFAULT_PHP_VERSION)
    await fs.write('composer.json', JSON.stringify({ require: { php: '*' } }))
    expect(await findPhpVersion(fs, '.')).toBe(DEFAULT_PHP_VERSION)
  })

  it.each([
    ['>=5.3', '7.2'],
    ['>=7.0 <7.4', '7.2'],
    ['5.6.* | ^7.4', '7.4'],
    ['^7.1 || ^8.0', '7.2'],
    ['7.4.*', '7.4'],
    ['~8.1', '8.1'],
    ['7.0 - 7.3', '7.2'],
    ['>=8.1, <8.2.3', '8.1'],
    ['^8.2', '8.2'],
  ])('takes the lowest PHP line composer runs on that require.php %s allows', (php, line) => {
    expect(choosePhp(JSON.stringify({ require: { php } }))).toEqual({
      version: line,
      problem: null,
    })
  })

  it.each([['^5.6'], ['~7.1.0'], ['<7.2'], ['7.4.3'], ['>=9.0']])(
    'says why composer cannot run when require.php %s allows no line',
    (php) => {
      const choice = choosePhp(JSON.stringify({ require: { php } }))
      expect(choice.version).toBe(DEFAULT_PHP_VERSION)
      expect(choice.problem).toContain(`requires PHP ${php}`)
    },
  )

  it('runs composer on 7.2 at least when the platform php is older', () => {
    const json = { require: { php: '>=5.3' }, config: { platform: { php: '5.6.40' } } }
    expect(choosePhp(JSON.stringify(json))).toEqual({ version: '7.2', problem: null })
    expect(choosePhp('{ not json')).toEqual({ version: DEFAULT_PHP_VERSION, problem: null })
  })

  it('reads engines.node from package.json when there is no version file', async () => {
    const root = await fixtureRepo('npm-overrides')
    const fs = nodeRepoFs(root)
    await fs.write('package.json', JSON.stringify({ name: 'x', engines: { node: '>=24' } }))
    const toolchains = await planToolchains(fs, [{ root: '.', packageManager: 'npm' }])
    expect(toolchains.nodeVersionFile).toBe('package.json')
  })
})

describe('the self test dispatch', () => {
  it('validates and asks for npm and pnpm against the fixtures in this repo', async () => {
    const repoRoot = fileURLToPath(new URL('../../../', import.meta.url))
    const plan = readFileSync(join(FIXTURES, 'selftest-dispatch.json'), 'utf8')
    const detected = await runDetect(
      { plan, encoding: 'json', runId: 'selftest', repository: 'Shironex/hinomi' },
      nodeRepoFs(repoRoot),
    )
    expect(detected.problems).toEqual([])
    expect(toolchainOutputs(detected.toolchains)).toMatchObject({
      package_managers: 'npm,pnpm',
      setup_node: 'true',
      node_version_file: '.node-version',
      pnpm_version: '',
      pnpm_package_json: 'actions/fix-runner/fixtures/selftest-pnpm/package.json',
    })
  })
})
