import type { ArchivedRepoEntry, GuardEvidence } from '@hinomi/shared'
import { describe, expect, it } from 'vitest'
import { evidenceSummary } from './guard-meta'

const entry = (id: number, over: Partial<ArchivedRepoEntry> = {}): ArchivedRepoEntry => ({
  repoId: id,
  repo: `kestrel-co/repo-${id}`,
  renamedTo: null,
  archived: false,
  pushedAt: null,
  result: 'pass',
  reason: null,
  turnedOff: false,
  ...over,
})

const archived = (...repos: ArchivedRepoEntry[]): GuardEvidence => ({
  check: 'archived_deployed',
  repos,
  reason: null,
})

describe('evidenceSummary for archived_deployed', () => {
  it('names the repo that could not be read when none is archived and the level is unknown', () => {
    const unknown = entry(2, { archived: null, result: 'unknown', reason: 'Access was lost.' })
    expect(evidenceSummary(archived(entry(1), unknown), 'unknown')).toBe('Access was lost.')
  })

  it('still says none archived when every repo passes', () => {
    expect(evidenceSummary(archived(entry(1), entry(2)), 'pass')).toBe('2 repos, none archived')
  })

  it('leads with an archived repo', () => {
    const bad = entry(2, { archived: true, result: 'fail' })
    expect(evidenceSummary(archived(entry(1), bad), 'fail')).toBe('kestrel-co/repo-2 is archived')
  })
})
