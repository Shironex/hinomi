import type { FindingTier } from '@hinomi/shared'
import type { FindingEventRow, FixRunRow } from '../db/schema.js'
import type { SecretBox } from '../crypto/secret-box.js'
import type { Repositories } from '../repository/index.js'
import {
  CARRIED_OVER_EVENT,
  findingChangesSince,
  isMovedToGuard,
  listRankedFindings,
  tierOf,
  type RankedFinding,
  type ScanLogger,
  type ScanSummary,
} from '../scan/index.js'
import { ChannelNotFoundError, createChannelStore, type ResolvedChannel } from './channels.js'
import { publicFetch } from '../net/public-fetch.js'
import type { ScanBatch } from './chat-format.js'
import { defaultSleep, deliver, DeliveryError, type DeliverOptions } from './deliver.js'
import { createSmtpSender, emailContent, type MailSender } from './email.js'
import { eventsOf, isEnabled } from './fix-run-events.js'
import { fixRunEmail, fixRunMessage, type FixRunMessage } from './fix-run-format.js'
import {
  markSent,
  pruneFixRunState,
  readFixRunState,
  wasSent,
  writeFixRunState,
} from './fix-run-state.js'
import {
  digestSummary,
  exposureUrl,
  immediateSummary,
  limitDigest,
  sampleItem,
  SUMMARY_THRESHOLD,
  SUMMARY_TOP,
  summaryCounts,
  summaryText,
  type MessageType,
  type SummaryCounts,
} from './format.js'
import {
  buildItem,
  isMessageFinding,
  meetsMinimum,
  type ItemEvent,
  type MessageFinding,
  type NotificationItem,
} from './items.js'
import {
  fixRunRequest,
  isHttpChannel,
  scanRequests,
  type HttpChannel,
  type OutboundContext,
} from './outbound.js'
import { vapidKeys, vapidSubject, type VapidKeys } from './web-push.js'
import { readFixRunEvents, readNotifySettings } from './settings.js'
import { isPrimed, pruneState, readState, writeState, type NotifyState } from './state.js'
import { currentTime } from '@hinomi/shared'

export interface NotifierOptions {
  repositories: Repositories
  /** Needed to encrypt webhook URLs. Without it they are stored in clear text. */
  secretBox?: SecretBox | null
  /**
   * Replaces both ways of posting (tests). By default a channel that allows private addresses
   * posts with the global fetch, every other one through `publicFetch` (public addresses only).
   */
  fetch?: typeof fetch
  /** Replaces only the public addresses way of posting (tests). */
  publicFetch?: typeof fetch
  now?: () => Date
  log?: ScanLogger
  /** Waits between delivery retries. Tests replace it. */
  sleep?: (ms: number) => Promise<void>
  /** Sends email channels. Defaults to SMTP through nodemailer; tests inject a recorder. */
  mailSender?: MailSender
  /** Overrides for the retry policy (tests). */
  delivery?: Pick<
    DeliverOptions,
    'maxAttempts' | 'baseDelayMs' | 'maxBackoffMs' | 'maxRetryAfterMs' | 'timeoutMs'
  >
}

export interface TestResult {
  ok: boolean
  /** Why it failed. Never contains the webhook URL. */
  error?: string
}

const DAY_MS = 24 * 60 * 60 * 1000

/** Why web push cannot send while the sealed VAPID key has no secret key to open it. */
const WEB_PUSH_SECRET_MISSING =
  'HINOMI_SECRET_KEY is not set, so the web push key cannot be read. Set it again to send web push.'

/** Why the web push key cannot be handed out. */
export type WebPushKeyProblem = 'secret_key_missing' | 'unavailable'

/** Why a web push channel was turned off after the VAPID key was replaced. */
const WEB_PUSH_KEY_CHANGED =
  'The web push key changed because HINOMI_SECRET_KEY changed. Remove this channel and add the browser again.'
const silent: ScanLogger = { info() {}, warn() {}, error() {} }

/** Event types in the finding history that a digest reports, and what they mean. */
const DIGEST_EVENTS: Record<string, ItemEvent> = {
  opened: 'opened',
  reopened: 'reopened',
  fixed: 'fixed',
  resolved: 'resolved',
  snooze_expired: 'expired',
  acceptance_expired: 'expired',
  escalated: 'escalated',
}

/**
 * Not reported, but they end a story: a finding dismissed upstream, one whose check was turned
 * off, or a guard row that took the snooze or acceptance of the blind spot row it replaced, must
 * not be announced as new.
 */
const SILENCING_EVENTS: ReadonlySet<string> = new Set([
  'dismissed_upstream',
  'turned_off',
  CARRIED_OVER_EVENT,
])

/** Events a message announces right away: a new or reopened finding, or a guard escalation. */
const isAnnouncement = (type: string) =>
  type === 'opened' || type === 'reopened' || type === 'escalated'

const ANNOUNCED_AS: ReadonlyMap<string, ItemEvent> = new Map([
  ['opened', 'opened'],
  ['reopened', 'reopened'],
  ['escalated', 'escalated'],
])

/**
 * True when a finding needs a message right away: a critical or high advisory, any blind spot,
 * or a guard at `fail` (decision Q14: warn goes to the digest), on something that is deployed.
 * A guard must also be running: a stopped deployment's guard waits for the digest. A released
 * desktop app's advisory goes to the digest unless it is critical (decision Q18).
 */
function isImmediate(ranked: RankedFinding): ranked is MessageFinding {
  if (!isMessageFinding(ranked)) return false
  // The lockfile is already patched: GitHub's alert is stale, nothing to announce.
  if (ranked.patchedInLockfile) return false
  if (ranked.state !== 'open' && ranked.state !== 'fixing') return false
  if (ranked.reach === 'released') {
    // Dev dependencies are not shipped in an installer.
    return (
      ranked.kind === 'advisory' && ranked.factors.runtime && ranked.factors.severity === 'critical'
    )
  }
  if (ranked.deployments.length === 0) return false
  if (ranked.kind === 'blind_spot') return true
  if (ranked.kind === 'guard') return ranked.guardLevel === 'fail' && ranked.factors.deployed
  return ranked.factors.severity === 'critical' || ranked.factors.severity === 'high'
}

/**
 * Sends notifications about findings to every kind of channel (Discord, Slack,
 * ntfy, Gotify, Telegram, generic webhook, email). Self
 * contained: the scheduler calls `handleScanFinished` after every scan and
 * `sendDigest` once a day (see `msUntilNextDigest`).
 */
export function createNotifier(options: NotifierOptions) {
  const { repositories } = options
  const now = options.now ?? (() => currentTime())
  const log = options.log ?? silent
  const channels = createChannelStore(repositories.settings, options.secretBox ?? null, {
    // A subscription is checked against the key browsers subscribe with now.
    webPushKey: () => {
      const vapid = currentVapid()
      return 'problem' in vapid ? null : vapid.keys.publicKey
    },
  })
  const delivery: DeliverOptions = {
    fetch: options.fetch ?? fetch,
    publicFetch: options.publicFetch ?? options.fetch ?? publicFetch,
    now,
    sleep: options.sleep ?? defaultSleep,
    log,
    ...options.delivery,
  }
  const sendMail =
    options.mailSender ??
    createSmtpSender({
      log,
      sleep: delivery.sleep,
      ...(delivery.maxAttempts !== undefined && { maxAttempts: delivery.maxAttempts }),
      ...(delivery.baseDelayMs !== undefined && { baseDelayMs: delivery.baseDelayMs }),
    })

  /**
   * The VAPID keys, or why web push cannot send. When the old pair could not be decrypted and a
   * new one replaced it, every web push channel was subscribed under the old key and can never be
   * delivered to again: they are turned off with the reason.
   */
  function currentVapid(): { keys: VapidKeys } | { problem: string; code: WebPushKeyProblem } {
    const state = vapidKeys(repositories.settings, options.secretBox ?? null)
    if (state.kind === 'secret-missing') {
      return { problem: WEB_PUSH_SECRET_MISSING, code: 'secret_key_missing' }
    }
    if (state.kind === 'unavailable') {
      return { problem: 'The web push key cannot be read.', code: 'unavailable' }
    }
    if (state.rotated) {
      const count = channels.disableKind('webpush', WEB_PUSH_KEY_CHANGED)
      log.warn('the web push key could not be decrypted and was replaced', {
        channelsTurnedOff: count,
      })
    }
    return { keys: state.keys }
  }

  /** What a request needs besides the message; the VAPID keys are read only for web push. */
  function outboundContext(channel: HttpChannel): OutboundContext {
    if (channel.kind !== 'webpush') return { sentAt: now(), webPush: null }
    const vapid = currentVapid()
    if ('problem' in vapid) return { sentAt: now(), webPush: null, webPushProblem: vapid.problem }
    const { publicBaseUrl } = readNotifySettings(repositories.settings)
    return { sentAt: now(), webPush: { keys: vapid.keys, subject: vapidSubject(publicBaseUrl) } }
  }

  // One send at a time: the sent-state is read, then written after the awaits.
  let queue: Promise<unknown> = Promise.resolve()
  function exclusive<T>(task: () => Promise<T>): Promise<T> {
    const run = queue.then(task, task)
    queue = run.catch(() => undefined)
    return run
  }

  function rankedById(): Map<number, RankedFinding> {
    return new Map(listRankedFindings(repositories).map((r) => [r.finding.id, r]))
  }

  /** What a summary adds to a message: the lines under the headline, the counts and the link. */
  interface SummaryExtra {
    details: string[]
    counts: SummaryCounts
    link: string | null
  }

  /** Posts items to one channel in as many messages as the kind needs; `onSent` gets each delivered batch. */
  async function send(
    channel: ResolvedChannel,
    type: MessageType,
    items: NotificationItem[],
    summary: string,
    onSent: (batch: NotificationItem[]) => void = () => {},
    omitted = 0,
    extra?: SummaryExtra,
  ): Promise<void> {
    if (!isHttpChannel(channel)) {
      // resolve() only yields email channels whose settings could be read.
      if (!channel.email) return
      await sendMail(channel.email, {
        from: channel.email.from,
        to: channel.email.to,
        ...emailContent(type, items, summary, omitted, extra?.details),
      })
      onSent(items)
      return
    }
    const batch: ScanBatch = {
      type,
      items,
      summary,
      omitted,
      details: extra?.details ?? [],
      link:
        items.length === 1 && type !== 'summary' ? (items[0]?.url ?? null) : (extra?.link ?? null),
    }
    const webhookExtra = extra ? { counts: extra.counts, link: extra.link } : {}
    let offset = 0
    for (const request of scanRequests(channel, batch, outboundContext(channel), webhookExtra)) {
      await deliver(request.target, request.body, delivery)
      onSent(items.slice(offset, offset + request.items))
      offset += request.items
    }
  }

  function failed(channel: ResolvedChannel, what: string, error: unknown): void {
    log.warn('could not send to a notification channel', {
      what,
      channel: channel.name,
      channelId: channel.id,
      error: error instanceof Error ? error.message : 'unknown error',
    })
    // The browser unsubscribed or the subscription expired: it will never work again.
    const gone = error instanceof DeliveryError && [403, 404, 410].includes(error.status ?? 0)
    if (channel.kind !== 'webpush' || !gone || !channel.enabled) return
    try {
      channels.disable(
        channel.id,
        'The browser is no longer subscribed. Remove this channel and add the browser again.',
      )
    } catch (failure) {
      // Removed while it was being sent to: nothing to turn off, and the other channels go on.
      if (failure instanceof ChannelNotFoundError) return
      throw failure
    }
    log.warn('a web push subscription is gone, its channel is turned off', {
      channel: channel.name,
      channelId: channel.id,
    })
  }

  /** The latest opened, reopened or escalated event of a finding: what an announcement is about. */
  function announcementEvent(findingId: number): FindingEventRow | undefined {
    return repositories.findings.listEvents(findingId).find((e) => isAnnouncement(e.type))
  }

  /** One finding to announce after a scan, with what orders and counts it. */
  interface Pending {
    item: NotificationItem
    eventId: number
    rank: number
    tier: FindingTier
  }

  /** New, reopened and escalated findings of a scan that need a message, highest rank first. */
  function pendingAnnouncements(summary: ScanSummary, baseUrl: string | null): Pending[] {
    // A dismissal never seen before emits `opened` first: the dismissal in the same summary wins.
    const dismissed = new Set(
      summary.changes.filter((c) => c.change === 'dismissed_upstream').map((c) => c.findingId),
    )
    const candidates = summary.changes.filter(
      (c) => isAnnouncement(c.change) && !dismissed.has(c.findingId),
    )
    if (candidates.length === 0) return []

    const ranked = rankedById()
    const pending: Pending[] = []
    const seen = new Set<number>()
    for (const change of candidates) {
      if (seen.has(change.findingId)) continue
      seen.add(change.findingId)
      const found = ranked.get(change.findingId)
      const event = announcementEvent(change.findingId)
      if (!found || !event || !isImmediate(found)) continue
      pending.push({
        item: buildItem(found, ANNOUNCED_AS.get(event.type) ?? 'opened', baseUrl),
        eventId: event.id,
        rank: found.rank,
        tier: tierOf(found),
      })
    }
    return pending.sort((a, b) => b.rank - a.rank || a.item.findingId - b.item.findingId)
  }

  /**
   * Announces a scan's items on one channel. Its first scan, and any scan with
   * more than SUMMARY_THRESHOLD items for it, gets one summary (counts per tier
   * and severity, the top SUMMARY_TOP items, the exposure view link) instead of
   * a message per item. Each delivered message is recorded per finding at once,
   * so a stop in the middle of a long send loses nothing.
   */
  async function announce(
    channel: ResolvedChannel,
    pending: readonly Pending[],
    state: NotifyState,
    baseUrl: string | null,
  ): Promise<void> {
    const sent = (state.immediate[channel.id] ??= {})
    const todo = pending.filter(
      (p) =>
        meetsMinimum(p.item.severity, channel.minSeverity) &&
        sent[String(p.item.findingId)] !== p.eventId,
    )
    if (todo.length === 0) return
    const eventIds = new Map(todo.map((p) => [p.item.findingId, p.eventId]))
    const record = (batch: readonly NotificationItem[]) => {
      const sentAt = (state.sentAt[channel.id] ??= {})
      for (const item of batch) {
        sent[String(item.findingId)] = eventIds.get(item.findingId) ?? 0
        sentAt[String(item.findingId)] = now().getTime()
      }
      writeState(repositories.settings, state)
    }
    const firstScan = !isPrimed(state, channel.id)
    try {
      if (!firstScan && todo.length <= SUMMARY_THRESHOLD) {
        const items = todo.map((p) => p.item)
        await send(channel, 'immediate', items, immediateSummary(items), record)
        return
      }
      const top = todo.slice(0, SUMMARY_TOP)
      const counts = summaryCounts(todo.map((p) => ({ tier: p.tier, severity: p.item.severity })))
      const link = exposureUrl(baseUrl)
      const { headline, lines } = summaryText(counts, { firstScan, shown: top.length, link })
      let recorded = false
      await send(
        channel,
        'summary',
        top.map((p) => p.item),
        headline,
        () => {
          // The summary stands for every item: all of them are announced once it is delivered.
          if (recorded) return
          recorded = true
          record(todo.map((p) => p.item))
        },
        todo.length - top.length,
        { details: lines, counts, link },
      )
    } catch (error) {
      // Not recorded as sent: the daily digest still carries it.
      failed(channel, firstScan ? 'first scan summary' : 'immediate message', error)
    }
  }

  async function notifyImmediate(summary: ScanSummary): Promise<void> {
    const enabled = channels.resolve({ onlyEnabled: true })
    if (enabled.length === 0) return
    const state = pruneState(readState(repositories.settings), new Set(enabled.map((c) => c.id)))
    try {
      const { publicBaseUrl } = readNotifySettings(repositories.settings)
      const pending = pendingAnnouncements(summary, publicBaseUrl)
      if (pending.length === 0) return
      for (const channel of enabled) await announce(channel, pending, state, publicBaseUrl)
    } finally {
      // Every enabled channel has been through a scan now: later scans announce item by item.
      for (const channel of enabled) state.primed[channel.id] ??= now().getTime()
      writeState(repositories.settings, state)
    }
  }

  /** Items a channel's digest covers: changes since its last digest, minus what was announced already. */
  function digestItems(
    channel: ResolvedChannel,
    since: Date,
    state: NotifyState,
    ranked: Map<number, RankedFinding>,
    baseUrl: string | null,
  ): NotificationItem[] {
    const items: NotificationItem[] = []
    for (const { finding, events } of findingChangesSince(repositories, since)) {
      const relevant = events.filter((e) => e.type in DIGEST_EVENTS || SILENCING_EVENTS.has(e.type))
      const first = relevant[0]
      const last = relevant.at(-1)
      const found = ranked.get(finding.id)
      // Coverage notes are not news: they show in the app, never in a message.
      if (!first || !last || !found || !isMessageFinding(found)) continue
      if (found.patchedInLockfile) continue
      if (SILENCING_EVENTS.has(last.type)) continue
      // A blind spot row the archived_deployed guard took over was not fixed: nothing to report.
      if (last.type === 'resolved' && isMovedToGuard(last.data)) continue
      const event = DIGEST_EVENTS[last.type] as ItemEvent
      // Opened and gone again within the window: nothing changed on net.
      if (first.type === 'opened' && (event === 'fixed' || event === 'resolved')) continue
      if (
        isAnnouncement(last.type) &&
        state.immediate[channel.id]?.[String(finding.id)] === last.id
      )
        continue
      const item = buildItem(found, event, baseUrl)
      if (meetsMinimum(item.severity, channel.minSeverity)) items.push(item)
    }
    return items
  }

  async function notifyDigest(): Promise<void> {
    const enabled = channels.resolve({ onlyEnabled: true })
    const at = now()
    const state = pruneState(readState(repositories.settings), new Set(enabled.map((c) => c.id)))
    if (enabled.length === 0) {
      writeState(repositories.settings, state)
      return
    }
    const ranked = rankedById()
    const { publicBaseUrl } = readNotifySettings(repositories.settings)

    for (const channel of enabled) {
      const since = new Date((state.digestSince[channel.id] ?? at.getTime() - DAY_MS) + 1)
      const items = digestItems(channel, since, state, ranked, publicBaseUrl)
      if (items.length > 0) {
        const { shown, omitted } = limitDigest(items)
        try {
          await send(
            channel,
            'digest',
            shown,
            digestSummary(shown.length, items.length),
            undefined,
            omitted,
          )
        } catch (error) {
          failed(channel, 'daily digest', error)
          continue // keep digestSince: the next digest covers this period too
        }
      }
      state.digestSince[channel.id] = at.getTime()
      writeState(repositories.settings, state)
    }
  }

  /** Posts one fix run message to one channel in the channel's own form. */
  async function sendFixRun(channel: ResolvedChannel, message: FixRunMessage): Promise<void> {
    if (isHttpChannel(channel)) {
      const request = fixRunRequest(channel, message, outboundContext(channel))
      await deliver(request.target, request.body, delivery)
    } else if (channel.email) {
      await sendMail(channel.email, {
        from: channel.email.from,
        to: channel.email.to,
        ...fixRunEmail(message),
      })
    }
  }

  /**
   * Announces what a changed fix run calls for (see fix-run-events.ts), on every enabled
   * channel, right away: fix events are rare and a person is waiting on them, so they skip the
   * scan batching and the digest. Events that are switched off are skipped and not recorded.
   * Each (run, event, channel) is sent once; the record is written as soon as it is delivered.
   */
  async function notifyFixRun(run: FixRunRow): Promise<void> {
    const switches = readFixRunEvents(repositories.settings)
    const due = eventsOf(run).filter((event) => isEnabled(event, switches))
    if (due.length === 0) return
    const enabled = channels.resolve({ onlyEnabled: true })
    if (enabled.length === 0) return
    const repo = repositories.repos.get(run.repoId)
    if (!repo) return
    const { publicBaseUrl } = readNotifySettings(repositories.settings)
    const state = readFixRunState(repositories.settings)
    pruneFixRunState(state, (id) => repositories.fixRuns.get(id) !== undefined)
    for (const channel of enabled) {
      const open = due.filter((event) => !wasSent(state, run.id, event, channel.id))
      // A PR that opens as a draft because its checks fail is one story: one message, both recorded.
      const merged = open.includes('pr_opened') && open.includes('checks_failing')
      for (const event of open) {
        if (event === 'checks_failing' && merged) continue
        try {
          await sendFixRun(channel, fixRunMessage(event, run, repo, publicBaseUrl))
          markSent(state, run.id, event, channel.id)
          if (event === 'pr_opened' && merged) markSent(state, run.id, 'checks_failing', channel.id)
        } catch (error) {
          // Not recorded: the run's next change tries this channel again.
          failed(channel, `fix run ${event}`, error)
        }
        writeFixRunState(repositories.settings, state)
      }
    }
  }

  return {
    /** Manage channels (add, update, remove, list masked). */
    channels,

    /** Call after every finished scan. Never throws. */
    handleScanFinished(summary: ScanSummary): Promise<void> {
      return exclusive(async () => {
        try {
          await notifyImmediate(summary)
        } catch (error) {
          log.error('notifications for a finished scan failed', {
            error: error instanceof Error ? error.message : 'unknown error',
          })
        }
      })
    },

    /** Call after a fix run changed (see `fixRuns.onChanged`). Never throws. */
    handleFixRunChanged(run: FixRunRow): Promise<void> {
      return exclusive(async () => {
        try {
          await notifyFixRun(run)
        } catch (error) {
          log.error('notifications for a fix run failed', {
            runId: run.id,
            error: error instanceof Error ? error.message : 'unknown error',
          })
        }
      })
    },

    /** Sends everything else that changed since each channel's last digest, if anything did. Never throws. */
    sendDigest(): Promise<void> {
      return exclusive(async () => {
        try {
          await notifyDigest()
        } catch (error) {
          log.error('the daily digest failed', {
            error: error instanceof Error ? error.message : 'unknown error',
          })
        }
      })
    },

    /**
     * The VAPID public key browsers subscribe with, made on first use, and made again (turning
     * the old web push channels off) when the stored one no longer decrypts. Otherwise why not.
     */
    webPushKey(): { publicKey: string } | { problem: string; code: WebPushKeyProblem } {
      const vapid = currentVapid()
      return 'problem' in vapid ? vapid : { publicKey: vapid.keys.publicKey }
    },

    /** Sends a sample message to one channel, enabled or not. Throws ChannelNotFoundError for an unknown id. */
    sendTest(channelId: string): Promise<TestResult> {
      return exclusive(async () => {
        const channel = channels.resolve().find((c) => c.id === channelId)
        if (!channel) throw new ChannelNotFoundError(channelId)
        const { publicBaseUrl } = readNotifySettings(repositories.settings)
        try {
          await send(channel, 'test', [sampleItem(publicBaseUrl)], 'Hinomi test message')
          return { ok: true }
        } catch (error) {
          failed(channel, 'test message', error)
          return { ok: false, error: error instanceof Error ? error.message : 'unknown error' }
        }
      })
    },
  }
}

export type Notifier = ReturnType<typeof createNotifier>
