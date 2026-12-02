import { spawnSync } from 'node:child_process'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import type { FixDispatchStep } from '@hinomi/shared'
import { describe, expect, it } from 'vitest'
import { APPLIERS, type Applier, type StepPackageManager } from './appliers/index.js'
import { composerLockPackages } from './appliers/composer.js'
import { parseGoMod } from './appliers/go.js'
import { nodeExec } from './exec.js'
import { runApply, type RunnerDeps } from './pipeline.js'
import { nodeRepoFs } from './repo-fs.js'
import {
  NOW,
  daysAgo,
  dispatch,
  fixtureRepo,
  inputs,
  mockPublishTimes,
  readText,
  silentLogger,
  step,
  storedZip,
} from './testing.js'

// The real go and composer against registries this test writes to a temp folder: a file://
// Go module proxy and an inline composer package repository with scripts that leave a marker.
// Nothing reaches the network. Each test is skipped when its tool is not on PATH (GitHub's
// Ubuntu runners ship go, php and composer) and on Windows, where the action never runs.

const OLD = daysAgo(30)

function available(file: string, args = ['--version']): boolean {
  if (process.platform === 'win32') return false
  return spawnSync(file, args, { stdio: 'ignore' }).status === 0
}

function tempDir(name: string): string {
  return mkdtempSync(join(tmpdir(), `hinomi-runner-${name}-`))
}

function writeFile(path: string, data: string | Buffer) {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, data)
}

/** The fixture registries are not the public ones, so publish times come from the mock. */
function withMockedRegistry(manager: StepPackageManager): ReadonlyMap<StepPackageManager, Applier> {
  const applier = APPLIERS.get(manager)
  if (!applier) throw new Error(`no ${manager} applier`)
  return new Map([
    [
      manager,
      {
        ...applier,
        publishedAt: (ctx, name, version) => ctx.publishTimes.publishedAt(name, version, 'fixture'),
      },
    ],
  ])
}

function runnerDeps(
  root: string,
  env: Record<string, string>,
  times: Record<string, Date>,
  manager: StepPackageManager,
): RunnerDeps {
  return {
    fs: nodeRepoFs(root),
    exec: nodeExec({ env }),
    publishTimes: mockPublishTimes(times),
    log: silentLogger(),
    now: () => NOW,
    appliers: withMockedRegistry(manager),
  }
}

function toolStep(
  order: number,
  tool: 'go' | 'composer',
  lockfile: string,
  packageName: string,
  from: string,
  to: string,
): FixDispatchStep {
  return step(order, {
    ecosystem: tool,
    packageManager: tool,
    lockfile,
    relationship: 'transitive',
    packageName,
    from: [from],
    to,
    level: 'patch',
    apply: { type: 'lockfile_update', tool, packageName, from: [from], to },
  })
}

const baseEnv = () => ({ PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? homedir() })

// ---------------------------------------------------------------------------
// go

/** A file:// module proxy: list, .info, .mod and .zip of each version. */
function goProxy(modules: Record<string, Record<string, string[]>>): string {
  const proxy = tempDir('goproxy')
  for (const [path, versions] of Object.entries(modules)) {
    const base = join(proxy, path, '@v')
    writeFile(
      join(base, 'list'),
      `${Object.keys(versions)
        .map((v) => `v${v}`)
        .join('\n')}\n`,
    )
    for (const [version, requires] of Object.entries(versions)) {
      const mod = [
        `module ${path}`,
        '',
        'go 1.21',
        ...requires.map((r) => `require ${r}`),
        '',
      ].join('\n')
      writeFile(
        join(base, `v${version}.info`),
        JSON.stringify({ Version: `v${version}`, Time: '2026-01-01T00:00:00Z' }),
      )
      writeFile(join(base, `v${version}.mod`), mod)
      writeFile(join(base, `v${version}.zip`), storedZip({ [`${path}@v${version}/go.mod`]: mod }))
    }
  }
  return proxy
}

describe('real go get', () => {
  it.skipIf(!available('go', ['version']))(
    'moves a direct and an indirect module in go.mod and go.sum, and bisects out a missing version',
    async () => {
      const proxy = goProxy({
        'example.dev/heron/codec': {
          '1.4.0': ['example.dev/wren/net v0.3.1'],
          '1.4.3': ['example.dev/wren/net v0.3.1'],
          '1.4.9': ['example.dev/wren/net v0.3.1'],
        },
        'example.dev/wren/net': { '0.3.1': [], '0.3.2': [] },
        'example.dev/tern/time': { '0.8.1': [] },
      })
      const env = {
        ...baseEnv(),
        GOPROXY: `file://${proxy}`,
        GOSUMDB: 'off',
        GOMODCACHE: tempDir('gomodcache'),
        GOFLAGS: '-modcacherw',
        GOCACHE: tempDir('gocache'),
      }
      const root = await fixtureRepo('real-go', (dir) => {
        // go.sum for the starting versions, as a real repo commits it.
        const r = spawnSync(
          'go',
          ['get', 'example.dev/heron/codec@v1.4.0', 'example.dev/tern/time@v0.8.1'],
          { cwd: dir, env: { ...env, GOTOOLCHAIN: 'local' }, encoding: 'utf8' },
        )
        return r.status === 0 ? Promise.resolve() : Promise.reject(new Error(r.stderr))
      })
      const steps = [
        toolStep(1, 'go', 'go.mod', 'example.dev/heron/codec', '1.4.0', '1.4.3'),
        toolStep(2, 'go', 'go.mod', 'example.dev/wren/net', '0.3.1', '0.3.2'),
        // The proxy has no 0.8.4, so go get fails for this one alone.
        toolStep(3, 'go', 'go.mod', 'example.dev/tern/time', '0.8.1', '0.8.4'),
      ]
      const times = {
        'example.dev/heron/codec@1.4.3': OLD,
        'example.dev/wren/net@0.3.2': OLD,
        'example.dev/tern/time@0.8.4': OLD,
      }
      const { result } = await runApply(
        inputs(dispatch(steps, { checks: 'install' })),
        runnerDeps(root, env, times, 'go'),
      )
      expect(result.steps.map((s) => [s.status, s.reason])).toEqual([
        ['applied', null],
        ['applied', null],
        ['failed', 'install_failed'],
      ])
      const versions = Object.fromEntries(
        parseGoMod(readText(root, 'go.mod')).requires.map((r) => [r.path, r.version]),
      )
      // 1.4.9 is published, but go get pins the checked target.
      expect(versions).toMatchObject({
        'example.dev/heron/codec': '1.4.3',
        'example.dev/wren/net': '0.3.2',
        'example.dev/tern/time': '0.8.1',
      })
      expect(readText(root, 'go.sum')).toContain('example.dev/wren/net v0.3.2/go.mod h1:')
      expect(result.patch?.files).toEqual(['go.mod', 'go.sum'])
      expect(result.install.status).toBe('ok')
      expect(result.packageManagerVersion).toMatch(/^go version go\d/)
    },
    120_000,
  )
})

// ---------------------------------------------------------------------------
// composer

describe('real composer update', () => {
  it.skipIf(!available('composer', ['--version', '--no-plugins']) || !available('git'))(
    'runs no version control tool to guess the root version, in the update or the install',
    async () => {
      const dirs: string[] = []
      const made = (name: string) => {
        const dir = tempDir(name)
        dirs.push(dir)
        return dir
      }
      try {
        const dists = made('dists')
        for (const [slug, version] of [
          ['http', '3.1.0'],
          ['uri', '1.2.0'],
          ['uri', '1.2.4'],
        ] as const) {
          const manifest = JSON.stringify({ name: `kestrel/${slug}`, version })
          writeFile(
            join(dists, `${slug}-${version}.zip`),
            storedZip({ 'composer.json': manifest, 'src/Kestrel.php': '<?php\n' }),
          )
        }
        // git, hg, svn and fossil shims that leave a marker when composer starts them (the
        // runner's own git calls carry no COMPOSER_NO_AUDIT) and then hand over or fail.
        const shims = made('vcs-shims')
        const markers = made('vcs-markers')
        const realGit = spawnSync('sh', ['-c', 'command -v git'], {
          encoding: 'utf8',
        }).stdout.trim()
        for (const tool of ['git', 'hg', 'svn', 'fossil']) {
          const tail = tool === 'git' ? `exec ${JSON.stringify(realGit)} "$@"` : 'exit 1'
          writeFile(
            join(shims, tool),
            `#!/bin/sh\nif [ -n "$COMPOSER_NO_AUDIT" ]; then touch ${JSON.stringify(join(markers, tool))}; fi\n${tail}\n`,
          )
          chmodSync(join(shims, tool), 0o755)
        }
        const base = baseEnv()
        const env = {
          ...base,
          PATH: `${shims}:${base.PATH}`,
          COMPOSER_HOME: made('composer-home'),
          COMPOSER_CACHE_DIR: made('composer-cache'),
          COMPOSER_NO_INTERACTION: '1',
        }
        const root = await fixtureRepo('real-composer', (dir) => {
          const path = join(dir, 'composer.json')
          writeFileSync(path, readFileSync(path, 'utf8').replaceAll('DISTS', dists))
          const r = spawnSync(
            'composer',
            [
              'update',
              '--with',
              'kestrel/uri:1.2.0',
              '--no-install',
              '--no-scripts',
              '--no-plugins',
              '--no-audit',
            ],
            { cwd: dir, env: { ...env, COMPOSER_ROOT_VERSION: 'dev-main' }, encoding: 'utf8' },
          )
          return r.status === 0 ? Promise.resolve() : Promise.reject(new Error(r.stderr))
        })
        dirs.push(root)
        const { result } = await runApply(
          inputs(
            dispatch([toolStep(1, 'composer', 'composer.lock', 'kestrel/uri', '1.2.0', '1.2.4')], {
              checks: 'full',
            }),
          ),
          runnerDeps(root, env, { 'kestrel/uri@1.2.4': OLD }, 'composer'),
        )
        expect(result.steps.map((s) => [s.status, s.reason])).toEqual([['applied', null]])
        expect(result.install).toMatchObject({ status: 'ok' })
        expect(readdirSync(markers)).toEqual([])
      } finally {
        for (const dir of dirs) rmSync(dir, { recursive: true, force: true })
      }
    },
    120_000,
  )

  it.skipIf(!available('composer', ['--version', '--no-plugins']))(
    'moves one package to the exact target and installs it in full mode, running no script',
    async () => {
      const dists = tempDir('dists')
      for (const [slug, version] of [
        ['http', '3.1.0'],
        ['uri', '1.2.0'],
        ['uri', '1.2.4'],
        ['uri', '1.2.6'],
      ] as const) {
        const manifest = JSON.stringify({ name: `kestrel/${slug}`, version })
        writeFile(
          join(dists, `${slug}-${version}.zip`),
          storedZip({ 'composer.json': manifest, 'src/Kestrel.php': '<?php\n' }),
        )
      }
      const env = {
        ...baseEnv(),
        COMPOSER_HOME: tempDir('composer-home'),
        COMPOSER_CACHE_DIR: tempDir('composer-cache'),
        COMPOSER_NO_INTERACTION: '1',
      }
      const root = await fixtureRepo('real-composer', (dir) => {
        const path = join(dir, 'composer.json')
        writeFileSync(path, readFileSync(path, 'utf8').replaceAll('DISTS', dists))
        const r = spawnSync(
          'composer',
          [
            'update',
            '--with',
            'kestrel/uri:1.2.0',
            '--no-install',
            '--no-scripts',
            '--no-plugins',
            '--no-audit',
          ],
          { cwd: dir, env, encoding: 'utf8' },
        )
        return r.status === 0 ? Promise.resolve() : Promise.reject(new Error(r.stderr))
      })
      const { result } = await runApply(
        inputs(
          dispatch([toolStep(1, 'composer', 'composer.lock', 'kestrel/uri', '1.2.0', '1.2.4')], {
            checks: 'full',
          }),
        ),
        runnerDeps(root, env, { 'kestrel/uri@1.2.4': OLD }, 'composer'),
      )
      expect(result.steps.map((s) => [s.status, s.reason])).toEqual([['applied', null]])
      const locked = Object.fromEntries(
        composerLockPackages(readText(root, 'composer.lock')).map((p) => [p.name, p.version]),
      )
      // 1.2.6 is in the repository, but the update pins the checked target.
      expect(locked).toEqual({ 'kestrel/http': '3.1.0', 'kestrel/uri': '1.2.4' })
      expect(result.patch?.files).toEqual(['composer.lock'])
      expect(result.packageManagerVersion).toMatch(/^Composer version \d/)
      // Full mode installs the new lock without --no-audit, which install does not take.
      expect(result.install).toMatchObject({ status: 'ok' })
      expect(readText(root, 'vendor/kestrel/uri/composer.json')).toContain('1.2.4')
      expect(existsSync(join(root, 'script-ran'))).toBe(false)
    },
    120_000,
  )
})
