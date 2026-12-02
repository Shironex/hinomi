import { isJsonObject, parseJsonFile } from './json-file.js'

// The PHP line composer runs on for a project. setup-php installs the newest patch of a
// `major.minor` line, and the pinned composer needs PHP 7.2.5 or later (its own guard), so the
// line is the lowest one at or above 7.2 whose newest patch the root `require.php` allows.

/** PHP version for composer when composer.json names none. */
export const DEFAULT_PHP_VERSION = '8.4'
/** The lowest PHP line the pinned composer (COMPOSER_VERSION) runs on: it needs 7.2.5. */
export const COMPOSER_MIN_PHP = '7.2'
/** The PHP lines setup-php installs at or above COMPOSER_MIN_PHP, oldest first. */
export const PHP_LINES = ['7.2', '7.3', '7.4', '8.0', '8.1', '8.2', '8.3', '8.4', '8.5'] as const

/** Stands for "the newest patch" of a line, which is what setup-php installs. */
const NEWEST_PATCH = 9999

type Version = [number, number, number]

const compare = (a: Version, b: Version) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2]

function parseVersion(text: string): { version: Version; parts: number } | null {
  const match = /^v?(\d+)(?:\.(\d+))?(?:\.(\d+))?(?:\.\d+)?$/.exec(text.replace(/@\w+$/, ''))
  if (!match) return null
  const parts = match[3] !== undefined ? 3 : match[2] !== undefined ? 2 : 1
  return {
    version: [Number(match[1]), Number(match[2] ?? 0), Number(match[3] ?? 0)],
    parts,
  }
}

type Test = (v: Version) => boolean

const range =
  (low: Version, high: Version | null): Test =>
  (v) =>
    compare(v, low) >= 0 && (high === null || compare(v, high) < 0)

/** One constraint atom (`>=7.4`, `^8.1`, `~7.4.0`, `8.*`, `7.4.3`), null when unreadable. */
function atom(text: string): Test | null {
  if (text === '*' || text === '') return () => true
  const wildcard = /^v?(\d+)(?:\.(\d+))?\.\*$/.exec(text)
  if (wildcard) {
    const major = Number(wildcard[1])
    if (wildcard[2] === undefined) return range([major, 0, 0], [major + 1, 0, 0])
    const minor = Number(wildcard[2])
    return range([major, minor, 0], [major, minor + 1, 0])
  }
  const op = /^(>=|<=|>|<|!=|==|=|\^|~)?\s*(.+)$/.exec(text)
  const parsed = op?.[2] ? parseVersion(op[2]) : null
  if (!op || !parsed) return null
  const { version: x, parts } = parsed
  switch (op[1]) {
    case '>=':
      return (v) => compare(v, x) >= 0
    case '>':
      return (v) => compare(v, x) > 0
    case '<=':
      return (v) => compare(v, x) <= 0
    case '<':
      return (v) => compare(v, x) < 0
    case '!=':
      return (v) => compare(v, x) !== 0
    case '^':
      if (x[0] > 0) return range(x, [x[0] + 1, 0, 0])
      if (x[1] > 0) return range(x, [0, x[1] + 1, 0])
      return range(x, [0, 0, x[2] + 1])
    case '~':
      // `~7` and `~7.4` stop at the next major, `~7.4.3` at the next minor.
      return parts < 3 ? range(x, [x[0] + 1, 0, 0]) : range(x, [x[0], x[1] + 1, 0])
    default:
      return (v) => compare(v, x) === 0
  }
}

/** A composer version constraint as a test, null when Hinomi cannot read it. */
export function composerConstraint(text: string): Test | null {
  const alternatives = text.split(/\s*\|\|?\s*/).map((alternative) => {
    const hyphen = /^(\S+)\s+-\s+(\S+)$/.exec(alternative.trim())
    if (hyphen?.[1] && hyphen[2]) {
      const low = parseVersion(hyphen[1])
      const high = parseVersion(hyphen[2])
      if (!low || !high) return null
      // `1.0 - 2.0` takes every 2.0.x; `1.0 - 2.0.3` stops at 2.0.3.
      const top: Version =
        high.parts === 3
          ? high.version
          : high.parts === 2
            ? [high.version[0], high.version[1] + 1, 0]
            : [high.version[0] + 1, 0, 0]
      return (v: Version) =>
        compare(v, low.version) >= 0 &&
        (high.parts === 3 ? compare(v, top) <= 0 : compare(v, top) < 0)
    }
    const atoms = alternative
      .trim()
      .replace(/(>=|<=|>|<|!=|==|=|\^|~)\s+/g, '$1')
      .split(/[\s,]+/)
      .filter((part) => part !== '')
      .map(atom)
    if (atoms.some((test) => test === null)) return null
    return (v: Version) => atoms.every((test) => test?.(v) ?? false)
  })
  if (alternatives.some((test) => test === null)) return null
  return (v) => alternatives.some((test) => test?.(v) ?? false)
}

const lineVersion = (line: string): Version => {
  const [major = 0, minor = 0] = line.split('.').map(Number)
  return [major, minor, NEWEST_PATCH]
}

export interface PhpChoice {
  version: string
  /** Why composer cannot run for the project, null when it can. */
  problem: string | null
}

/**
 * The PHP line for the project's composer.json text: `config.platform.php` when set (composer
 * then resolves as that PHP, so it only has to run composer: at least COMPOSER_MIN_PHP), else
 * the lowest of PHP_LINES whose newest patch `require.php` allows, else DEFAULT_PHP_VERSION.
 * `problem` says why composer cannot run for the project when `require.php` allows none of
 * them; `version` is then the default, so the toolchain still sets up.
 */
export function choosePhp(composerJson: string | null): PhpChoice {
  const fallback: PhpChoice = { version: DEFAULT_PHP_VERSION, problem: null }
  if (composerJson === null) return fallback
  let data: unknown
  try {
    data = parseJsonFile(composerJson).data
  } catch {
    // Unreadable composer.json: the default, and composer itself will say what is wrong.
    return fallback
  }
  if (!isJsonObject(data)) return fallback
  const config = isJsonObject(data.config) ? data.config : null
  const platform = config && isJsonObject(config.platform) ? config.platform.php : undefined
  if (typeof platform === 'string') {
    const parsed = parseVersion(platform.trim())
    if (parsed) {
      const line = `${parsed.version[0]}.${parsed.version[1]}`
      const below = compare(lineVersion(line), lineVersion(COMPOSER_MIN_PHP)) < 0
      return { version: below ? COMPOSER_MIN_PHP : line, problem: null }
    }
  }
  const require = isJsonObject(data.require) ? data.require.php : undefined
  // `*` names no PHP at all: the default, not the oldest line.
  if (typeof require !== 'string' || !/\d/.test(require)) return fallback
  const test = composerConstraint(require.trim())
  if (!test) return fallback
  const line = PHP_LINES.find((candidate) => test(lineVersion(candidate)))
  if (line) return { version: line, problem: null }
  return {
    version: DEFAULT_PHP_VERSION,
    problem: `composer.json requires PHP ${require.slice(0, 60)}, which the newest patch of no PHP line from ${PHP_LINES[0]} to ${PHP_LINES.at(-1) ?? ''} satisfies (composer needs PHP ${COMPOSER_MIN_PHP}.5 or later)`,
  }
}
