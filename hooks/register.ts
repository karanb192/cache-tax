import type { EngineInterface, Register } from 'claude-code'
import { statusIcons } from './status-icons'
import type { CacheTaxStatus } from '../types'

const TTL_MS = 60 * 60 * 1000
const SHORT_TTL_MS = 5 * 60 * 1000
/** A five-minute cache write costs 1.25 times base input and a one-hour write twice it; the table holds the one-hour rate. */
const SHORT_WRITE_SHARE = 0.625
const PING_AFTER_MS = 50 * 60 * 1000
const MIN_PING_MS = 60 * 1000
const STATUS_REFRESH_MS = 60 * 1000
const MAX_RETRIES = 3
const AUTO_WARM_MS = 3 * 60 * 60 * 1000
const DEFAULT_WINDOW_MS = 6 * 60 * 60 * 1000
const MAX_WINDOW_MS = 168 * 60 * 60 * 1000
const BIG_TOKENS = 50000
/** A warm ping reads the prefix and writes only its own message: a write of this share of the read or more means the prefix broke. */
const WARM_WRITE_SHARE = 0.1
const DEFAULT_PING_FLOOR = 2
const DEFAULT_RESERVE_PCT = 15
const DEFAULT_CEILING_USD = 20
/** A weekly figure moves slowly; a five-hour one does not. Readings older than these are not trusted to allow a send. */
const WEEKLY_READING_MS = 6 * 60 * 60 * 1000
const FIVE_HOUR_READING_MS = 30 * 60 * 1000
const PING_PROMPT = 'Reply with the single word: warm'
const KEY_DEADLINE = 'deadline'
const KEY_EVERY = 'every'
const KEY_GUARD = 'guard'
const KEY_ACKED = 'acked'
const KEY_WARM = 'warm'
// The stored refusal names the last response, which a resumed process rebuilds from whole seconds and the running one
// stamps at turn.complete: the same moment, matched within this. Request times differ by the response's own length.
const ACK_SLACK_MS = 60 * 1000
const KEY_ALWAYS = 'always'
const KEEP_LABEL = "Don't send"
const MOVED_TEXT = 'cache-tax: the conversation changed while the question was open, so this was not sent. Send it again.'
const SEND_LABEL = 'Send anyway'
/** What a model lookup that threw stands for: the model is unknown, unlike a host that answers with none. */
const LOOKUP_FAILED = Symbol('lookup failed')

// Prompts no person sent, so nobody could send them again after a refusal. Every
// other origin, including sdk, unclassified and the owner's own Slack or channel
// messages, may carry a person's words and keeps the guard.
const UNATTENDED = new Set(['task-notification', 'scheduled-trigger', 'peer', 'peer-send-message', 'projects-relay', 'coordinator', 'observer', 'observer-activity'])

const LONG_PROMPT_TOKENS = 100000

type Price = [number, number, number]

// $ per million tokens, [cache read, 1h cache write, output], list prices December 2026.
// A model is priced only when its id, less the spellings familyOf() strips, is one of these keys: a version this
// table does not list gets no price, never the row of an older one.
const OPUS_4_5: Price = [0.5, 10, 25]
const OPUS_4: Price = [1.5, 30, 75]
const SONNET_4: Price = [0.3, 6, 15]
const HAIKU_3_5: Price = [0.08, 1.6, 4]
const PRICES: Record<string, Price> = {
  'fable-5-2': [0.2, 16, 40],
  'mythos-5-2': [0.2, 16, 40],
  'fable-5-1': [0.25, 20, 50],
  'mythos-5-1': [0.25, 20, 50],
  'fable-5': [1, 20, 50],
  'mythos-5': [1, 20, 50],
  'opus-5-6': [0.2, 8, 20],
  'opus-5-5': [0.2, 8, 20],
  'opus-5': [0.5, 10, 25],
  'opus-4-8': OPUS_4_5,
  'opus-4-7': OPUS_4_5,
  'opus-4-6': OPUS_4_5,
  'opus-4-5': OPUS_4_5,
  'opus-4-1': OPUS_4,
  'opus-4-0': OPUS_4,
  'opus-4': OPUS_4,
  'sonnet-5-6': [0.1, 4, 10],
  'sonnet-5-5': [0.1, 4, 10],
  'sonnet-5': [0.2, 4, 10],
  'sonnet-4-6': SONNET_4,
  'sonnet-4-5': SONNET_4,
  'sonnet-4-0': SONNET_4,
  'sonnet-4': SONNET_4,
  'haiku-5-5': [0.01, 0.2, 0.5],
  'haiku-4-5': [0.1, 2, 5],
  '3-5-haiku': HAIKU_3_5,
  '3-5-haiku-latest': HAIKU_3_5,
  'haiku-3-5': HAIKU_3_5,
}

// A request whose prompt, cache reads and writes included, is over 100k tokens pays these instead.
const LONG_PRICES: Record<string, Price> = {
  'haiku-5-5': [0.05, 1, 2.5],
}

// Bedrock bills by endpoint, and the id's prefix names it (AWS price list, December 2026): a global profile at list
// price, a region's own endpoint or a geography's profile 10% over it from the 4.5 models on, GovCloud 20% over it.
// Any other prefix is an id the table does not know, which gets no price.
const BEDROCK = /^(?:(us|us-gov|eu|jp|au|apac|global)\.)?anthropic\./
const REGIONAL_RATE = 1.1
const GOVCLOUD_RATE = 1.2
const NO_REGIONAL_PREMIUM = new Set(['opus-4-1', 'opus-4-0', 'opus-4', 'sonnet-4-0', 'sonnet-4', '3-5-haiku', '3-5-haiku-latest', 'haiku-3-5'])

/**
 * `byTimer` marks a lifetime shorter than the last one reported that a ping timer's read alone has named
 * (keepShorterLifetime). The clock follows it; the guard does not let a send through on the lower price it brings.
 */
export type CacheReport = { ttlMs: number; expiresAt: number; asOf: number; empty?: boolean; byTimer?: boolean }
type PingRecord = { at: number; read: number; write: number; input: number; output: number; usd: number | null; warm: boolean }
/**
 * A cold write this session paid. `seq` is the turn's place among main requests (State.mainSeq), which orders the
 * writes where their times tie. `causes` is what Claude Code named as the likely causes of its latest cache miss, in
 * the usage read of the turn that paid: empty when its report named none, and null when it sent no cache report or
 * when something else was sent before that read came back, so the latest miss may no longer be this turn's.
 */
type Miss = { at: number; seq: number; tokens: number; usd: number | null; causes: string[] | null }
/** warn, or refuse once when the cold-write estimate is at least this many dollars; 0 refuses any. */
type GuardMode = 'warn' | number
/** `/cache-tax guard limits`: ask only when a plan window has the reserve or less left, or the rewrite reaches the ceiling. */
export type Limits = { reservePct: number; ceilingUsd: number; fableMythos: boolean }
/**
 * One plan-limit figure a usage read reported: dated by the request behind it (0 when it has no date) and numbered by
 * when its read began, so a read that finishes late cannot displace a newer one.
 */
export type PlanWindow = { kind: 'seven_day' | 'five_hour'; percentUsed: number; resetsAt: number; at: number; seq: number }
/** Where the state shows: the band above the prompt or the status entry. There is no hidden mode: pings cost tokens, so the screen always says when they run. */
export type Display = 'band' | 'status'

export const displayOf = (options: Readonly<Record<string, unknown>>): Display =>
  options.display === 'status' ? 'status' : 'band'

/** Reads the "rowWhenOff" option: only "on" keeps the row while keepwarm is off. */
export const rowWhenOffFrom = (options: Readonly<Record<string, unknown>> | undefined): boolean => options?.rowWhenOff === 'on'

export type State = {
  display: Display
  /** The "Row with keepwarm off" option: the row stays with no window open and says whether the cache is warm. */
  rowWhenOff: boolean
  hasBand: boolean
  sid: string
  deadline: number
  every: number
  always: boolean
  alwaysMs: number
  /** Bumped by each /keepwarm always: a store read of the setting from before it is stale. */
  alwaysGen: number
  commandGen: number
  windowGen: number
  storeWrites: Map<string, Promise<void>>
  lastRequestAt: number
  /**
   * The engine's last report of this conversation's cache, kept whole: its lifetime, and its expiry for the cache
   * clock the report was read at. `empty` is the engine saying that request left nothing cached; an expiry of 0
   * without it is a lifetime known with no expiry (a resume, a restored receipt). A request or ping after the report
   * moves the clock, and the expiry is then counted from it at the reported lifetime. Null until a report arrives:
   * the one-hour clock.
   */
  cache: CacheReport | null
  /**
   * Bumped as each read that publishes begins: the startup read, a turn's and a ping's. What a read brings
   * is ordered by that number, each part on its own. `usageLanded` is the last read that landed with a context size,
   * and a context size from a read that began before it is older news. `cacheLanded` is the last read whose cache
   * report was kept, and a report from a read that began before it is older news. A read that brings no context
   * size, or no report this mod can read, moves neither for that part, so it cannot silence an older read that
   * still holds the newest one.
   */
  usageSeq: number
  /**
   * Bumped as each main response and each main turn's end is first seen, before anything waits. A turn keeps the
   * cause Claude Code reports only if this still reads what the turn's end set once its usage read is back: nothing
   * else was sent in between, so the latest miss in that report is the turn's own.
   */
  mainSeq: number
  /**
   * The place (mainSeq) of the latest main turn whose end has begun its usage read. A turn held up before its own
   * read, at the shared switch's store read, can begin that read after a later turn's end has; its read then carries
   * a higher number than the later turn's and describes the later turn, so the number alone would call it the newest.
   */
  turnLanded: number
  /**
   * The place of the latest main turn whose end has taken its usage read. Only a turn no later one has reached this
   * point before may open a window for its cold write: an older turn's read coming back after says nothing about
   * the cache now. Kept apart from `usageLanded`, which orders reads: an overtaken turn's read is the newer read of
   * an older turn.
   */
  turnEnded: number
  /**
   * The shared always switch is read from the store as a turn ends. Each read is numbered as it begins, and one that
   * began before the last one applied is older news: another session may have turned the switch off in between.
   */
  alwaysRead: number
  alwaysLanded: number
  usageLanded: number
  cacheLanded: number
  /** When the last main turn's response ended: what a resumed process's seconds_since_last_response counts from. */
  lastResponseAt: number
  build: string
  restoredPingAt: number
  lastModel: string | null
  /**
   * Each word on the model is numbered when its evidence is taken, and `modelLanded` is the newest one written
   * (setModel). A model an event carries is written as the event arrives, before anything waits: a turn's end names
   * the model it ran on at once, so no later turn, slow read or failed read can keep it back. A lookup a decision is
   * made on at once (a send, the self-test, seating a session) is numbered as it is written. A ping's lookup is
   * numbered as it begins, since it is written after a wait. A request that names no model, such as an aborted
   * turn, writes nothing, so it silences no one.
   */
  modelSeq: number
  modelLanded: number
  /**
   * Bumped as anything begins that changes what the ping schedule rests on (the clock, the lifetime, the context size,
   * the model, the budget): a prompt on its way to a turn, a main request, a main turn's end, a compaction, a /model
   * switch, a ping timer firing, a conversation ending or being seated, resume fields. `settled` is the value it had
   * when the state was last whole. Only a main turn's end with usage makes it whole, by reading that usage in and
   * running to its last line with nothing else begun since and nothing else under way: it brings the context size, the
   * lifetime, the clock, the budget and the model together. A ping changes less, so it keeps a whole state whole and mends no other. One that failed part
   * way, was overtaken, or finished while another ran leaves the two apart until a turn ends clean. See settle.
   */
  epoch: number
  settled: number
  /** How many main turn ends and compactions of the main conversation are running their hook. */
  settling: number
  /**
   * The model this conversation's cache was last written on: the one named by a main turn's end that settled.
   * `lastModel` also follows a model that was only looked up, at a send that was then declined or as a ping timer
   * fired, and that wrote nothing. Null until a turn of this conversation has ended in this process, and again from a
   * /model switch: the cache of the model switched to is not this one, whatever it is priced at. `cacheVoid` holds
   * from that switch until a main turn begins: a turn that was already running when the model was switched says
   * nothing about the model switched to.
   */
  cachedModel: string | null
  cacheVoid: boolean
  ctx: number
  compacted: boolean
  prefixReady: boolean
  preCompactCtx: number
  resumedAt: number
  /**
   * What a cold resume will re-write, shown until a main request starts. Kept off the transcript, where every launch
   * would add it again. Only the display reads it: the guard decides on its own figures.
   */
  coldResume: { tokens: number; usd: number | null } | null
  transcript: number
  guard: GuardMode
  limits: Limits | null
  /** Bumped by every guard command, so a startup read that resolves late cannot undo a newer setting. */
  guardGen: number
  /** Every plan-limit figure read and not yet displaced by a newer one (see planAfter). */
  plan: PlanWindow[]
  /** Bumped as each usage read begins, at turn.complete and at a cold send; a window's figure carries the number of its read. */
  planSeq: number
  /** When the last main request that reported usage this turn was sent: no later than its response, so a reading dated by it never looks younger than it is. */
  planStepAt: number
  /** The stored refusal a resend has already used, so two prompts in flight cannot both pass on it. */
  ackClaimed: number
  ackedAt: number
  coldWritePending: boolean
  misses: Miss[]
  sessionUsage: ReturnType<typeof emptySessionUsage>
  pending: { cancel: () => void } | null
  statusRefresh: { cancel: () => void } | null
  /** Redraws the row kept with keepwarm off when the cache it calls warm lapses, or the window it shows ends (markLapse). */
  lapse: { at: number; cancel: () => void } | null
  last: PingRecord | null
  warmReceipts: PingRecord[]
  idleSpentUsd: number | null
  idleGen: number
  /** This break reached its budget; the window waits for the cold mark or the next turn. */
  skipping: boolean
  skipSaid: boolean
  stopped: string | null
  /** `/cache-tax guard test`: the next prompt a person sends asks as if the cache were cold. The test itself scores nothing. */
  testOnce: boolean
  waitForTurn: boolean
  retries: number
  retryReason: string
  gen: number
  tick: number
  offs: number
  turnOffs: number | null
  inFlight: boolean
  /** What the ping now out was sent for: its reply counts only while the conversation and the cache clock are still these. */
  flight: { gen: number; sentAt: number } | null
  stepWrites: StepWrites | null
  endingSid: string
  /** The model already named in the no-price notice, so it is said once per model. */
  unpricedTold: string
}

/** Rewrites of the preceding turn's context before compaction, priced per request, and the largest one. */
/** `usd` covers writes whose usage named their lifetimes; `plainUsd` prices the rest at the one-hour rate until the turn's report says which lifetime they had. */
type StepWrites = { tokens: number; usd: number; plainUsd: number; priced: boolean; largest: number }

function emptySessionUsage() {
  return { read: 0, written: 0, pings: 0, pingUsd: 0, unpriced: 0 }
}

function rewrittenTokens(previous: number, read: number, written: number): number {
  const rewritten = Math.min(written, Math.max(0, previous - read))
  // Context counts can include an uncached tail. As with pings, a small write beside a large read is a hit.
  return rewritten < WARM_WRITE_SHARE * read ? 0 : rewritten
}

/**
 * The table key for a model id or display name: provider wrappers (anthropic., a Bedrock region prefix before it,
 * -v1:0), the [1m] context option, the claude- prefix and a snapshot date (-20250805, @20250514) come off; the
 * version stays.
 */
function familyOf(model: string | null): string {
  let m = (model ?? '').trim().toLowerCase().replace(/\[1m\]$/, '')
  if (BEDROCK.test(m)) m = m.replace(BEDROCK, '').replace(/-v\d+(?::\d+)?$/, '')
  return m.replace(/[\s.]+/g, '-').replace(/^claude-/, '').replace(/[-@]20\d{6}$/, '')
}

/**
 * Rows the "Prices" option names, keyed like the built-in table. Set in register. A row here stands in for the
 * family's built-in one at every prompt length (a user's rate is never mixed with a list-price tier), or adds a family
 * the table does not list.
 */
let userPrices: Record<string, Price> = {}

/**
 * Reads the "prices" option: JSON of model to [cache read, 1h cache write, output] in dollars per million tokens, the
 * built-in table's order, with a model named as the table does or by its full id. Taken whole or not at all: an entry
 * that is not three positive numbers leaves every built-in price as it is, and `error` says which, so a typo can
 * neither zero a price nor apply half of what was typed.
 */
export function pricesFrom(options: Record<string, unknown> | undefined): { prices: Record<string, Price>; error: string | null } {
  const none = (error: string | null) => ({ prices: {}, error })
  let value = options?.prices
  if (value === undefined || value === null || (typeof value === 'string' && !value.trim())) return none(null)
  if (typeof value === 'string') {
    try {
      value = JSON.parse(value)
    } catch {
      return none('it is not valid JSON')
    }
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return none('it is not a JSON object of model to [cache read, 1h cache write, output]')
  const rows: Array<[string, Price]> = []
  for (const [name, row] of Object.entries(value)) {
    // A model id is plain ASCII. Anything else is refused before the name is keyed, where a line break, a Unicode
    // line separator or a no-break space would fold into a dash and pass for another model's row.
    if (!/^[\x20-\x7e]*$/.test(name)) return none('a model name holds a character outside plain ASCII, such as a line break')
    const family = familyOf(name)
    if (!family) return none('an entry names no model')
    if (rows.some(([seen]) => seen === family)) return none(`it names ${family} twice`)
    if (!Array.isArray(row) || row.length !== 3 || !row.every(n => typeof n === 'number' && Number.isFinite(n) && n > 0)) {
      return none(`the entry for ${family} is not three positive numbers: [cache read, 1h cache write, output] in dollars per million tokens`)
    }
    rows.push([family, [row[0], row[1], row[2]]])
  }
  return { prices: Object.fromEntries(rows), error: null }
}

/** Whether the price in use for this model came from the "Prices" option and not the built-in table. */
function userPriced(model: string | null): boolean {
  return Object.hasOwn(userPrices, familyOf(model))
}

/** What a built-in row is multiplied by for the endpoint the id names: 1 everywhere but Bedrock's regional and GovCloud ones. */
function endpointRate(model: string | null): number {
  const bedrock = BEDROCK.exec((model ?? '').trim().toLowerCase())
  if (!bedrock || bedrock[1] === 'global') return 1
  if (bedrock[1] === 'us-gov') return GOVCLOUD_RATE
  return NO_REGIONAL_PREMIUM.has(familyOf(model)) ? 1 : REGIONAL_RATE
}

/** A row of your own is the rate as you typed it: the endpoint rate is for the built-in table alone. */
function priceOf(model: string | null, promptTokens: number): Price | null {
  const family = familyOf(model)
  if (Object.hasOwn(userPrices, family)) return userPrices[family] ?? null
  const list = promptTokens > LONG_PROMPT_TOKENS && Object.hasOwn(LONG_PRICES, family) ? LONG_PRICES[family] : Object.hasOwn(PRICES, family) ? PRICES[family] : undefined
  if (!list) return null
  const rate = endpointRate(model)
  // To the millionth of a dollar, so 0.2 at 1.1 is the 0.22 on the price list and not 0.22000000000000003.
  const at = (usd: number) => Math.round(usd * rate * 1e6) / 1e6
  return rate === 1 ? list : [at(list[0]), at(list[1]), at(list[2])]
}

/** Whether two ids are one model at one endpoint's rate: another spelling, such as a snapshot date, changes neither. */
function samePrices(a: string | null, b: string | null): boolean {
  return familyOf(a) === familyOf(b) && endpointRate(a) === endpointRate(b)
}

/** Whether the built-in row in use for this model is above list price, as a regional or GovCloud Bedrock id's is. */
function endpointPriced(model: string | null, promptTokens: number): boolean {
  return !userPriced(model) && endpointRate(model) !== 1 && priceOf(model, promptTokens) !== null
}

export function parseDuration(text: string): number | null {
  const m = /^(?:(\d+)h)?(?:(\d+)m)?$/.exec(text.trim())
  if (!m || (m[1] === undefined && m[2] === undefined)) return null
  const ms = (Number(m[1] ?? 0) * 60 + Number(m[2] ?? 0)) * 60 * 1000
  return Number.isSafeInteger(ms) ? ms : null
}

/** A local wall-clock time, on a given day or, without one, at its next occurrence. */
export type ClockTime = { day: [number, number, number] | null; hour: number; minute: number }

/** Parses 19:00, 2026-12-23 19:00 or 2026-12-23T19:00; null for anything else, a day the calendar does not have included. */
export function parseClockTime(text: string): ClockTime | null {
  const m = /^(?:(\d{4})-(\d{2})-(\d{2})[ T])?(\d{1,2}):(\d{2})$/.exec(text)
  if (!m) return null
  const hour = Number(m[4])
  const minute = Number(m[5])
  if (hour > 23 || minute > 59) return null
  if (m[1] === undefined) return { day: null, hour, minute }
  const day: [number, number, number] = [Number(m[1]), Number(m[2]), Number(m[3])]
  const check = new Date(Date.UTC(day[0], day[1] - 1, day[2]))
  return check.getUTCMonth() === day[1] - 1 && check.getUTCDate() === day[2] ? { day, hour, minute } : null
}

/**
 * When that time next comes, in this machine's time zone; the first one when a named day has it only in the past. Null
 * when it never comes on its day: clocks going forward skip it, and Date would quietly move it on an hour.
 */
export function clockTimeAt(time: ClockTime, now: number): number | null {
  const today = new Date(now)
  const comes = ([year, month, day]: [number, number, number]) => {
    const first = new Date(year, month, day, time.hour, time.minute).getTime()
    // A time the clocks repeat comes twice, and Date names only the first. The second is later by as much as the clocks
    // go back: an hour in most zones, 30 minutes on Lord Howe Island.
    const back = (new Date(first + 3 * 60 * 60 * 1000).getTimezoneOffset() - new Date(first).getTimezoneOffset()) * 60 * 1000
    return (back > 0 ? [first, first + back] : [first]).filter(at => {
      const d = new Date(at)
      return d.getHours() === time.hour && d.getMinutes() === time.minute
    })
  }
  if (time.day) {
    const at = comes([time.day[0], time.day[1] - 1, time.day[2]])
    return at.find(t => t > now) ?? at[0] ?? null
  }
  const on = (days: number) => comes([today.getFullYear(), today.getMonth(), today.getDate() + days])
  const next = on(0).find(t => t > now)
  if (next !== undefined) return next
  // Skipped today and still ahead on the clock: that is the time meant, not tomorrow's.
  if (!on(0).length && (today.getHours() * 60 + today.getMinutes()) < time.hour * 60 + time.minute) return null
  return on(1)[0] ?? null
}

/** A moment as /keepwarm takes it: 19:00, with its date when that is not today. */
export function fmtClockTime(at: number, now: number): string {
  const two = (n: number) => String(n).padStart(2, '0')
  const d = new Date(at)
  const clock = `${two(d.getHours())}:${two(d.getMinutes())}`
  return d.toDateString() === new Date(now).toDateString() ? clock : `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())} ${clock}`
}

/** Why /keepwarm does not take that moment, or null when it does. */
function clockTimeRefusal(until: number, now: number): string | null {
  const away = until - now
  const named = fmtClockTime(until, now)
  if (away <= 0) return `${named} has already passed; keepwarm is unchanged`
  if (away < MIN_PING_MS) return `${named} is less than a minute away; keepwarm is unchanged`
  if (away > MAX_WINDOW_MS) return `${named} is ${fmtDuration(away)} away, and keepwarm takes at most 168h; keepwarm is unchanged`
  return null
}

/** The always switch as stored: true is the default window (all a store written by 2.3 or earlier holds), a number the window /keepwarm always <window> set. Anything else is off. */
export function alwaysWindow(value: unknown): number {
  if (value === true) return DEFAULT_WINDOW_MS
  return typeof value === 'number' && value >= TTL_MS && value <= MAX_WINDOW_MS ? value : 0
}

export function fmtDuration(ms: number): string {
  const total = Math.max(0, Math.round(ms / 60000))
  const h = Math.floor(total / 60)
  const m = total % 60
  if (h >= 48) return `${Math.floor(h / 24)}d ${h % 24}h`
  return h > 0 ? `${h}h${String(m).padStart(2, '0')}m` : `${m}m`
}

function fmtUsd(usd: number | null): string {
  return usd == null ? 'n/a' : '$' + (usd >= 100 ? usd.toFixed(0) : usd.toFixed(2))
}

function fmtTok(n: number): string {
  if (n < 1000) return String(n)
  const thousands = Math.round(n / 1000)
  return thousands >= 1000 ? (n / 1e6).toFixed(1) + 'M' : thousands + 'k'
}

/** Names the model unless a newer word on it has landed (State.modelSeq). */
function setModel(s: State, model: string | null, seq = ++s.modelSeq) {
  if (seq < s.modelLanded) return
  s.modelLanded = seq
  s.lastModel = model
}

/** Says once per model that it has no price row, so n/a on screen reads as a missing row and not as zero. */
function tellUnpriced($: EngineInterface, s: State) {
  if (!s.lastModel || s.unpricedTold === s.lastModel || priceOf(s.lastModel, s.ctx)) return
  s.unpricedTold = s.lastModel
  $.ui.log(`no price row for ${s.lastModel} yet, so dollar figures show n/a. Token counts are unaffected. The Prices option in /config can add a row.`)
}

/**
 * The rate a response's cache write was billed at: by the one-hour part its usage names, the rest at the five-minute
 * rate as /cost prices it, and by the lifetime given (the one the turn's own report named) where the usage names no parts.
 */
function paidWriteRate(ttlMs: number, price: Price, u: { cache_creation_input_tokens: number; ephemeral_1h_input_tokens?: number }): number {
  const hour = u.ephemeral_1h_input_tokens
  if (typeof hour !== 'number' || !(u.cache_creation_input_tokens > 0)) return writeRate(price, ttlMs)
  const hourShare = Math.min(1, Math.max(0, hour / u.cache_creation_input_tokens))
  return price[1] * (hourShare + (1 - hourShare) * SHORT_WRITE_SHARE)
}

/** The cache-write rate of a price row at a lifetime: the row's own for an hour, the lower five-minute rate otherwise. */
function writeRate(price: Price, ttlMs: number): number {
  return ttlMs === SHORT_TTL_MS ? price[1] * SHORT_WRITE_SHARE : price[1]
}

function coldUsd(s: State, model = s.lastModel): number | null {
  const price = priceOf(model, s.ctx)
  return price ? s.ctx * writeRate(price, ttlOf(s)) / 1e6 : null
}

/**
 * The rewrite figure the guard's floor and the limits ceiling are judged on. A lifetime a ping timer's read alone has
 * shortened makes the rewrite cheaper on evidence no turn confirmed, and a send must not pass on that: until a report
 * replaces the timer's record, the send is judged at the one-hour rate. Every other figure follows the lifetime in
 * force, so the price shown, the ping budget and the break-even row are what they were. The only effect is that the
 * guard asks where it would have sent.
 */
function judgedUsd(s: State): number | null {
  const price = priceOf(s.lastModel, s.ctx)
  if (!price) return null
  return s.ctx * (s.cache?.byTimer ? price[1] : writeRate(price, ttlOf(s))) / 1e6
}

/**
 * Whether a dollar figure reaches a floor, ceiling or budget. A rate such as 4.1 is no exact binary number: 200,000
 * tokens at it come to a hair under $0.82, and a threshold set at the $0.82 on screen must still be met; five pings
 * of $0.09 sum to a hair under $0.45. A billionth of a dollar covers that hair and decides nothing else.
 */
function reaches(usd: number, threshold: number): boolean {
  return usd >= threshold - 1e-9
}

/** The guard setting a stored value names; a limits record that does not parse is null. */
export function limitsFrom(value: unknown): Limits | null {
  if (!value || typeof value !== 'object') return null
  const v = value as Record<string, unknown>
  if (v.mode !== 'limits') return null
  const reserve = v.reservePercent
  const ceiling = v.ceilingUsd
  if (typeof reserve !== 'number' || !Number.isInteger(reserve) || reserve < 0 || reserve > 100) return null
  if (typeof ceiling !== 'number' || !Number.isFinite(ceiling) || ceiling <= 0) return null
  // A record written before the switch existed has no such field and includes these models.
  const fableMythos = v.fableAndMythos ?? true
  if (typeof fableMythos !== 'boolean') return null
  return { reservePct: reserve, ceilingUsd: ceiling, fableMythos }
}

/**
 * Parses the words after `guard limits`: an optional reserve such as 20%, an optional ceiling such as $30 and an optional
 * no-fable, which asks on Fable and Mythos models (fable, the default, judges them like any other), at most one of each.
 * Whatever is left out takes its default.
 */
export function parseLimits(words: string[]): Limits | null {
  let reservePct: number | null = null
  let ceilingUsd: number | null = null
  let fableMythos: boolean | null = null
  for (const word of words) {
    const pct = /^(\d{1,3})%$/.exec(word)
    const usd = /^\$(\d+(?:\.\d+)?)$/.exec(word)
    if (pct && reservePct == null) reservePct = Number(pct[1])
    else if (usd && ceilingUsd == null) ceilingUsd = Number(usd[1])
    else if ((word === 'fable' || word === 'no-fable') && fableMythos == null) fableMythos = word === 'fable'
    else return null
  }
  // Every command sets all three, so it never depends on a setting another pane may have changed since this one read it.
  const limits = { reservePct: reservePct ?? DEFAULT_RESERVE_PCT, ceilingUsd: ceilingUsd ?? DEFAULT_CEILING_USD, fableMythos: fableMythos ?? true }
  return limits.reservePct <= 100 && limits.ceilingUsd > 0 && Number.isFinite(limits.ceilingUsd) ? limits : null
}

/** One entry of a usage read: its window when it is a well-formed weekly or five-hour one, undefined otherwise. */
function windowFrom(w: unknown, at: number, seq: number): PlanWindow | undefined {
  if (!w || typeof w !== 'object') return undefined
  const { kind, percentUsed, resetsAt } = w as Record<string, unknown>
  if (kind !== 'seven_day' && kind !== 'five_hour') return undefined
  const reset = typeof resetsAt === 'string' ? Date.parse(resetsAt) : NaN
  // A figure over 100 is a window used past its limit, not a malformed one.
  if (typeof percentUsed !== 'number' || !Number.isFinite(percentUsed) || percentUsed < 0 || !Number.isFinite(reset)) return undefined
  return { kind, percentUsed, resetsAt: reset, at, seq }
}

/**
 * The plan-limit figures held after a usage read. Nothing is chosen here: every well-formed weekly or five-hour entry
 * of the read is added, and a figure already held goes only when a read that began later reports the same kind with a
 * reset time at least as late, which covers every moment the older figure could speak for. So a read that fails,
 * reports nothing, leaves a kind out, carries a malformed entry or reports a window that has ended takes no running
 * figure away, in whatever order entries or reads arrive. Which figures still run is asked at the send, with its clock.
 * Other kinds (the overage spend limit, gateway windows) are left out.
 *
 * Claude Code holds the last response's figures, so a read is at least as new as the newest date held here: its
 * figures are dated `at` or that date, whichever is later.
 */
export function planAfter(held: PlanWindow[], rateLimits: unknown, at: number, seq: number): PlanWindow[] {
  const date = Math.max(at, ...held.map(w => w.at))
  const read = Array.isArray(rateLimits) ? (rateLimits as unknown[]).map(w => windowFrom(w, date, seq)).filter(w => w != null) : []
  const all = [...held, ...read]
  return all.filter(w => !all.some(newer => newer.kind === w.kind && newer.seq > w.seq && newer.resetsAt >= w.resetsAt))
}

/**
 * The latest report of each kind, for printing and for judging whether there is room: the figures of the read that
 * began last, and of those the highest whose window still runs at `now`, or else the one that reset last.
 */
export function planNow(plan: PlanWindow[], now: number): PlanWindow[] {
  return (['seven_day', 'five_hour'] as const).flatMap(kind => {
    const ofKind = plan.filter(w => w.kind === kind)
    const latest = ofKind.filter(w => w.seq === Math.max(...ofKind.map(x => x.seq)))
    return latest.filter(w => w.resetsAt > now).sort((a, b) => b.percentUsed - a.percentUsed)[0] ?? latest.sort((a, b) => b.resetsAt - a.resetsAt)[0] ?? []
  })
}

const WINDOW_LABEL = { seven_day: 'weekly', five_hour: '5h' } as const

/** The held figure that makes limits ask at `now`: the highest whose window still runs with the reserve or less left. */
function closeFigure(plan: PlanWindow[], reservePct: number, now: number): PlanWindow | undefined {
  return plan.filter(w => w.resetsAt > now && 100 - w.percentUsed <= reservePct).sort((a, b) => b.percentUsed - a.percentUsed)[0]
}

/** Says that a figure older than the one shown is what asks, so the card and the question never seem to disagree. */
function earlierText(close: PlanWindow, shown: PlanWindow[], now: number): string {
  const latest = shown.find(w => w.kind === close.kind)
  const label = WINDOW_LABEL[close.kind]
  const first = !latest ? '' : latest.resetsAt > now ? `the latest ${label} reading is ${latest.percentUsed}% used, but ` : `the latest ${label} reading, ${latest.percentUsed}% used, was for a window that has since reset, but `
  return `${first}an earlier ${label} reading of ${close.percentUsed}% still counts until its window resets`
}

export function planText(windows: PlanWindow[], now: number): string {
  return windows.map(w => `${WINDOW_LABEL[w.kind]} ${w.percentUsed}% used, ${w.resetsAt > now ? `resets in ${fmtDuration(w.resetsAt - now)}` : 'reset since'}`).join('; ')
}

export type LimitsVerdict = { allow: true; because: string } | { allow: false; why: string }

/**
 * Whether `guard limits` lets a cold send through without asking. It asks on evidence: a rewrite with no price or at
 * the ceiling, or a window with the reserve or less left. Where it cannot tell (no weekly figure, one too old to show
 * room, a window that has reset) the ceiling alone decides, and the line it logs says so.
 */
export function limitsVerdict(limits: Limits, plan: PlanWindow[], usd: number | null, model: string | null, now: number): LimitsVerdict {
  const family = familyOf(model)
  if (!model) return { allow: false, why: 'the model is not known' }
  if (usd == null) return { allow: false, why: 'the rewrite has no price' }
  if (reaches(usd, limits.ceilingUsd)) return { allow: false, why: `the rewrite reaches your ${fmtUsd(limits.ceilingUsd)} ceiling` }
  // Fable draws on its own share of the weekly limit, which Claude Code does not report to mods.
  const unseen = family.startsWith('fable') ? 'the Fable share of the weekly limit is not reported to mods'
    : family.startsWith('mythos') ? 'which share of the weekly limit Mythos draws on is not documented' : ''
  if (unseen && !limits.fableMythos) return { allow: false, why: 'guard limits is set to ask on Fable and Mythos models' }
  // A figure that shows a window close is evidence at any age until that window resets, and any one held is enough:
  // no figure is picked over another, so neither the order of a response's entries nor of the reads matters.
  const windows = planNow(plan, now)
  const close = closeFigure(plan, limits.reservePct, now)
  if (close) return { allow: false, why: windows.includes(close) ? `the ${WINDOW_LABEL[close.kind]} limit is ${close.percentUsed}% used` : earlierText(close, windows, now) }
  let unknown = windows.some(w => w.kind === 'seven_day') ? '' : windows.length ? 'Claude Code reports no weekly figure' : 'this process has no plan-limit reading yet'
  for (const w of unknown ? [] : windows) {
    const maxAge = w.kind === 'seven_day' ? WEEKLY_READING_MS : FIVE_HOUR_READING_MS
    if (w.resetsAt <= now) unknown = `the ${WINDOW_LABEL[w.kind]} window has reset since the last reading`
    else if (!w.at) unknown = 'this process has no plan-limit reading yet'
    else if (w.at > now) unknown = 'the plan-limit reading is dated in the future'
    else if (now - w.at >= maxAge) unknown = `the ${WINDOW_LABEL[w.kind]} reading is ${fmtDuration(now - w.at)} old`
    if (unknown) break
  }
  if (unknown) return { allow: true, because: `since it is under your ${fmtUsd(limits.ceilingUsd)} ceiling and ${unknown}${unseen && `; ${unseen}`}` }
  const text = planText(windows, now)
  return { allow: true, because: unseen ? `since the reported plan limits have room (${text}); ${unseen}` : `since your plan limits have room (${text})` }
}

function earlierNote(plan: PlanWindow[], reservePct: number, now: number): string {
  const close = closeFigure(plan, reservePct, now)
  const shown = planNow(plan, now)
  return close && !shown.includes(close) ? `; ${earlierText(close, [], now)}` : ''
}

function guardLine(s: State, now: number): string {
  if (s.limits) {
    const { reservePct, ceilingUsd, fableMythos } = s.limits
    return `limits: ask when a plan window has ${reservePct}% or less left or the rewrite is ${fmtUsd(ceilingUsd)} or more${fableMythos ? '' : ', and on Fable and Mythos models'}; ` +
      (s.plan.length ? planText(planNow(s.plan, now), now) + earlierNote(s.plan, reservePct, now) : 'no plan-limit reading yet, so the ceiling alone decides')
  }
  return s.guard === 'warn' ? 'warn only (/cache-tax guard refuse to be asked first)'
    : s.guard ? `ask first at ${fmtUsd(s.guard)} or more, warn below (/cache-tax guard refuse to ask at any price)`
    : 'ask first (/cache-tax guard warn to only show the price)'
}

function warmUsd(s: State): number | null {
  const price = priceOf(s.lastModel, s.ctx)
  return price ? s.ctx * price[0] / 1e6 : null
}

/** Everything a fork bills: the cache read, any cache write, uncached input at the base rate (half the 1h write rate), and the output. */
function pingUsd(u: { input_tokens: number; output_tokens: number; cache_read_input_tokens: number; cache_creation_input_tokens: number }, price: [number, number, number]): number {
  return (u.cache_read_input_tokens * price[0] + u.cache_creation_input_tokens * price[1] + u.input_tokens * price[1] / 2 + u.output_tokens * price[2]) / 1e6
}

/** The read-only upper bound: pings at the cache-read rate that cost as much as one cold write of the same context. */
function breakEvenPings(s: State): number | null {
  const price = priceOf(s.lastModel, s.ctx)
  if (!price || s.ctx <= 0) return null
  // The sliver keeps a quotient that is a whole number on paper (4.1 / 0.1) from landing a hair under it.
  return Math.floor(writeRate(price, ttlOf(s)) / price[0] + 1e-9)
}

function awaitingPrefix(s: State): boolean {
  return s.compacted && !s.prefixReady
}

/** The lifetime the engine last reported for this conversation's cache; an hour until it reports one. */
function ttlOf(s: State): number {
  return s.cache?.ttlMs ?? TTL_MS
}

function ttlLabel(s: State): string {
  return ttlOf(s) === SHORT_TTL_MS ? '5m' : '1h'
}

/**
 * When the cache goes cold: the engine's own expiry while its report still describes the last request, and otherwise
 * the reported lifetime counted from the last main request or warm ping. 0 before any request.
 */
function expiryOf(s: State): number {
  if (!s.lastRequestAt) return 0
  if (s.cache && s.cache.asOf === s.lastRequestAt) {
    if (s.cache.expiresAt) return s.cache.expiresAt
    // Nothing was cached by that request, so the next one has no cache to read: cold from the request on. The price
    // quoted for it assumes it writes the cache again, which a session with prompt caching off never does.
    if (s.cache.empty) return s.lastRequestAt
  }
  return s.lastRequestAt + ttlOf(s)
}

/** Whether pings at this period can hold the cache at all: one that lives five minutes outlasts no 50-minute period. */
function pingsHold(s: State, every = s.every): boolean {
  return every < ttlOf(s)
}

/** Whether the cache, by its reported expiry, is gone before the next ping would be sent: the scheduler then sends none. */
function lapsesFirst(s: State): boolean {
  return expiryOf(s) <= s.lastRequestAt + s.every
}

/** Why no ping goes out to a cache that lives a shorter time than the ping period. */
function shortLifeText(s: State, every = s.every): string {
  return `this cache lasts ${ttlLabel(s)}, and a ping every ${fmtDuration(every)} cannot hold it`
}

/** The engine's words for a likely cause of a cache miss, in this mod's. Its list can grow: a name not here is shown as it is spelled. */
const MISS_CAUSES: Record<string, string> = {
  system_prompt_changed: 'the system prompt changed',
  tools_changed: 'the tool list changed',
  model_changed: 'the model changed',
  fast_mode_changed: 'fast mode changed',
  cache_scope_or_ttl_changed: 'the cache scope or lifetime changed',
  betas_changed: 'a beta setting changed',
  effort_changed: 'the effort level changed',
  thinking_mode_changed: 'the thinking mode changed',
  thinking_display_changed: 'the thinking display changed',
  auto_mode_changed: 'auto mode changed',
  ttl_expired_5m: 'the five-minute cache had expired',
  ttl_expired_1h: 'the one-hour cache had expired',
  likely_server_side: 'something on the server side, with no change on this one',
}
const MAX_MISS_CAUSES = 4

/**
 * The likely causes Claude Code names for the last cache miss, in a usage read: null when the read carries no cache
 * report, empty when its report names none. Read apart from the lifetime (cacheReport), so a causes field this mod
 * cannot read never costs the lifetime, and the other way round. Only names shaped like the engine's are kept, since
 * they are printed.
 */
export function missCauses(usage: unknown): string[] | null {
  if (!usage || typeof usage !== 'object') return null
  const report = (usage as { promptCache?: unknown }).promptCache
  if (!report || typeof report !== 'object') return null
  const causes = (report as { lastMissCauses?: unknown }).lastMissCauses
  if (!Array.isArray(causes)) return []
  const named = causes.filter((c): c is string => typeof c === 'string' && /^[a-z][a-z0-9_]{0,39}$/.test(c))
  return [...new Set(named)].slice(0, MAX_MISS_CAUSES)
}

/**
 * What to say about a paid cold write's cause, or null with nothing to go on. It is Claude Code's likely cause for
 * the last miss it examined when that turn ended, and the wording keeps it that: a report, not proof.
 */
function causeText(causes: string[] | null): string | null {
  if (!causes) return null
  const named = causes.filter(c => c !== 'unknown').map(c => Object.hasOwn(MISS_CAUSES, c) ? MISS_CAUSES[c] : c.replace(/_/g, ' '))
  // "Its latest miss": a turn of several requests can miss more than once, and the report describes the last.
  if (named.length) return `Claude Code's likely cause for its latest miss: ${named.join(', ')}`
  return causes.length ? 'Claude Code could not tell why its latest miss happened' : 'Claude Code named no cause for its latest miss'
}

/** The engine's report in a usage read, or null when it carries none this mod can read: both lifetimes it documents, and an expiry that is a time or absent. */
export function cacheReport(usage: unknown, asOf: number): CacheReport | null {
  if (!usage || typeof usage !== 'object') return null
  const report = (usage as { promptCache?: unknown }).promptCache
  if (!report || typeof report !== 'object') return null
  const { ttl, expiresAt } = report as { ttl?: unknown; expiresAt?: unknown }
  const ttlMs = ttl === '5m' ? SHORT_TTL_MS : ttl === '1h' ? TTL_MS : 0
  if (!ttlMs) return null
  if (expiresAt !== undefined && !(typeof expiresAt === 'number' && Number.isFinite(expiresAt) && expiresAt > 0)) return null
  return expiresAt === undefined ? { ttlMs, expiresAt: 0, asOf, empty: true } : { ttlMs, expiresAt, asOf }
}

/**
 * Keeps the report of a usage read, whole or not at all. `asOf` is the cache clock taken as the read began: a request
 * since then leaves the report its lifetime but not its expiry (see expiryOf). `seq` is the number the read took as it
 * began: a report older than the one already kept is dropped, and a read with no readable report changes nothing
 * (State.cacheLanded). Call only in the read's own conversation.
 */
function keepCacheReport(s: State, usage: unknown, asOf: number, seq: number) {
  if (seq < s.cacheLanded) return
  const report = cacheReport(usage, asOf)
  if (!report) return
  s.cacheLanded = seq
  s.cache = report
}

/**
 * Takes from the report a ping's own read brings its lifetime alone, and only a shorter one. The engine's report
 * moves with every request, a response of a turn still running included, so a response written for five minutes
 * while the mod still counts an hour is found here, before a ping is sent into a cache that is gone. Nothing else is
 * taken: a longer lifetime or a later expiry may describe a request this mod never timed and would quiet the guard,
 * and the expiry is the engine's for its last request, which need not be this mod's last ping. The shorter lifetime
 * is counted from the last request or ping the mod timed, as between any two reports (see expiryOf). It is marked
 * `byTimer` until a report replaces it, so the guard does not let a send through on the lower price (judgedUsd).
 */
function keepShorterLifetime(s: State, usage: unknown, seq: number) {
  if (seq < s.cacheLanded) return
  const report = cacheReport(usage, 0)
  if (!report || report.ttlMs >= ttlOf(s)) return
  s.cacheLanded = seq
  s.cache = { ttlMs: report.ttlMs, expiresAt: 0, asOf: 0, byTimer: true }
}

function isCold(s: State, now: number): boolean {
  return s.lastRequestAt > 0 && !awaitingPrefix(s) && now >= expiryOf(s)
}

/**
 * Whether Claude Code's report for the last request says it left nothing cached. The guard still treats the next send
 * as cold, but its words change: nothing "went cold", no warm turn was on offer, and with prompt caching turned off no
 * send ever writes or reads a cache, so each one pays ordinary input and not sending one saves nothing on the next.
 */
function nothingCached(s: State): boolean {
  return Boolean(s.cache?.empty) && s.cache?.asOf === s.lastRequestAt && s.lastRequestAt > 0
}

/** What the context costs as ordinary input, the price of a send with prompt caching off: half the one-hour write rate. */
function plainUsd(s: State): number | null {
  const price = priceOf(s.lastModel, s.ctx)
  return price ? s.ctx * price[1] / 2 / 1e6 : null
}

/** The two prices a send can have when nothing is cached, since the report does not say why nothing was. */
function emptyCostText(s: State): string {
  const tokens = s.ctx.toLocaleString('en-US')
  const plain = plainUsd(s)
  const cold = coldUsd(s)
  if (plain == null || cold == null) return `If prompt caching is off, this send pays ordinary input on ${tokens} tokens, as every send does; if it writes a cache, it pays the cache-write rate.`
  return `If prompt caching is off, this send pays ordinary input on ${tokens} tokens, about ${fmtUsd(plain)}, as every send does; if it writes a cache, up to ${fmtUsd(cold)}.`
}

function costText(s: State): string {
  const price = priceOf(s.lastModel, s.ctx)
  const rate = price ? `$${writeRate(price, ttlOf(s))}/MTok` : 'the cache-write rate'
  const warm = warmUsd(s)
  return `Sending this re-writes up to ${s.ctx.toLocaleString('en-US')} tokens at ${rate} = ${fmtUsd(coldUsd(s))}` +
    (warm == null ? '' : ` (a warm turn would have cost ${fmtUsd(warm)})`) + '.'
}

function guardText(s: State, now: number): string {
  if (nothingCached(s)) return `Claude Code reports nothing cached after the last request. ${emptyCostText(s)}`
  return `the prompt cache went cold ${fmtDuration(now - expiryOf(s))} ago. ${costText(s)}`
}

/**
 * The cold-send question, label-led: the state and the "Rewrite:" price on the first line, why the guard asks when it
 * says, a "Keepwarm:" line for what happens if it goes, then the question. Every part is a whole sentence ending in a
 * full stop, so the question reads the same where a host runs the lines together. The buttons carry the choice and
 * the price, so the text does not repeat them. It opens with the mod's name: a host may draw the dialog with no header.
 */
function questionLines(s: State, now: number, kind: 'cold' | 'test', asking: readonly string[]): string[] {
  const name = kind === 'test' ? 'cache-tax test' : 'cache-tax'
  const tokens = s.ctx.toLocaleString('en-US')
  const usd = coldUsd(s)
  if (nothingCached(s)) {
    // The report does not say why nothing is cached, so both prices stand, each under its own condition.
    const plain = plainUsd(s)
    const priced = plain != null && usd != null
    return [`${name}: Claude Code reports nothing cached after the last request. If caching is off: ordinary input on ${tokens} tokens` +
      `${priced ? `, about ${fmtUsd(plain)}` : ''}, as every send pays. If this send writes a cache: ${priced ? `up to ${fmtUsd(usd)}` : 'the cache-write rate'}.`,
      ...asking, 'Keepwarm: nothing to hold unless this send writes a cache.', 'Send anyway?']
  }
  const warm = warmUsd(s)
  const price = priceOf(s.lastModel, s.ctx)
  const lead = kind === 'test' ? `${name}: As if cold.` : `${name}: Cold for ${fmtDuration(now - expiryOf(s))}.`
  const cost = usd == null || !price ? `${lead} Rewrite: up to ${tokens} tokens; price unavailable, so no estimate.`
    : `${lead} Rewrite: up to ${tokens} tokens at $${writeRate(price, ttlOf(s))}/MTok, about ${fmtUsd(usd)}` + (warm == null ? '.' : ` (warm turn: ${fmtUsd(warm)}).`)
  return [cost, ...asking, sendConsequence(s, now, usd, warm), 'Send anyway?']
}

/**
 * What keepwarm does after Send anyway: armed for up to a window, never a promise that the cache stays warm through it.
 * A send that rewrites nothing opens no window, so arming is conditional on the rewrite. A busy or failing API
 * (429, 5xx, no status) is retried up to MAX_RETRIES times; any other failed ping (another status, an abort, an
 * empty reply, a thrown error) stops keepwarm at once. "Errors" covers both.
 */
function sendConsequence(s: State, now: number, cold: number | null, warm: number | null): string {
  if (!holds(s, now)) return 'Keepwarm: stays off (/keepwarm to arm it).'
  if (!pingsHold(s, holdEvery(s))) return `Keepwarm: no pings, since ${shortLifeText(s, holdEvery(s))}.`
  return `Keepwarm: if rewritten, up to ${fmtDuration(holdMs(s, now))}` + (warm == null ? '' : `, about ${fmtUsd(warm)}/ping in cache reads`) +
    `. ${pingFloor > 0 && cold != null ? 'Errors or the idle spending limit' : 'Errors'} can stop pings; cache may go cold.`
}

function sendLabel(s: State): string {
  const cold = coldUsd(s)
  // With nothing cached the price is one of two, so the button names none.
  return cold == null || nothingCached(s) ? SEND_LABEL : `${SEND_LABEL} (${fmtUsd(cold)})`
}

/** Asks in the engine's own dialog, Send anyway first; null when it is dismissed or no one can be asked. */
async function ask($: EngineInterface, question: string, send: string): Promise<string | null> {
  try {
    return await $.ui.ask(question, { header: 'Cache Tax', options: [send, KEEP_LABEL] })
  } catch {
    return null
  }
}

export type ResumeFields = {
  source: string
  model?: string
  context_tokens?: number
  seconds_since_last_response?: number
  prompt_cache_likely_expired?: boolean
  estimated_cache_write_usd?: number
}

/** /clear starts a new conversation in the same process; nothing priced before it still exists. */
export function resetForClear(s: State) {
  s.ctx = 0
  s.lastRequestAt = 0
  s.cache = null
  s.epoch++
  s.cachedModel = null
  s.cacheVoid = false
  s.lastResponseAt = 0
  s.restoredPingAt = 0
  s.compacted = false
  s.prefixReady = false
  s.preCompactCtx = 0
  s.resumedAt = 0
  s.coldResume = null
  s.transcript = 0
  s.ackedAt = 0
  // The plan figures are the account's, not the conversation's, so they stay; a step of the old conversation does not
  // date the new one's reading.
  s.planStepAt = 0
  s.coldWritePending = false
  s.misses = []
  s.sessionUsage = emptySessionUsage()
  s.waitForTurn = false
  s.stepWrites = null
  s.testOnce = false
  // The last receipt priced the old conversation's context; the next one's first ping makes its own.
  s.last = null
  s.warmReceipts = []
  s.idleSpentUsd = 0
  s.idleGen++
  s.skipping = false
  s.skipSaid = false
  outdate(s)
  disarm(s)
}

/**
 * What the resume fields say about the cache, for a process that has no report until its first response: a cache the
 * engine calls expired inside the hour is the five-minute one, and is cold whatever the clock here would say. Nothing
 * else names a lifetime. The engine's rewrite estimate is no evidence of one, since a managed price can sit anywhere,
 * so everything else stays on the one-hour clock and the one-hour price until a report arrives.
 */
function resumedCache(s: State, e: ResumeFields, now: number): CacheReport | null {
  if (e.prompt_cache_likely_expired !== true || now - s.lastRequestAt >= TTL_MS) return null
  return { ttlMs: SHORT_TTL_MS, expiresAt: Math.min(now, s.lastRequestAt + SHORT_TTL_MS), asOf: s.lastRequestAt }
}

/** Applies a resumed session's fields to the state, with the price to show when it is cold. */
export function seedFromResume(s: State, e: ResumeFields, now: number) {
  if (e.source !== 'resume' && e.source !== 'fork') return
  s.epoch++
  if (typeof e.context_tokens === 'number' && e.context_tokens > 0) s.ctx = e.context_tokens
  if (typeof e.seconds_since_last_response === 'number') {
    s.lastResponseAt = now - e.seconds_since_last_response * 1000
    s.lastRequestAt = s.lastResponseAt
    s.restoredPingAt = 0
    s.resumedAt = 0
  }
  if (typeof e.model === 'string') setModel(s, e.model)
  if (typeof e.seconds_since_last_response === 'number') s.cache = resumedCache(s, e, now)
  s.compacted = false
  s.prefixReady = false
  s.preCompactCtx = 0
  // Claude Code's own estimate is at its list price. A model the Prices option sets, or one on a Bedrock endpoint
  // billed above list, is quoted at the mod's row here too, as on the card and in the guard's question.
  const estimate = e.estimated_cache_write_usd
  const ownRow = userPriced(s.lastModel) || endpointPriced(s.lastModel, s.ctx)
  s.coldResume = e.prompt_cache_likely_expired === true && s.ctx >= BIG_TOKENS
    ? { tokens: s.ctx, usd: typeof estimate === 'number' && !ownRow ? estimate : coldUsd(s) } : null
}

/** A transcript resumed without the time of its last response: that response came after its first launch, so an hour after that launch the cache may be cold. */
function mayBeCold(s: State, now: number): boolean {
  return s.resumedAt > 0 && !s.lastRequestAt && now - s.resumedAt >= ttlOf(s)
}

/** The line for a resumed session whose last response time never arrived: the cache may be cold, and this is what that would cost. */
function unknownText(s: State): string {
  const price = priceOf(s.lastModel, s.ctx)
  const rate = price ? `$${writeRate(price, ttlOf(s))}/MTok` : 'the cache-write rate'
  return `resumed with up to ${s.ctx.toLocaleString('en-US')} tokens of context and no time of its last response, so the cache may be cold. ` +
    `If it is, this message re-writes them at ${rate} = ${fmtUsd(coldUsd(s))}.`
}

/** The conversation was summarized: the next request is the first over the new prefix, and a ping out for the old one is dropped. */
function markCompacted($: EngineInterface, s: State) {
  if (!s.compacted) s.preCompactCtx = s.ctx
  s.compacted = true
  s.prefixReady = false
  // The report described the prefix that was summarized away; its lifetime still holds for the next one.
  if (s.cache) s.cache = { ttlMs: s.cache.ttlMs, expiresAt: 0, asOf: 0, ...(s.cache.byTimer ? { byTimer: true } : {}) }
  s.transcript = 0
  s.ackedAt = 0
  s.restoredPingAt = 0
  outdate(s)
  // The lapse waited for was the old prefix's.
  dropLapse(s)
  redrawOffRow($, s)
  if (s.sid) void forgetWarmPing($, s, s.sid)
}

function statusText(s: State, now: number): string | undefined {
  if (s.stopped) return `keepwarm stopped: ${s.stopped}`
  if (!s.deadline) return undefined
  const pingText = s.last ? ` · last ping read ${fmtTok(s.last.read)} ${fmtUsd(s.last.usd)}` : ''
  // Nothing is sent to a cold cache, and a countdown leading the line reads as warming in progress. A ping of this
  // conversation already out when the hour passes can still come back warm and be followed by another, so that
  // state promises nothing. A cache no ping can hold is not paused either: the next turn brings no ping back.
  const pingOut = s.flight !== null && s.flight.gen === s.gen && s.flight.sentAt === s.lastRequestAt
  if (isCold(s, now) && !pingOut && pingsHold(s)) return `keepwarm paused · cold now, no pings until the next turn · window ends in ${fmtDuration(s.deadline - now)}${pingText}`
  const nextText = !s.lastRequestAt ? ' · waiting for the first turn'
    : awaitingPrefix(s) ? ' · waiting for the first turn after compaction'
    : !pingsHold(s) ? ` · no pings: ${shortLifeText(s)}`
    : isCold(s, now) ? ' · ping sent, waiting for its reply'
    : s.waitForTurn ? ' · nothing to fork yet, first ping after the next turn'
    : s.skipping ? ` · ping skipped, idle budget ${fmtUsd(coldUsd(s) == null ? null : coldUsd(s)! / pingFloor)} reached`
    : s.retries ? ` · API busy, ping retry ${s.retries} of ${MAX_RETRIES}`
    : lapsesFirst(s) ? ` · the cache lapses in ${fmtDuration(expiryOf(s) - now)}, before a ping is due`
    // No countdown to a ping that cannot be sent: a timer may send up to a second early (see ping), and never at or
    // after the deadline.
    : s.lastRequestAt + s.every - 1000 >= s.deadline ? ' · the window ends before a ping is due'
    : ` · ping in ${fmtDuration(s.lastRequestAt + s.every - now)}`
  return `keepwarm ${fmtDuration(s.deadline - now)} left${nextText}${pingText}`
}

/** The read-only view `$.cacheTax.status()` gives other mods. */
export function statusOf(s: State, now: number): CacheTaxStatus {
  const open = !s.stopped && s.deadline > now
  const known = Boolean(s.lastRequestAt) && !awaitingPrefix(s)
  return {
    keepwarm: s.stopped ? 'stopped' : open ? 'on' : 'off',
    leftMs: open ? s.deadline - now : 0,
    always: s.always,
    alwaysMs: s.always ? s.alwaysMs : null,
    autoWarm,
    guard: s.guard === 'warn' ? 'warn' : 'refuse',
    guardFloorUsd: s.guard === 'warn' || !s.guard ? null : s.guard,
    guardLimits: s.limits ? { reservePercent: s.limits.reservePct, ceilingUsd: s.limits.ceilingUsd, fableAndMythos: s.limits.fableMythos } : null,
    cold: known ? isCold(s, now) : null,
    cacheTtlMs: s.cache ? s.cache.ttlMs : null,
    stopped: s.stopped,
    coldWrites: s.misses.length,
    pingSkipped: open && s.skipping,
    idlePingUsd: s.idleSpentUsd,
  }
}

function cacheState(s: State, now: number) {
  return s.stopped ? 'stopped' : !s.lastRequestAt || awaitingPrefix(s) ? 'unknown' : isCold(s, now) ? 'cold' : 'warm'
}

/**
 * What the row says of the cache while keepwarm is off: nothing while no lifetime has been named for this conversation's
 * cache, where the clock would only assume an hour, or while a compacted prefix waits for its first response. A report
 * names one, and before the first report so do the resume fields, for a cache they call expired inside the hour, and a
 * restored ping receipt, for the five minutes its ping held.
 */
function offRowState(s: State, now: number): 'warm' | 'cold' | null {
  return !s.cache || !s.lastRequestAt || awaitingPrefix(s) ? null : isCold(s, now) ? 'cold' : 'warm'
}

/**
 * Has the row drawn again where the option keeps it with keepwarm off: called wherever the cache clock is written and
 * no window's own repaint follows (updateStatus). It does not ask whether a window is open: the draw decides what to
 * show, and a window past its end with a ping still out is open by `s.deadline` and off on the row.
 */
function redrawOffRow($: EngineInterface, s: State) {
  if (s.rowWhenOff && s.hasBand) $.ui.invalidate('ui.render')
}

function dropLapse(s: State) {
  if (s.lapse) s.lapse.cancel()
  s.lapse = null
}

/**
 * Has the row redrawn at the next moment it changes with nothing else to redraw it: when the cache it was just drawn
 * warm for lapses, or when the window it was just drawn for ends, where the row with keepwarm off takes over (a ping
 * still out then leaves no ping timer to do it). Set by the draw itself, so it covers every way a window can end or
 * never open, and dropped only by a draw that needs none: nothing that stops or re-arms a window cancels it, since
 * the draw that would set it again can come after a slow store write or not at all. A request since then moved the
 * lapse: the redraw says warm again and waits for the new one. It only redraws. It is also dropped at a compaction,
 * with a redraw in the same breath, and when the session loses its row.
 */
function markLapse($: EngineInterface, s: State, now: number, at: number) {
  if (s.lapse?.at === at) return
  dropLapse(s)
  const timer = $.clock.after(Math.max(1, at - now), () => {
    if (s.lapse !== mark) return
    s.lapse = null
    redrawOffRow($, s)
  })
  const mark = { at, cancel: () => timer.cancel() }
  s.lapse = mark
}

function displayText(s: State, now: number): string | undefined {
  const window = statusText(s, now)
  // The resume's own price stands here, so the row never quotes a second one beside it.
  if (s.coldResume) {
    const { tokens, usd } = s.coldResume
    return `${window ? `${window} · ` : ''}the next message re-writes ${fmtTok(tokens)} tokens, ${usd == null ? 'price n/a' : `about ${fmtUsd(usd)}`} · /clear starts without them`
  }
  if (!window || s.deadline <= now || s.ctx <= 0 || awaitingPrefix(s)) return window
  const cost = coldUsd(s)
  return `${window} · ${fmtTok(s.ctx)} tokens` + (cost == null ? '' : ` · ${ttlLabel(s)} rewrite up to ${fmtUsd(cost)}`)
}

function paint($: EngineInterface, s: State, now: number) {
  if (s.hasBand) $.ui.invalidate('ui.render')
  else {
    const text = displayText(s, now)
    $.ui.status(text && s.display === 'status' ? `cache-tax · ${cacheState(s, now)} · ${text}` : text)
  }
}

function updateStatus($: EngineInterface, s: State, now: number) {
  paint($, s, now)
  if (s.deadline > now && !s.statusRefresh) {
    // Repaint the countdown independently of the model-request and retry timers.
    const refresh = $.clock.every(STATUS_REFRESH_MS, () => {
      void $.clock.now().then(at => {
        if (s.statusRefresh === refresh) updateStatus($, s, at)
      })
    })
    s.statusRefresh = refresh
  } else if (s.deadline <= now && s.statusRefresh) {
    s.statusRefresh.cancel()
    s.statusRefresh = null
  }
}

/** A main request started, so the price of the cold resume no longer holds. */
function dropColdResume($: EngineInterface, s: State, now: number) {
  if (!s.coldResume) return
  s.coldResume = null
  updateStatus($, s, now)
}

/** Cancels the ping and display timers. Every new ping timer is set right after this, so the tick also says the schedule changed. */
function disarm(s: State) {
  if (s.pending) s.pending.cancel()
  s.pending = null
  if (s.statusRefresh) s.statusRefresh.cancel()
  s.statusRefresh = null
  s.tick++
}

/**
 * What the row above the prompt is drawn with, and the newest word on whether there is one. Word comes two ways: a read
 * of the session's roster of surfaces, and a draw request from a surface that draws a row. Each is numbered as it
 * arrives (`order`); `landed` and `wanted` are the newest one applied.
 */
type Row = { light: boolean; noColor: boolean; order: number; landed: number; wanted: boolean; settling: boolean; cleared: boolean; themeOrder: number }

const drawsRow = (surface: unknown) => surface === 'terminal' || surface === 'desktop'

/**
 * Takes one word on whether a surface that draws a row is here, unless a newer one has already landed, and brings the
 * display in line. One order for both kinds of word is what keeps a slow detach, a slow roster read or a draw that
 * waited on what is beneath it from undoing something newer.
 */
async function observeRow($: EngineInterface, s: State, row: Row, n: number, wanted: boolean) {
  if (n < row.landed) return
  row.landed = n
  row.wanted = wanted
  await settleDisplay($, s, row)
}

/**
 * Brings the display in line with the newest word: the row, or the status entry it replaces. One pass runs at a time
 * and goes round again while the word changes under it, so whatever order attaches, detaches and slow reads come in,
 * it ends with the row on, or with the row off and the status entry written back (`cleared` remembers that the entry
 * was cleared for a row, so it is restored even when the row was already off).
 *
 * Turning on reads what the row is drawn with first, so no draw uses a default. While a row is on the status entry is
 * cleared for the whole session and every surface that asks draws the row, so each change redraws them all. A read
 * that fails turns no row on, writes the status entry back if it was cleared, and leaves the retry to the next word.
 */
async function settleDisplay($: EngineInterface, s: State, row: Row) {
  if (row.settling) return
  row.settling = true
  try {
    for (;;) {
      if (row.wanted && !s.hasBand) {
        const themeOrder = ++row.themeOrder
        const theme = (await $.config.list()).find(entry => entry.key === 'theme')?.value
        // A theme change that landed during the read is the newer word on the theme.
        if (themeOrder === row.themeOrder) row.light = typeof theme === 'string' && theme.startsWith('light')
        const noColor = Boolean(await $.env.get('NO_COLOR'))
        // Whoever drew the row can leave while these are read.
        if (!row.wanted) continue
        row.noColor = noColor
        s.hasBand = true
        row.cleared = true
        $.ui.status(undefined)
        $.ui.invalidate('ui.render')
      } else if (!row.wanted && (s.hasBand || row.cleared)) {
        if (s.hasBand) {
          s.hasBand = false
          dropLapse(s)
          $.ui.invalidate('ui.render')
        }
        const now = await $.clock.now()
        // A surface that draws a row can come back while the clock is read.
        if (row.wanted) continue
        row.cleared = false
        updateStatus($, s, now)
      } else return
    }
  } catch {
    // A read failed. The row is on only once its settings are read, so there is none to undo; but with no row on,
    // a status entry cleared for an earlier one must not stay cleared. It is written back here, and the read that
    // failed is left to the next word.
    if (!s.hasBand && row.cleared) {
      const now = await Promise.resolve($.clock.now()).catch(() => null)
      if (now != null && !s.hasBand) {
        row.cleared = false
        updateStatus($, s, now)
      }
    }
  } finally {
    row.settling = false
  }
}

/**
 * The session's roster of surfaces, or null where it cannot be read. A build that lacks the call throws where it is
 * made, and a read can fail; neither may stop the hook that asked.
 */
export async function readSurfaces($: Pick<EngineInterface, 'session'>): Promise<readonly unknown[] | null> {
  try {
    return await $.session.surfaces()
  } catch {
    return null
  }
}

/**
 * Reads the session's roster of surfaces and applies it: there is a row while Display is `band` and a terminal or the
 * desktop app is on it. Called at a session's start and whenever a client joins or leaves, since a session run through
 * the SDK, as the desktop app runs its own, starts with no surface. The roster is the engine's, so no client is tracked
 * here. The read is numbered as it begins.
 *
 * Where the roster cannot be read, a later read changes nothing: what was last seen stands. A session's start goes by
 * the surface it started on, which is word from when the start was raised, before anything beneath it was awaited: it
 * carries the number taken then, so a client that joined or left while the start waited is the newer word.
 */
async function settleRow($: EngineInterface, s: State, row: Row, start?: { surface: unknown; order: number }) {
  const n = ++row.order
  if (s.display !== 'band') return observeRow($, s, row, n, false)
  const surfaces = await readSurfaces($)
  if (surfaces) await observeRow($, s, row, n, surfaces.some(drawsRow))
  else if (start) await observeRow($, s, row, start.order, drawsRow(start.surface))
}

/** A client joined or left: what is beneath answers first, then the roster is read, numbered after that answer. */
async function joined<R>($: EngineInterface, s: State, row: Row, beneath: R | Promise<R>): Promise<R> {
  const r = await beneath
  await settleRow($, s, row)
  return r
}

/** Outdates any ping in flight: /clear, a resume, compaction or stop replaced the state it was sent for. Re-arming or extending the window does not, so a ping out at that moment still counts; a main request outdates it through the request clock. */
function outdate(s: State) {
  s.gen++
}

// The window and its ping period belong to the session that armed them, so a
// second session, or one resumed from another transcript, never inherits them
// and cannot turn them off. The always switch and the guard mode stay global.
function deadlineKey(s: State): string {
  return `${KEY_DEADLINE}:${s.sid}`
}

function everyKey(s: State): string {
  return `${KEY_EVERY}:${s.sid}`
}

function ackedKey(s: State): string {
  return `${KEY_ACKED}:${s.sid}`
}

function validDeadline(value: unknown, now: number): value is number {
  return typeof value === 'number' && value > now && value <= now + MAX_WINDOW_MS
}

/** The lifetime a stored ping receipt was written under: an hour unless it names the five-minute cache. */
function receiptTtl(value: unknown): number {
  return value && typeof value === 'object' && (value as { ttlMs?: unknown }).ttlMs === SHORT_TTL_MS ? SHORT_TTL_MS : TTL_MS
}

function matchingWarmPing(value: unknown, build: string, model: string | null, responseAt: number, now: number): number {
  if (!model || !value || typeof value !== 'object') return 0
  const receipt = value as Record<string, unknown>
  if (receipt.build !== build || receipt.model !== model) return 0
  if (typeof receipt.responseAt !== 'number' || !(Math.abs(receipt.responseAt - responseAt) < ACK_SLACK_MS)) return 0
  const ttl = receiptTtl(value)
  return typeof receipt.at === 'number' && receipt.at > Math.max(responseAt, receipt.responseAt) && receipt.at > now - ttl && receipt.at <= now ? receipt.at : 0
}

function forgetWarmPing($: EngineInterface, s: State, sid: string) {
  return persist($, s, `${KEY_WARM}:${sid}`).catch(() => {})
}

// An in-flight store operation cannot be cancelled. Queue each key in intent order and let a newer
// mutation replace a queued one. Independent sessions and keys do not wait on each other.
async function persist($: EngineInterface, s: State, key: string, value?: unknown) {
  const previous = s.storeWrites.get(key)
  const apply = () => value === undefined ? $.store.delete(key) : $.store.set(key, value)
  const write: Promise<void> = previous
    ? previous.catch(() => {}).then(() => s.storeWrites.get(key) === write ? apply() : undefined)
    : apply()
  s.storeWrites.set(key, write)
  try {
    await write
  } finally {
    if (s.storeWrites.get(key) === write) s.storeWrites.delete(key)
  }
}

/** Clears this session's own dead window and the bare keys a store written before 2.1.1 still holds. Other sessions' keys are left alone here: a read followed by a delete cannot be made atomic against their renewal. Only `/cache-tax prune` deletes them, when a person runs it. */
async function prune($: EngineInterface, s: State, now: number) {
  const gen = s.windowGen
  for (const key of [KEY_DEADLINE, deadlineKey(s)]) {
    const deadline = await $.store.get(key)
    if (gen !== s.windowGen) return
    if (deadline === undefined || validDeadline(deadline, now)) continue
    const suffix = key.slice(KEY_DEADLINE.length)
    await Promise.all([persist($, s, key), persist($, s, KEY_EVERY + suffix), suffix ? forgetWarmPing($, s, suffix.slice(1)) : undefined])
  }
}

/**
 * `/cache-tax prune`: deletes the keys of windows that ended more than 168 hours ago, which a session that never came
 * back leaves behind. `acked:` keys stay, since the guard never expires one. Each deadline is read right before its
 * delete and the keys beside it go after it. Deletes go straight to the store, not through `persist`, so nothing this
 * session writes waits on them.
 */
async function pruneEnded($: EngineInterface, s: State, now: number): Promise<string> {
  let listed: Set<string>
  try {
    listed = new Set(await $.store.keys())
  } catch {
    return 'prune could not list the stored keys, so nothing was removed'
  }
  // This session looks after its own: the conversation it sits in, one it is ending, and any key it still has a write
  // out for. Asked again before every delete, since a resume can move the process while the prune runs.
  const mine = (id: string, key: string) => id === s.sid || id === s.endingSid || s.storeWrites.has(key)
  const removed = { [KEY_DEADLINE]: 0, [KEY_EVERY]: 0, [KEY_WARM]: 0 }
  let failed = 0
  for (const key of listed) {
    if (!key.startsWith(`${KEY_DEADLINE}:`)) continue
    const id = key.slice(KEY_DEADLINE.length + 1)
    try {
      const deadline = await $.store.get(key)
      // Nothing awaits between this check and the delete.
      if (typeof deadline !== 'number' || !(deadline < now - MAX_WINDOW_MS) || mine(id, key)) continue
      await $.store.delete(key)
      removed[KEY_DEADLINE]++
      for (const kind of [KEY_EVERY, KEY_WARM] as const) {
        const beside = `${kind}:${id}`
        if (!listed.has(beside)) continue
        // A window written again since its deadline was deleted keeps what was written with it.
        if (await $.store.get(key) !== undefined || mine(id, beside)) break
        await $.store.delete(beside)
        removed[kind]++
      }
    } catch {
      failed++
    }
  }
  const windows = removed[KEY_DEADLINE]
  const left = failed ? `. The store failed on ${failed} window${failed === 1 ? '' : 's'}, so some old keys may be left` : ''
  if (!windows) return `no keys were removed for windows that ended more than 168 hours ago${left}`
  return `removed ${windows} window${windows === 1 ? '' : 's'} that ended more than 168 hours ago ` +
    `(keys deleted: ${removed[KEY_DEADLINE]} deadline, ${removed[KEY_EVERY]} ping period, ${removed[KEY_WARM]} warm ping)${left}`
}

async function stop($: EngineInterface, s: State, why: string | null, forgetAlways = false) {
  s.windowGen++
  // Set before any await, so a window being opened at the same moment sees the off and does not write itself back.
  if (forgetAlways) {
    s.always = false
    s.offs++
  }
  s.deadline = 0
  s.every = PING_AFTER_MS
  s.stopped = why
  s.retries = 0
  s.skipping = false
  s.skipSaid = false
  outdate(s)
  disarm(s)
  // The window is closed from here, and the deletes below can be slow or fail: the row kept with keepwarm off takes
  // over now, with its own redraw at the lapse.
  redrawOffRow($, s)
  const deletes = s.sid ? [persist($, s, deadlineKey(s)), persist($, s, everyKey(s)), forgetWarmPing($, s, s.sid)] : []
  if (forgetAlways) deletes.push(persist($, s, KEY_ALWAYS))
  await Promise.all(deletes)
  updateStatus($, s, await $.clock.now())
}

/** The conversation ended under /clear or an in-process resume. The next one's id cannot be read until the engine has switched, so the state is left unseated. */
async function endConversation($: EngineInterface, s: State, reason: 'clear' | 'resume') {
  // Claimed before any await: a second end or a classic start for the same conversation finds it already gone, and an
  // end cut short by its budget leaves no timer and no old id behind, only the keys below.
  const keys = [deadlineKey(s), everyKey(s), ackedKey(s)]
  const ending = s.sid
  const shown = s.coldResume !== null
  s.commandGen++
  s.windowGen++
  resetForClear(s)
  s.sid = ''
  s.endingSid = ending
  // /clear ends the conversation the window was armed for. A resume carries the window on to the next one, under its
  // id: the old id's keys go here, or a /keepwarm off there could never find them and the old session would re-arm them.
  if (reason === 'clear') {
    s.deadline = 0
    s.every = PING_AFTER_MS
    s.stopped = null
    s.retries = 0
  }
  redrawOffRow($, s)
  await Promise.all([
    ...keys.map(key => persist($, s, key)),
    forgetWarmPing($, s, ending),
    // The next conversation may raise nothing for a while and the store can be slow, so the old price waits for neither.
    shown ? $.clock.now().then(now => paint($, s, now)) : undefined,
  ])
  if (reason === 'clear') updateStatus($, s, await $.clock.now())
}

/** Reads the session the process runs now: its id, its model and the engine's figures for its context. Returns the time read with them. */
async function seat($: EngineInterface, s: State, id?: string): Promise<number> {
  // The classic resume event can seat the conversation before session.start on the CLI.
  if (!s.build) {
    const host = await $.session.version().catch(() => undefined)
    s.build = host?.version && host.builtAt ? `${host.version}@${host.builtAt}` : ''
  }
  s.sid = id ?? await $.session.id()
  s.endingSid = ''
  s.epoch++
  setModel(s, await $.session.model())
  const sid = s.sid
  const seated = s.sessionUsage
  const cacheSeq = ++s.usageSeq
  const cacheAsOf = s.lastRequestAt
  const usage = await $.session.usage()
  // A /clear or a resume during the read ended the conversation it was made for: its figures describe that one, and
  // the state now belongs to the next (or to none yet), so nothing of it is published. The tally object is new for
  // each conversation, so it also tells a conversation left and come back to from the one this read began in.
  const own = () => s.sid === sid && s.sessionUsage === seated
  if (own()) {
    keepCacheReport(s, usage, cacheAsOf, cacheSeq)
    if (cacheSeq >= s.usageLanded && usage.context.tokens) {
      s.usageLanded = cacheSeq
      s.ctx = usage.context.tokens
    }
  }
  const now = await $.clock.now()
  // A resumed transcript's last response came somewhere between its first launch and now; only the resume fields say where.
  if (own()) s.resumedAt = !s.lastRequestAt && usage.context.tokens ? usage.startedAt : 0
  return now
}

/** Seats the state in the conversation that followed a /clear or a resume, once, and arms what always or a window opened meanwhile asks for. */
async function reseat($: EngineInterface, s: State) {
  if (s.sid) return
  const id = await $.session.id()
  // The host still answers with the conversation being ended: the next one is not there to seat yet, so nothing is
  // seated under the old id, and a window opened meanwhile waits in memory for the id it belongs to.
  if (id === s.endingSid) return
  const now = await seat($, s, id)
  // Always is a floor here too: a longer window carried through a resume keeps its own end. A /clear left none.
  if (s.always) await startWindow($, s, Math.max(s.alwaysMs, s.deadline - now), PING_AFTER_MS)
  // A window carried over, or armed while the conversation was ending, is written under this id.
  else if (s.deadline) await startWindow($, s, s.deadline - now, s.every)
  else updateStatus($, s, now)
}

async function arm($: EngineInterface, s: State) {
  disarm(s)
  s.retries = 0
  // With no window there is nothing to arm, but what called this, such as a turn's end, may have changed the row.
  if (!s.deadline) return redrawOffRow($, s)
  const now = await $.clock.now()
  // A window turned off while the clock was read has nothing left to arm, and its stop is done: it is not stopped
  // a second time, which would clear what the first stop said and count as newer than a window being opened meanwhile.
  if (!s.deadline) return
  // A timer set while the clock was read, such as a retry, is replaced here, never left running beside this one;
  // from this line to the assignment below nothing awaits.
  disarm(s)
  s.retries = 0
  if (now >= s.deadline) return stop($, s, null)
  // A cold window still needs expiry cleanup, but must not send a model request.
  if (s.lastRequestAt && !awaitingPrefix(s) && !isCold(s, now)) {
    const untilCold = expiryOf(s) - now
    // Waiting for a turn, past a skipped ping, or at a period the cache does not live through, nothing is sent, but
    // the window wakes when the cache goes cold so the row says so.
    if (s.waitForTurn || s.skipping || !pingsHold(s)) s.pending = $.clock.after(Math.min(s.deadline - now, untilCold), () => { void arm($, s) })
    else {
      const delay = Math.min(s.deadline - now, untilCold, Math.max(1000, s.lastRequestAt + s.every - now))
      s.pending = $.clock.after(delay, () => { void ping($, s) })
    }
  } else {
    s.pending = $.clock.after(s.deadline - now, () => { void arm($, s) })
  }
  updateStatus($, s, now)
}

/**
 * A ping timer fired. A state that was whole is whole again once the ping has run to its end; one that was not stays
 * open, since a ping brings no context size and no model: a turn's end that failed is not mended by a timer (settle).
 */
async function ping($: EngineInterface, s: State) {
  s.pending = null
  if (!s.deadline) return
  const whole = s.settled === s.epoch
  const epoch = ++s.epoch
  await sendPing($, s)
  if (whole) settle(s, epoch, null)
}

async function sendPing($: EngineInterface, s: State) {
  const tick = s.tick
  const modelSeq = ++s.modelSeq
  const model = await $.session.model()
  // The timer reads the engine's report again as it fires: a turn still running may have been answered since the last
  // turn ended. A read that fails leaves the ping to the last report.
  const cacheSeq = ++s.usageSeq
  const usage = await Promise.resolve($.session.usage()).catch(() => null)
  const now = await $.clock.now()
  // A timer set or cancelled while the clock was read (an extension, a retry, a turn) owns the window now;
  // if that left no timer, a window still open is armed again rather than left without one.
  if (s.tick !== tick) return s.pending || s.inFlight ? undefined : arm($, s)
  // Past the check above no /clear or resume came between (each cancels the timer), so the report is this conversation's.
  if (usage) keepShorterLifetime(s, usage, cacheSeq)
  if (model) setModel(s, model, modelSeq)
  // One fork at a time: the one already out re-arms when it settles. Checked after the await, and set
  // below with no await in between, so two timers can never both send.
  if (s.inFlight) return
  if (now >= s.deadline) return arm($, s)
  if (isCold(s, now)) return arm($, s)
  if (awaitingPrefix(s) || s.waitForTurn || !s.lastRequestAt) return arm($, s)
  // A report since this timer was set can name a lifetime the period does not fit inside.
  if (!pingsHold(s)) return arm($, s)
  // A request since this timer was set moved the clock; schedule from it.
  if (now - s.lastRequestAt < s.every - 1000) return arm($, s)
  // A host that slept past a retry's slot must not send it inside the last minute.
  if (s.retries && now >= expiryOf(s) - MIN_PING_MS) return stop($, s, s.retryReason + afterRetries(s.retries))
  if (underFloor(s)) {
    if (!s.skipSaid) $.ui.log(skipText(s))
    s.skipSaid = true
    s.skipping = true
    return arm($, s)
  }
  const gen = s.gen
  const sentAt = s.lastRequestAt
  const sid = s.sid
  const idleGen = s.idleGen
  const sessionUsage = s.sessionUsage
  s.inFlight = true
  s.flight = { gen, sentAt }
  const sent = await $.model.fork({ prompt: PING_PROMPT }).then(reply => ({ reply }), (err: unknown) => ({ err }))
  const at = await $.clock.now()
  s.inFlight = false
  s.flight = null
  // Stopping a timer cannot refund an already-sent request. Only a new break or conversation drops its spend.
  if (s.sid === sid && s.sessionUsage === sessionUsage && 'reply' in sent && sent.reply && 'usage' in sent.reply) {
    const u = sent.reply.usage
    const price = priceOf(model, u.input_tokens + u.cache_read_input_tokens + u.cache_creation_input_tokens)
    const usd = price ? pingUsd(u, price) : null
    if (u.input_tokens + u.output_tokens + u.cache_read_input_tokens + u.cache_creation_input_tokens > 0) {
      sessionUsage.pings++
      if (usd == null) sessionUsage.unpriced++
      else sessionUsage.pingUsd += usd
    }
    if (s.idleGen === idleGen) {
      s.idleSpentUsd = s.idleSpentUsd == null || usd == null ? null : s.idleSpentUsd + usd
      const warm = u.cache_read_input_tokens > 0 && u.cache_creation_input_tokens < WARM_WRITE_SHARE * u.cache_read_input_tokens
      if (sent.reply.isAnswered && warm) s.warmReceipts = [...s.warmReceipts, { at: now, read: u.cache_read_input_tokens, write: u.cache_creation_input_tokens, input: u.input_tokens, output: u.output_tokens, usd, warm }].slice(-5)
    }
  }
  // Checked after the last await. A stop, /clear, resume or compaction, or a main request that moved the
  // cache clock, replaced what this fork was sent for: its reply is dropped and the window armed afresh.
  if (gen !== s.gen || s.lastRequestAt !== sentAt) return s.pending ? undefined : arm($, s)
  if ('err' in sent) return stop($, s, `the ping failed, ${sent.err instanceof Error ? sent.err.message : String(sent.err)}`)
  const reply = sent.reply
  if (reply === null) return stop($, s, 'the engine did not send the ping, either the snapshot was cold or the API call failed')
  if (reply.isAnswered === false) {
    // A restarted process has no conversation to fork until its first turn; the window waits for one instead of ending.
    if (reply.reason === 'nothing-to-fork') {
      // Said once per wait: /keepwarm already answered "on", and the status row alone does not tell anyone to act.
      if (!s.waitForTurn) $.ui.log('keepwarm is on, but there is nothing to fork yet, so no ping goes out until your next message. Send one more message and the pings start.')
      s.waitForTurn = true
      return arm($, s)
    }
    const reason = reply.reason === 'api-error' ? `the API call failed${reply.status === null ? '' : ` (${reply.status})`}`
      : reply.reason === 'aborted' ? 'the ping was interrupted'
      : 'the ping returned no text'
    // A busy or failing API is usually brief; retry while a ping can still land a minute before the cache goes cold.
    if (reply.reason === 'api-error' && (reply.status === null || reply.status === 429 || reply.status >= 500)) {
      const wait = MIN_PING_MS * 2 ** s.retries
      if (s.retries < MAX_RETRIES && at + wait < Math.min(s.deadline, expiryOf(s) - MIN_PING_MS)) {
        s.retries++
        s.retryReason = reason
        // Replaces any timer set while the fork was out, such as a window extension's, so only the retry fires.
        disarm(s)
        s.pending = $.clock.after(wait, () => { void ping($, s) })
        updateStatus($, s, at)
        return
      }
    }
    return stop($, s, reason + afterRetries(s.retries))
  }
  const u = reply.usage
  const price = priceOf(model, u.input_tokens + u.cache_read_input_tokens + u.cache_creation_input_tokens)
  const warm = u.cache_read_input_tokens > 0 && u.cache_creation_input_tokens < WARM_WRITE_SHARE * u.cache_read_input_tokens
  const usd = price ? pingUsd(u, price) : null
  s.last = { at: now, read: u.cache_read_input_tokens, write: u.cache_creation_input_tokens, input: u.input_tokens, output: u.output_tokens, usd, warm }
  if (!warm) return stop($, s, `the ping read ${fmtTok(u.cache_read_input_tokens)} and wrote ${fmtTok(u.cache_creation_input_tokens)} tokens (${fmtUsd(usd)}), the cache was already gone`)
  s.skipSaid = false
  s.lastRequestAt = now
  // A receipt for the one-hour cache keeps the shape every earlier release wrote; a shorter lifetime is named, so a
  // restart does not read the ping as good for an hour.
  const record = { at: now, responseAt: s.lastResponseAt, model, build: s.build, ...(ttlOf(s) === TTL_MS ? {} : { ttlMs: ttlOf(s) }), ...(s.cache?.byTimer ? { byTimer: true } : {}) }
  // Receipt storage is optional: a failed write must not interrupt warming in this process.
  const save = sid && model && s.build && s.lastResponseAt ? persist($, s, `${KEY_WARM}:${sid}`, record).catch(() => {}) : undefined
  await Promise.all([save, arm($, s)])
}

function nextPingUsd(s: State): number | null {
  const estimates = s.warmReceipts.map(last => {
    const write = Math.min(last.write, WARM_WRITE_SHARE * s.ctx)
    const price = priceOf(s.lastModel, s.ctx + write + last.input)
    return price ? pingUsd({ cache_read_input_tokens: s.ctx, cache_creation_input_tokens: write, input_tokens: last.input, output_tokens: last.output }, price) : null
  }).filter((price): price is number => price != null)
  return estimates.length ? Math.min(...estimates) : null
}

function underFloor(s: State): boolean {
  const rewrite = coldUsd(s)
  const nextUsd = nextPingUsd(s)
  return pingFloor > 0 && s.ctx > 0 && rewrite != null && nextUsd != null && s.idleSpentUsd != null &&
    reaches(s.idleSpentUsd + nextUsd, rewrite / pingFloor)
}

function skipText(s: State): string {
  return `keepwarm skipped a ping: this break spent ${fmtUsd(s.idleSpentUsd)}; the next ping is estimated at ${fmtUsd(nextPingUsd(s))}, reaching the rewrite (${fmtUsd(coldUsd(s))}) divided by ${pingFloor}. ` +
    'The cache is left to go cold; your next turn starts a new budget. Ping floor 0 disables this limit.'
}

function afterRetries(n: number): string {
  return n ? ` after ${n} ${n === 1 ? 'retry' : 'retries'}` : ''
}

/** The reply to an arming command; on a cold cache it says when the first ping can come. */
/** How long keepwarm holds the cache after a paid cold write: the rolling window when always is on. */
function holdMs(s: State, now: number): number {
  // With always and Auto keepwarm off, only a window armed by hand holds the cache, until its own deadline.
  // A paid cold write never shortens a window armed by hand that outlasts the one it would arm.
  return Math.max(s.always ? s.alwaysMs : autoWarm ? AUTO_WARM_MS : 0, s.deadline - now)
}

/** The "Auto keepwarm" option: whether a paid cold write arms keepwarm for three hours by itself. Set in register. */
let autoWarm = true

/** Reads the "autoWarm" option: anything but "off" keeps the default, on. */
export const autoWarmFrom = (options: Record<string, unknown> | undefined): boolean => options?.autoWarm !== 'off'

/** Divides a rewrite into the idle-break budget; 0 disables the comparison. */
let pingFloor = DEFAULT_PING_FLOOR

/** Reads the "pingFloor" option: a number of 0 or more, else the default. */
export const pingFloorFrom = (options: Record<string, unknown> | undefined): number => {
  const value = options?.pingFloor
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : DEFAULT_PING_FLOOR
}

/** The ping period the window a paid cold write leaves would run at: always arms the default, anything else keeps this session's. */
function holdEvery(s: State): number {
  return s.always ? PING_AFTER_MS : s.every
}

/** Whether a paid cold write leaves keepwarm holding the cache: always on, the Auto keepwarm option, or a window armed by hand. */
function holds(s: State, now: number): boolean {
  return autoWarm || s.always || s.deadline > now
}

/**
 * What the guard says about keepwarm after a paid cold write; `then` is the wording of the refusal, and `empty` is
 * whether the question it follows said nothing was cached.
 */
function holdNote(s: State, now: number, then: boolean, empty = nothingCached(s)): string {
  if (empty) return 'keepwarm has nothing to hold unless this send writes a cache'
  if (!holds(s, now)) return 'keepwarm stays off (/keepwarm to arm it)'
  if (!pingsHold(s, holdEvery(s))) return `keepwarm sends no pings: ${shortLifeText(s, holdEvery(s))}`
  if (pingFloor > 0) return `keepwarm will be armed for up to ${fmtDuration(holdMs(s, now))}` + (coldUsd(s) == null ? '' : ', but may stop sooner at the idle spending limit')
  return then ? `keepwarm will then hold the cache for ${fmtDuration(holdMs(s, now))}` : `keepwarm will hold the cache for ${fmtDuration(holdMs(s, now))} once it lands`
}

function noRewriteText(s: State, now: number): string {
  const outcome = s.deadline > now && !s.stopped
    ? s.always ? `Always keeps keepwarm armed for up to ${fmtDuration(s.deadline - now)}.`
      : `The existing keepwarm window remains armed for up to ${fmtDuration(s.deadline - now)}; it was not extended for a cold write.`
    : s.stopped ? `Keepwarm remains stopped: ${s.stopped}. No automatic warming window was opened.`
      : !autoWarm ? 'Auto keepwarm is off; keepwarm stays off.'
        : 'No automatic warming window was opened; /keepwarm to arm one.'
  return `No cold rewrite was detected in the reported usage. ${outcome}`
}

/**
 * What an arming reply can say of the pings ahead, if nothing else is sent in the window. `count` is the schedule run
 * from now: the pings `due`, the ones the idle spending limit lets out (`sent`), how long the cache then lasts, and the
 * price of a ping, a warm turn and a cold write. `spent`: this break's budget is used up, so none goes out before the
 * next turn. `never`: one ping alone reaches the limit. `unknown`: pings may go out and cannot be counted.
 */
type PingPlan =
  | { kind: 'count'; windowMs: number; due: number; sent: number; warmFor: number; aloneFor: number; each: number; warm: number; cold: number }
  | { kind: 'never'; each: number }
  | { kind: 'spent' }
  | { kind: 'unknown' }

/**
 * Marks the state whole once a main turn's end has run to its last line, or keeps it whole after a ping: only if
 * nothing else began since it did, and no turn's end, compaction or ping is still under way (State.epoch). `model` is
 * the one a turn's end wrote the cache on: evidence from one that something overtook is not kept.
 */
function settle(s: State, epoch: number, model: string | null) {
  if (epoch !== s.epoch || s.settling || s.inFlight) return
  s.settled = epoch
  if (model) s.cachedModel = model
}

/**
 * Runs the schedule and the idle spending limit over a window, from what the mod already holds and with nothing sent.
 * Null when there is nothing to count: no ping can go out, or the model has no price, so the limit stops none.
 *
 * It counts from now, with the state whole (State.epoch), and never from a turn that has not ended. What that turn leaves is
 * that turn's to settle: the always switch it reads from the store every pane shares, Auto keepwarm's own window after
 * a cold write, the model it runs on and the lifetime it reports. So a cache that is cold, or gone before the next ping
 * can be sent, has no count. Nor has one where Claude Code reports nothing cached, the context size is not known, or
 * the model is not known to be the one the cache was written for (`switched`: a ping then finds no cache to read).
 *
 * A ping is priced as the limit prices the next one (nextPingUsd), or at the bare cache read before there is a receipt;
 * a later one can cost more, so this is an estimate.
 */
function pingPlan(s: State, now: number, windowMs: number, switched: boolean): PingPlan | null {
  if (!pingsHold(s)) return null
  const cold = coldUsd(s)
  const warm = warmUsd(s)
  if (cold == null || warm == null) return null
  // Whole only if nothing has begun since the state last settled: whatever is under way began by bumping the epoch.
  if (nothingCached(s) || s.ctx <= 0 || awaitingPrefix(s) || switched || s.settled !== s.epoch) return { kind: 'unknown' }
  // As the timer decides it: a cache gone by the time the next ping can be sent, a cold one included, gets none.
  const first = Math.max(1000, s.lastRequestAt + s.every - now)
  if (!s.lastRequestAt || expiryOf(s) <= now + first || s.waitForTurn) return { kind: 'unknown' }
  const due = windowMs > first ? Math.ceil((windowMs - first) / s.every) : 0
  if (!due) return null
  const each = nextPingUsd(s) ?? warm
  // One ping with no price leaves this break's spend unknown, and the limit then stops nothing.
  const spent = s.idleSpentUsd
  let sent = 0
  while (!s.skipping && sent < due) {
    // The limit judges by a receipt, so with none yet the first ping goes out whatever it costs.
    const judged = pingFloor > 0 && spent != null && (sent > 0 || s.warmReceipts.length > 0)
    if (judged && reaches(spent + (sent + 1) * each, cold / pingFloor)) break
    sent++
  }
  // After a skipped ping, or with no room for the next one, nothing goes out before the next turn starts a new budget;
  // and a ping that alone reaches the limit is skipped on a new budget too.
  if (!sent) return pingFloor > 0 && s.warmReceipts.length > 0 && reaches(each, cold / pingFloor) ? { kind: 'never', each } : { kind: 'spent' }
  const aloneFor = expiryOf(s) - now
  return { kind: 'count', windowMs, due, sent, warmFor: first + (sent - 1) * s.every + ttlOf(s), aloneFor, each, warm, cold }
}

/** How many of the pings due the idle spending limit lets out. */
function allowsText({ due, sent }: { due: number; sent: number }): string {
  return `the idle spending limit allows ${sent < due ? `${sent} of ${due} pings` : due === 1 ? 'the one ping' : `all ${due} pings`}`
}

/**
 * What an arming reply says of the idle spending limit beside the window: how many pings it allows, or that they may
 * stop sooner where that cannot be worked out. Where the limit leaves the cache cold before the window ends, or sends
 * no ping at all, estimateText says so instead.
 */
function limitNote(plan: PingPlan | null, where = ''): string {
  if (pingFloor <= 0 || !plan) return ''
  if (plan.kind === 'unknown') return '; pings may stop sooner at the idle spending limit'
  if (plan.kind !== 'count' || plan.warmFor <= plan.windowMs) return ''
  return `; ${where}${allowsText(plan)}${plan.sent < plan.due ? ', enough to keep the cache warm until the window ends' : ''}`
}

/**
 * What coming back at the end of the window costs with keepwarm (its pings and the send after them) against without it,
 * to follow an arming reply; empty with nothing to count. Without keepwarm that send is warm too while the cache would
 * still be alive by itself, so the pings are then all extra. Where the limit ends the pings early, the return is cold
 * and the pings are spent on top.
 */
function estimateText(plan: PingPlan | null, now: number): string {
  if (!plan || plan.kind === 'unknown') return ''
  if (plan.kind === 'spent') return '.\nThis break has reached the idle spending limit, so no ping goes out until your next turn, which starts a new budget'
  if (plan.kind === 'never') return `.\nEvery ping would be skipped: one, estimated at $${plan.each.toFixed(plan.each < 0.01 ? 4 : 2)}, already reaches the idle spending limit`
  const { windowMs, due, sent, warmFor, each, warm, cold } = plan
  const pings = `${sent} ping${sent === 1 ? '' : 's'}`
  const spent = sent * each
  // One precision for the whole estimate, finer when it comes to under a cent, and each difference is taken between the
  // amounts as shown, so the line adds up.
  const digits = spent + warm < 0.01 ? 4 : 2
  const show = (usd: number) => '$' + usd.toFixed(digits)
  const against = (usd: number) => {
    const saved = Number((Number(cold.toFixed(digits)) - Number(usd.toFixed(digits))).toFixed(digits))
    return saved > 0 ? `saving ${show(saved)}` : saved < 0 ? `costing ${show(-saved)} more` : 'the same'
  }
  const back = `estimated ${show(spent + warm)} (${pings} + warm turn) instead of ${show(cold)} (cold write), ${against(spent + warm)}`
  const text = windowMs < plan.aloneFor ? `costs about ${show(spent)} extra (${pings}): the cache would still be warm at the end of the window without keepwarm`
    : !(sent < due && warmFor <= windowMs) ? back
    : `${allowsText(plan)}, so the cache is cold after ${fmtDuration(warmFor)}, at ${fmtClockTime(now + warmFor, now)}. ` +
      `Back just before that: ${back}. At the end of the window: ${show(spent + cold)} (${pings} + cold write), ${against(spent + cold)}`
  return `.\n${text[0]!.toUpperCase()}${text.slice(1)}`
}

function armedText(s: State, now: number, windowMs: number, plan: PingPlan | null, until?: number): string {
  const on = `keepwarm on ${until === undefined ? `for ${fmtDuration(windowMs)}` : `until ${fmtClockTime(until, now)} (${fmtDuration(windowMs)})`}`
  if (!pingsHold(s)) return `${on}, but no ping will go out: ${shortLifeText(s)}. A period under ${ttlLabel(s)} does, such as /keepwarm 30m every 4m`
  const every = s.every
  const delay = s.lastRequestAt && !awaitingPrefix(s) && !isCold(s, now) ? Math.max(1000, s.lastRequestAt + s.every - now) : every
  if (windowMs <= delay) return `${on}. At the current timing, the window ends before a ping is due; use a longer window or a shorter every period`
  if (isCold(s, now)) return `${on}. The cache is cold now, so the first ping comes ${fmtDuration(every)} after the next turn` + limitNote(plan)
  if (s.lastRequestAt && !awaitingPrefix(s) && lapsesFirst(s)) return `${on}. The cache lapses in ${fmtDuration(expiryOf(s) - now)}, before a ping is due, so the first ping comes ${fmtDuration(every)} after the next turn` + limitNote(plan)
  return `${on}, a ping ${fmtDuration(every)} after each idle stretch keeps the cache read, not re-written` + limitNote(plan)
}

// A /keepwarm off after `offs` was read wins: the window it cancelled is not written back. A caller that awaited
// before deciding to open a window passes the count it read first. An always renewal also passes the always
// generation it read, so a /keepwarm always meanwhile wins the same way. Answers whether the window it asked for is
// open as the call returns: an off, another window, the conversation's end or the window running out during any of its
// waits makes that false, a renewal that keeps its end does not. What the caller says next must follow the answer, and
// is said before any further wait.
async function startWindow($: EngineInterface, s: State, windowMs: number, every: number, offs = s.offs, gen = s.alwaysGen, expectedSid = s.sid): Promise<boolean> {
  if (s.sid !== expectedSid || s.offs !== offs || s.alwaysGen !== gen) return false
  const windowGen = ++s.windowGen
  const now = await $.clock.now()
  if (s.windowGen !== windowGen || s.sid !== expectedSid || s.offs !== offs || s.alwaysGen !== gen) return false
  return openWindow($, s, now + windowMs, every, windowGen)
}

/** Opens a window that ends at that moment, and answers as startWindow does. Nothing awaits before the state is written, so a check made just before the call still holds. */
async function openWindow($: EngineInterface, s: State, deadline: number, every: number, windowGen = ++s.windowGen): Promise<boolean> {
  s.every = every
  s.deadline = deadline
  s.stopped = null
  // Unseated, between a conversation's end and the host reporting the next, the window has no id to be written under; the seat writes it.
  if (s.sid) {
    await Promise.all([
      persist($, s, everyKey(s), every === PING_AFTER_MS ? undefined : every),
      persist($, s, deadlineKey(s), deadline),
    ])
  }
  if (s.windowGen === windowGen) await arm($, s)
  return s.deadline === deadline
}

function card(s: State, now: number): string {
  const lines: string[] = []
  lines.push(`${s.lastModel ?? 'model not seen yet'}`)
  if (awaitingPrefix(s)) lines.push('State: reset by compaction, waiting for the first turn')
  else if (s.resumedAt) lines.push(mayBeCold(s, now) ? 'State: unknown, resumed without the time of its last response' : `State: resumed without the time of its last response, warm for up to ${fmtDuration(s.resumedAt + ttlOf(s) - now)} more`)
  else if (!s.lastRequestAt) lines.push('State: no request yet this session')
  else if (isCold(s, now) && nothingCached(s)) lines.push(`State: nothing cached, as Claude Code reports for the last request, ${fmtDuration(now - s.lastRequestAt)} ago`)
  else if (isCold(s, now)) lines.push(`State: COLD, last request ${fmtDuration(now - s.lastRequestAt)} ago`)
  else lines.push(`State: warm, ${fmtDuration(expiryOf(s) - now)} left` +
    (s.cache ? ` (${ttlLabel(s)} cache)` : '') +
    (s.restoredPingAt === s.lastRequestAt ? ' (estimated from the last warm ping before restart)' : ''))
  lines.push(`Context: ${s.ctx.toLocaleString('en-US')} tokens`)
  if (nothingCached(s)) lines.push(`Cold cost: ${fmtUsd(coldUsd(s))} if the next send writes a cache, ${fmtUsd(plainUsd(s))} as ordinary input if prompt caching is off`)
  else lines.push(`Cold cost: ${fmtUsd(coldUsd(s))} to re-write it (warm turn ${fmtUsd(warmUsd(s))})`)
  // A card is screenshotted and shared: figures at a rate the user typed must not pass for list price. The rates
  // themselves stay off it, since a negotiated rate is not for a screenshot. The session's totals price each write and
  // ping by the model that made it, so a session with any row of its own says which models those are.
  const ownRows = Object.keys(userPrices)
  const builtIn = !priceOf(s.lastModel, s.ctx) ? 'none' : !endpointPriced(s.lastModel, s.ctx) ? 'list price'
    : endpointRate(s.lastModel) === GOVCLOUD_RATE ? 'list price plus 20% (Bedrock in GovCloud)' : 'list price plus 10% (a Bedrock regional endpoint)'
  if (userPriced(s.lastModel)) lines.push('Prices: yours for this model, from the Prices option, not list price')
  else if (ownRows.length) lines.push(`Prices: ${builtIn} for this model; the Prices option sets ${ownRows.join(', ')}, and this session's totals use it for those`)
  else if (endpointPriced(s.lastModel, s.ctx)) lines.push(`Prices: ${builtIn} for this model`)
  const always = s.always ? ' (always)' : ''
  const idle = s.always ? `off until the next turn, which arms ${fmtDuration(s.alwaysMs)} (always)` : 'off (/keepwarm to arm it for 6h00m)'
  lines.push(`Keepwarm: ${s.deadline ? (statusText(s, now) ?? '').replace(/^keepwarm /, 'on, ') + always : s.stopped ? `stopped, ${s.stopped}${always}` : idle}`)
  const pings = breakEvenPings(s)
  if (pings != null && pingsHold(s)) lines.push(`Break-even: up to ${pings} pings at the read rate cost one cold write, about ${fmtDuration(pings * s.every)} of idle at one ping per ${fmtDuration(s.every)}`)
  else if (pings != null) lines.push(`Break-even: up to ${pings} pings at the read rate cost one cold write; none go out, since ${shortLifeText(s)}`)
  // The row above quotes the price the clock is on. Where the guard decides on another (judgedUsd), the card says so,
  // so the row and the next question do not disagree. Warn mode decides nothing.
  const judged = judgedUsd(s)
  const shown = coldUsd(s)
  const unconfirmed = (s.limits || s.guard !== 'warn') && judged != null && shown != null && judged !== shown
    ? `; this rewrite is judged at the one-hour price, ${fmtUsd(judged)}, until a turn confirms the five-minute lifetime a ping timer read` : ''
  lines.push(`Guard: ${guardLine(s, now)}${unconfirmed}`)
  const priced = s.misses.filter(m => m.usd != null)
  const unpriced = s.misses.length - priced.length
  const paid = priced.reduce((a, m) => a + (m.usd ?? 0), 0)
  const total = !unpriced ? fmtUsd(paid) : priced.length ? `${fmtUsd(paid)} and ${unpriced} with no price row` : 'no price row'
  lines.push(`Session: ${s.misses.length} cold write${s.misses.length === 1 ? '' : 's'} paid, ${total}`)
  // The latest by its turn's place, not by when it was recorded: a turn whose usage read came back after a newer
  // turn's is recorded after it, and two turns can end in the same millisecond.
  const lastMiss = s.misses.reduce<Miss | null>((latest, m) => !latest || m.seq > latest.seq ? m : latest, null)
  const cause = lastMiss && causeText(lastMiss.causes)
  if (lastMiss && cause) lines.push(`Last miss: ${fmtDuration(now - lastMiss.at)} ago, ${fmtTok(lastMiss.tokens)} tokens. ${cause}`)
  const { read, written, pings: receiptCount, pingUsd, unpriced: unpricedPings } = s.sessionUsage
  const pingCost = unpricedPings && unpricedPings === receiptCount ? 'cost unavailable'
    : `~${fmtUsd(pingUsd)}` + (unpricedPings ? ` plus ${unpricedPings} unpriced` : '')
  lines.push(`Main cache: ${read.toLocaleString('en-US')} tokens read, ${written.toLocaleString('en-US')} written (since this conversation loaded)`)
  lines.push(`Warming: ${receiptCount} ping receipt${receiptCount === 1 ? '' : 's'}, ${pingCost}`)
  return lines.join('\n')
}

export function freshState(): State {
  return {
    commandGen: 0, windowGen: 0, storeWrites: new Map(), build: '', restoredPingAt: 0,
    sessionUsage: emptySessionUsage(),
    display: 'band', rowWhenOff: false, hasBand: false, sid: '', deadline: 0, every: PING_AFTER_MS, always: false, alwaysMs: DEFAULT_WINDOW_MS, alwaysGen: 0, lastRequestAt: 0, cache: null, usageSeq: 0, mainSeq: 0, turnLanded: 0, turnEnded: 0, alwaysRead: 0, alwaysLanded: 0, usageLanded: 0, cacheLanded: 0, lastResponseAt: 0, lastModel: null, modelSeq: 0, modelLanded: 0, epoch: 0, settled: -1, settling: 0, cachedModel: null, cacheVoid: false, ctx: 0, compacted: false, prefixReady: false, preCompactCtx: 0,
    resumedAt: 0, coldResume: null, transcript: 0, guard: 0, limits: null, guardGen: 0, plan: [], planSeq: 0, planStepAt: 0, ackClaimed: 0, ackedAt: 0, coldWritePending: false, misses: [], pending: null, statusRefresh: null, lapse: null, last: null, warmReceipts: [], idleSpentUsd: 0, idleGen: 0, skipping: false, skipSaid: false, stopped: null,
    waitForTurn: false, retries: 0, retryReason: '', gen: 0, tick: 0, offs: 0, turnOffs: null, inFlight: false, flight: null, stepWrites: null, endingSid: '', unpricedTold: '', testOnce: false,
  }
}

export const register: Register = (on, options) => {
  autoWarm = autoWarmFrom(options)
  pingFloor = pingFloorFrom(options)
  const ownPrices = pricesFrom(options)
  userPrices = ownPrices.prices
  let pricesErrorTold = false
  const s = freshState()
  s.display = displayOf(options)
  s.rowWhenOff = rowWhenOffFrom(options)
  let headless = false
  let explicitRefuse = false
  let guardLoaded = false
  // A number is refuse with a dollar floor; a release before 2.4.0 reads it as plain refuse, and one before limits
  // reads a limits record as the default guard. A limits record that does not parse asks, as an explicit refuse does.
  const adoptGuard = (saved: unknown) => {
    const limitsRecord = Boolean(saved) && typeof saved === 'object'
    s.limits = limitsFrom(saved)
    s.guard = saved === 'warn' ? 'warn' : typeof saved === 'number' && saved > 0 ? saved : 0
    explicitRefuse = saved === 'refuse' || (limitsRecord && !s.limits)
  }
  // The guard mode is one setting for every session, so a pane reads it again before it decides or shows it: another
  // pane may have changed it since this one started. Reads are numbered as they start and the newest started wins,
  // so one that resolves late cannot bring back an older mode. A read changes nothing when it failed, when a guard
  // command here ran after it started, or when that command's write was still on its way at either end of the read.
  let guardReads = 0
  let guardTaken = 0
  const guardRead = () => ({ seq: ++guardReads, gen: s.guardGen, writing: s.storeWrites.has(KEY_GUARD) })
  const adoptFresh = (saved: unknown, read: { seq: number; gen: number; writing: boolean }) => {
    if (saved === LOOKUP_FAILED || read.writing || s.storeWrites.has(KEY_GUARD) || s.guardGen !== read.gen || read.seq < guardTaken) return
    guardTaken = read.seq
    adoptGuard(saved)
    guardLoaded = true
  }
  const sendHeadless = options.headless === 'send'
  const row: Row = { light: false, noColor: false, order: 0, landed: 0, wanted: false, settling: false, cleared: false, themeOrder: 0 }

  on('engine.create', async (_$, e, next) => {
    const beneath = await next(e)
    return { ...beneath, cacheTax: { status: async () => statusOf(s, await beneath.clock.now()) } }
  })

  on('config.set', { key: 'theme' }, async ($, e, next) => {
    const result = await next(e)
    if (result.deny === undefined) {
      row.themeOrder++
      row.light = typeof result.value === 'string' && result.value.startsWith('light')
      if (s.hasBand) $.ui.invalidate('ui.render')
    }
    return result
  })

  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    // A draw request from a surface that draws a row is word that such a surface is here, as of when it arrived: the
    // desktop app is not named at its session's start. It is numbered before anything beneath is awaited, so a detach
    // that lands while this waits is the newer word.
    const asked = s.display === 'band' && drawsRow(e.surface) ? ++row.order : 0
    const rest = await next(e)
    if (e.props.hasSurvey) return rest
    if (asked > row.landed) await observeRow($, s, row, asked, true)
    if (!s.hasBand) return rest
    const now = await $.clock.now()
    // The last client that draws a row can leave while the clock is read.
    if (!s.hasBand) return rest
    const live = s.deadline && now >= s.deadline ? undefined : displayText(s, now)
    if (!live && !s.rowWhenOff) return rest
    const state = live ? cacheState(s, now) : offRowState(s, now)
    // With always on, a window that ran out comes back at the next turn's end, as the card says too.
    const text = live ?? (s.always ? 'keepwarm off until the next turn' : 'keepwarm off')
    const changesAt = !live ? state === 'warm' ? expiryOf(s) : 0 : s.rowWhenOff && s.deadline > now ? s.deadline : 0
    if (changesAt) markLapse($, s, now, changesAt)
    else dropLapse(s)
    const color = row.noColor ? undefined : state === 'warm' ? 'success' : state === 'cold' ? (row.light ? '#c15f3c' : '#d97757') : undefined
    const { Box, Text } = $.ui.resolve(e)
    const icon = e.surface === 'desktop' && !row.noColor
      ? $.ui.resolve(e).Svg({ source: statusIcons[row.light ? 'light' : 'dark'][state === 'warm' || state === 'cold' ? state : 'neutral'].svg, width: 18, height: 18, alt: 'Cache Tax' })
      : Text({ color, bold: true, children: ['[>]'] })
    return Box({ flexDirection: 'column', children: [
      rest,
      Box({ flexDirection: 'row', alignItems: 'center', children: [
        Box({ flexShrink: 0, children: [icon] }),
        Text({ children: [
          ' cache-tax · ',
          ...(state ? [Text({ color, bold: true, children: [state] }), ` · ${text}`] : [text]),
        ] }),
      ] }),
    ] })
  })

  // A session run through the SDK, as the desktop app runs its own, starts with no surface, so whether there is a row
  // is settled again whenever a client joins or leaves. The two events are heard through the namespace, not by name:
  // a name a build does not know refuses the whole module, and this pattern always selects `session.start`. Every
  // other event of the namespace is handed on at once, untouched and unread, with what is beneath answering as is.
  on('session.*', ($, e, next) => {
    if (next.event !== 'session.attach' && next.event !== 'session.detach') return next(e)
    return joined($, s, row, next(e))
  })

  on('session.start', async ($, e, next) => {
    guardLoaded = false
    // Numbered before anything beneath is awaited: the start surface is only used where the roster cannot be read.
    const startOrder = ++row.order
    const r = await next(e)
    if (ownPrices.error && !pricesErrorTold) {
      pricesErrorTold = true
      // Claude Code leads a mod's line with the mod's name, so the line does not repeat it.
      $.ui.log(`the Prices option was ignored: ${ownPrices.error}. Every price is the built-in one.`)
    }
    headless = !e.isInteractive
    // `display: status` leaves the row above the prompt to others and shows the state as a status entry.
    await settleRow($, s, row, { surface: e.surface, order: startOrder })
    const now = await seat($, s)
    const sid = s.sid
    const windowGen = s.windowGen
    const commandGen = s.commandGen
    await prune($, s, now)
    const saved = await $.store.get(`${KEY_DEADLINE}:${sid}`)
    const savedEvery = await $.store.get(`${KEY_EVERY}:${sid}`)
    const guardStart = guardRead()
    adoptFresh(await $.store.get(KEY_GUARD), guardStart)
    guardLoaded = true
    const stored = alwaysWindow(await $.store.get(KEY_ALWAYS))
    if (s.commandGen === commandGen && s.windowGen === windowGen && s.sid === sid) {
      s.deadline = validDeadline(saved, now) ? saved : 0
      s.every = typeof savedEvery === 'number' && savedEvery >= MIN_PING_MS && savedEvery < TTL_MS ? savedEvery : PING_AFTER_MS
      s.always = stored > 0
      if (stored) s.alwaysMs = stored
      // A longer window armed by hand outlives the restart, as it does each turn.
      if (s.always) await startWindow($, s, Math.max(s.alwaysMs, s.deadline - now), PING_AFTER_MS)
      else if (s.deadline) await arm($, s)
    }
    await $.command.register({
      name: 'keepwarm',
      description: 'Keep the prompt cache warm: bare for 6h, a window such as 90m or 2h30m, a time such as 19:00 or 2026-12-23 08:30, always (or always 24h), off, or status (cache-tax)',
      argumentHint: '[6h | 2h30m | 19:00 | YYYY-MM-DD HH:MM | always [24h] | off | status]',
      immediate: true,
    })
    await $.command.register({
      name: 'cache-tax',
      description: 'Prompt cache state, cold price and this session\'s cold writes; guard default|warn|refuse|limits|test; prune old keys (cache-tax, the Mod)',
      argumentHint: '[status | prune | guard default | guard warn | guard refuse [dollars] | guard limits [15%] [$20] [no-fable] | guard test]',
      immediate: true,
    })
    // The hook form of cache-tax ships a /cache-tax:status skill; both installed means two guards.
    const commands = await $.command.list()
    if (commands.some(c => c.name === 'cache-tax:status')) {
      $.ui.log('the hook form (cache-tax@claude-code-hooks) is also installed, so a cold send is warned about or refused twice. Uninstall it, or /cache-tax guard warn here.')
    }
    updateStatus($, s, now)
    return r
  })

  // On Team and Enterprise accounts a managed plugin seated above this tier handles classic.* and continues beneath it, so
  // nothing here is relied on alone: session.end carries the /clear, turn.step the compaction, and the engine's own figures
  // the resumed context. What arrives here refines that, once: a clear already ended is only seated, a seat is never redone.
  on('session.end', async ($, e, next) => {
    // Only the conversation this state sits in: after the classic start of the next one, the old id is history.
    if ((e.reason === 'clear' || e.reason === 'resume') && e.sessionId === s.sid) await endConversation($, s, e.reason)
    return next(e)
  })

  // Resume fields seed the guard before any turn of the resumed session has run.
  on('classic.SessionStart', async ($, e, next) => {
    const r = await next(e)
    // A resumed or cleared conversation is not the one a ping in flight was sent for.
    outdate(s)
    // The conversation moved under this state without session.end reaching it: the payload names another id, or a
    // clear names none. One that already seated the new id (a command ran first) is left as it is.
    if (s.sid && (e.session_id === undefined ? e.source === 'clear' : e.session_id !== s.sid)) await endConversation($, s, e.source === 'clear' ? 'clear' : 'resume')
    // No session.start fires after /clear, so this is where always arms the new conversation.
    await reseat($, s)
    if (e.source === 'clear') return r
    const sid = s.sid
    const gen = s.gen
    const last = s.lastRequestAt
    const idleGen = s.idleGen
    const observedAt = await $.clock.now()
    if (s.sid !== sid || s.gen !== gen || s.lastRequestAt !== last || s.idleGen !== idleGen) return r
    seedFromResume(s, e, observedAt)
    redrawOffRow($, s)
    if (e.source === 'resume' && sid && s.build && typeof e.seconds_since_last_response === 'number') {
      // Seed the guard first. A slow optional read must never leave the first returning send unguarded.
      const responseAt = s.lastResponseAt
      const stored = await $.store.get(`${KEY_WARM}:${sid}`).catch(() => undefined)
      if (stored) {
        const [model, deadline] = await Promise.all([$.session.model(), $.store.get(`${KEY_DEADLINE}:${sid}`).catch(() => undefined)])
        const now = await $.clock.now()
        if (s.sid !== sid || s.gen !== gen || s.lastRequestAt !== responseAt || s.idleGen !== idleGen) return r
        if (validDeadline(deadline, now) && (!e.model || e.model === model)) {
          const at = matchingWarmPing(stored, s.build, model, responseAt, now)
          if (at) {
            s.lastRequestAt = at
            s.restoredPingAt = at
            s.coldResume = null
            s.waitForTurn = true
            // The receipt names its lifetime where the resume fields named none: the ping held the cache that long.
            // A lifetime only a ping timer had named stays marked, so the restart does not turn it into a confirmed one.
            if (!s.cache && receiptTtl(stored) === SHORT_TTL_MS) s.cache = { ttlMs: SHORT_TTL_MS, expiresAt: 0, asOf: 0, ...((stored as { byTimer?: unknown }).byTimer === true ? { byTimer: true } : {}) }
          }
        }
      }
      if (s.sid !== sid || s.gen !== gen || s.idleGen !== idleGen || s.lastRequestAt !== (s.restoredPingAt || responseAt)) return r
    }
    if (s.coldResume) updateStatus($, s, observedAt)
    // The seeded clock decides whether a restored or always window pings before the first turn: never when it is cold.
    await arm($, s)
    return r
  })

  // After a /model switch the row quotes what the guard would ask about: the new model at the lifetime in force. The
  // guard reads the model for itself at the send, so nothing else is written here.
  on('classic.PostModelSwitch', async ($, e, next) => {
    if (!e.agent_id && (e.session_id === undefined || e.session_id === s.sid)) {
      s.epoch++
      s.cachedModel = null
      s.cacheVoid = true
    }
    if (s.coldResume && !e.agent_id && (e.session_id === undefined || e.session_id === s.sid)) {
      s.coldResume = { tokens: s.ctx, usd: coldUsd(s, e.to_model) }
      paint($, s, await $.clock.now())
    }
    return next(e)
  })

  // The order /keepwarm commands were typed in, and the latest one accepted: a time is accepted only once its last check
  // against the clock has passed, and a command typed after it may be accepted during those reads.
  let typed = 0
  let accepted = 0

  on('command.run', { command: 'keepwarm' }, async ($, e) => {
    const order = ++typed
    const words = String(e.args ?? '').trim().split(/\s+/).filter(Boolean)
    // A date and its time are two words but one window.
    if (words.length > 1 && parseClockTime(`${words[0]} ${words[1]}`)) words.splice(0, 2, `${words[0]} ${words[1]}`)
    const mode = words[0]
    const time = mode === undefined ? null : parseClockTime(mode)
    let window = (mode === 'always'
      ? words.length === 1 ? DEFAULT_WINDOW_MS : words.length === 2 ? parseDuration(words[1]!) : null
      : !words.length ? DEFAULT_WINDOW_MS : parseDuration(mode!)) ?? 0
    let every = PING_AFTER_MS
    const usage = 'keepwarm takes a window from 1m to 168h, such as 6h, 90m or 2h30m, a time such as 19:00 or 2026-12-23 08:30, or always, off, or status; keepwarm is unchanged'
    if (mode === 'off' || mode === 'status') {
      if (words.length !== 1) return { text: `${mode} takes no other words; keepwarm is unchanged` }
    } else if (mode === 'always') {
      if (window < TTL_MS || window > MAX_WINDOW_MS) return { text: 'always takes one window from 1h to 168h, such as always 24h' }
    } else {
      if ((!time && (window < MIN_PING_MS || window > MAX_WINDOW_MS)) ||
        (words.length > 1 && (words.length !== 3 || words[1] !== 'every'))) return { text: usage }
      if (words[1] === 'every') {
        const period = parseDuration(words[2]!)
        if (period == null || period < MIN_PING_MS || period >= TTL_MS) return { text: 'every takes a period from 1m to 59m' }
        every = period
      }
    }
    const superseded = 'keepwarm was superseded by a newer command or conversation'
    // New for each conversation: it also tells one left by a /clear and come back to from the one this was typed in.
    const conversation = s.sessionUsage
    let until: number | undefined
    if (time) {
      // A time typed while a /clear is still under way finds no id yet, and the conversation it was typed in may be
      // given one during this read: that is not another conversation.
      const sid = s.sid
      const asked = await $.clock.now()
      if (accepted > order || (sid && s.sid !== sid) || s.sessionUsage !== conversation) return { text: superseded }
      const at = clockTimeAt(time, asked)
      if (at === null) return { text: `the clocks skip ${mode} when they go forward; keepwarm is unchanged` }
      const refusal = clockTimeRefusal(at, asked)
      if (refusal) return { text: refusal }
      until = at
    }
    const accept = () => {
      accepted = order
      return ++s.commandGen
    }
    // A time can still be refused below, and a refused one must not have overtaken anything: it is accepted there.
    let command = mode === 'status' || time ? null : accept()
    await reseat($, s)
    // The model a ping would run on: a /model since the last turn changed it and wrote nothing here. Read before the
    // window is opened, so the reply still follows the command's last wait.
    const engineModel = mode === 'off' || mode === 'status' ? null : await Promise.resolve($.session.model()).catch(() => null)
    // A lookup that fails or names no model confirms nothing: a ping that reads none prices no receipt, and the limit
    // then stops nothing. The model held prices the figures, and it can be one that was only looked up, so the cache's
    // own model is asked for as well: a /model switch clears that one as it lands, also after this read.
    const switched = () => !engineModel || !samePrices(engineModel, s.lastModel) || !samePrices(engineModel, s.cachedModel)
    let now = await $.clock.now()
    if (command !== null && command !== s.commandGen) return { text: superseded }
    // Each reply below is written after the command's last wait, with nothing awaited in between, and says what holds
    // then. A command typed since, or the conversation's end, makes it superseded. With nothing typed since and no
    // window open, one ran out or was stopped while the command ran: its own as it was armed, or the one before it,
    // whose clearing also cancels a window being opened. A window that is open but is not the one typed was opened by
    // something else while the command ran: the reply says so and leaves the figures to status.
    const armed = (opened: boolean, rolling: boolean) => {
      if (command !== s.commandGen) return { text: superseded }
      if (!s.deadline) return { text: s.stopped ? `keepwarm stopped: ${s.stopped}` : 'keepwarm is off: a window ran out while this command ran, so none is open' }
      if (!opened) return { text: 'keepwarm is on, but not as typed: a different window was opened while this command ran; /keepwarm status shows it' }
      const rolls = rolling && s.always && (window < s.alwaysMs || every !== PING_AFTER_MS)
      const plan = pingPlan(s, now, window, switched())
      return { text: armedText(s, now, window, plan, until) + (rolls ? `. Always is on, so your next turn makes it at least ${fmtDuration(s.alwaysMs)} at one ping per ${fmtDuration(PING_AFTER_MS)}` : '') + estimateText(plan, now) }
    }
    if (words[0] === 'off') {
      const wasAlways = s.always
      await stop($, s, null, true)
      // A command typed since opened a window or turned always on again: only what this one did to always still holds.
      if (s.deadline || s.always) return { text: superseded + (wasAlways && !s.always ? '; always is off for every session from its next turn' : '') }
      return { text: wasAlways ? 'keepwarm is off, and always is off for every session from its next turn' : 'keepwarm is off' }
    }
    if (words[0] === 'always') {
      const windowMs = window
      s.always = true
      s.alwaysMs = windowMs
      // Before any await: a turn finishing meanwhile may have read the old setting, and must renew with this one instead.
      const alwaysGen = ++s.alwaysGen
      // The default window is still stored as true, which every version reads.
      const [, opened] = await Promise.all([
        persist($, s, KEY_ALWAYS, windowMs === DEFAULT_WINDOW_MS ? true : windowMs),
        startWindow($, s, windowMs, PING_AFTER_MS),
      ])
      if (!s.always || s.alwaysGen !== alwaysGen) return { text: superseded }
      // A window typed since is that command's, with its own period: the reply then names the setting alone.
      const cold = command !== s.commandGen ? ''
        : !pingsHold(s, PING_AFTER_MS) ? `. No ping goes out here: ${shortLifeText(s, PING_AFTER_MS)}`
        : isCold(s, now) ? `. The cache is cold now, so the first ping comes ${fmtDuration(s.every)} after the next turn` : ''
      // The figures are for the window this command opened; with another one open they would describe neither. The
      // store write beside it can come back last, and a ping that failed meanwhile has stopped the window.
      const own = opened && command === s.commandGen && s.deadline > 0
      const plan = own ? pingPlan(s, now, windowMs, switched()) : null
      const limit = own ? limitNote(plan, 'in this session ') : pingFloor > 0 && coldUsd(s) != null ? '; pings may stop sooner at the idle spending limit' : ''
      return { text: `keepwarm always on: every session is armed for up to ${fmtDuration(windowMs)} after its last turn; /keepwarm off turns it off for good${cold}${limit}${estimateText(plan, now)}` }
    }
    if (!words.length) return armed(await startWindow($, s, DEFAULT_WINDOW_MS, PING_AFTER_MS), false)
    if (words[0] !== 'status') {
      let opened: boolean
      if (until === undefined) opened = await startWindow($, s, window, every)
      else {
        // The clock may have moved on since the time was first checked, as when a laptop wakes: it is checked once more,
        // and stored as itself, never as a length added to a later reading. Nothing awaits between this read and the
        // write. The seat may have named the conversation meanwhile, so its id is not compared again.
        now = await $.clock.now()
        if (accepted > order || s.sessionUsage !== conversation) return { text: superseded }
        const refusal = clockTimeRefusal(until, now)
        if (refusal) return { text: refusal }
        command = accept()
        window = until - now
        opened = await openWindow($, s, until, every)
      }
      return armed(opened, true)
    }
    return { text: statusText(s, now) ?? 'keepwarm is off' }
  })

  on('command.run', { command: 'cache-tax' }, async ($, e) => {
    await reseat($, s)
    const words = String(e.args ?? '').trim().split(/\s+/).filter(Boolean)
    const now = await $.clock.now()
    if (words[0] === 'prune') {
      if (words[1]) return { text: '/cache-tax prune takes no other words; nothing was removed' }
      return { text: await pruneEnded($, s, now) }
    }
    if (words[0] === 'guard') {
      if (words[1] === 'default' && !words[2]) {
        s.guardGen++
        s.guard = 0
        s.limits = null
        explicitRefuse = false
        await persist($, s, KEY_GUARD)
        return { text: 'guard reset to default: ask before cold sends; Headless prompts controls non-interactive SDK sends' }
      }
      if (words[1] === 'test' && !words[2]) {
        s.testOnce = true
        return { text: 'the next prompt you send asks as if the cache were cold, priced at this session\'s context; the test scores nothing, though a send into a cache that really is cold is scored as usual' }
      }
      if (words[1] === 'limits') {
        const limits = parseLimits(words.slice(2))
        if (!limits) return { text: '/cache-tax guard limits takes an optional reserve, ceiling and no-fable, such as guard limits 20% $30 no-fable; whatever is left out takes its default (15%, $20, Fable and Mythos models included)' }
        s.guardGen++
        s.guard = 0
        s.limits = limits
        explicitRefuse = false
        await persist($, s, KEY_GUARD, { mode: 'limits', reservePercent: limits.reservePct, ceilingUsd: limits.ceilingUsd, fableAndMythos: limits.fableMythos })
        return { text: `guard set to limits: a cold send waits for ${SEND_LABEL} or ${KEEP_LABEL} when a reported plan window has ${limits.reservePct}% or less left or the rewrite is ${fmtUsd(limits.ceilingUsd)} or more; ` +
          `otherwise it goes through with its price shown, on the ceiling alone when there is no recent plan-limit reading. ` +
          (limits.fableMythos ? 'Fable and Mythos models are judged the same way, though their share of the weekly limit is not reported to mods; add no-fable to ask on them instead'
            : 'Fable and Mythos models always ask') + '. Each guard limits command sets all three, so name the ones you want to keep' }
      }
      const floor = words[1] === 'refuse' && words[2] ? Number(words[2].replace(/^\$/, '')) : 0
      const valid = words[1] === 'warn' ? !words[2] : words[1] === 'refuse' && words.length <= 3 && (!words[2] || (floor > 0 && Number.isFinite(floor)))
      if (!valid) return { text: '/cache-tax guard takes default, warn, refuse, refuse with a dollar floor such as refuse 5, limits, or test' }
      s.guardGen++
      s.limits = null
      s.guard = words[1] === 'warn' ? 'warn' : floor
      explicitRefuse = words[1] === 'refuse' && floor === 0
      await persist($, s, KEY_GUARD, s.guard || 'refuse')
      return { text: s.guard === 'warn' ? 'guard set to warn: a cold send goes through with its price shown'
        : s.guard ? `guard set to ask at ${fmtUsd(s.guard)} or more: a cold send waits for ${SEND_LABEL} or ${KEEP_LABEL}, a cheaper one goes through with its price shown`
        : `guard set to ask: a cold send waits for ${SEND_LABEL} or ${KEEP_LABEL}` }
    }
    const guardStart = guardRead()
    adoptFresh(await Promise.resolve($.store.get(KEY_GUARD)).catch(() => LOOKUP_FAILED), guardStart)
    return { text: card(s, await $.clock.now()) }
  })

  // The message that pays. Only its first character is read.
  on('prompt.submit', async ($, e, next) => {
    if (e.origin.kind === 'plugin') return next(e)
    await reseat($, s)
    if (typeof e.text !== 'string' || e.text.trimStart().startsWith('/')) return next(e)
    // A prompt on its way is a turn that has not ended (State.epoch); one that is dropped leaves the state open until
    // the next turn's end.
    s.epoch++
    const submitSid = s.sid
    if (s.restoredPingAt && s.lastRequestAt === s.restoredPingAt) {
      const sid = s.sid
      const restored = s.restoredPingAt
      const model = await $.session.model()
      if (s.sid !== sid) return { drop: MOVED_TEXT }
      if (s.lastRequestAt === restored && model !== s.lastModel) {
        s.epoch++
        s.lastRequestAt = s.lastResponseAt
        s.restoredPingAt = 0
        // The clock went back to the last response, and the row may have been drawn warm from the ping.
        redrawOffRow($, s)
      }
    }
    const now = await $.clock.now()
    if (s.sid !== submitSid) return { drop: MOVED_TEXT }
    // A prompt no person sent would be dropped by the question nobody answers, so the test waits for one a person sent.
    if (s.testOnce && !UNATTENDED.has(e.origin.kind)) {
      s.testOnce = false
      const model = await $.session.model()
      if (model) setModel(s, model)
      tellUnpriced($, s)
      const sid = s.sid
      const send = sendLabel(s)
      const answer = await ask($, questionLines(s, now, 'test', []).join('\n'), send)
      // The answer can take minutes, and the cache may have gone cold while the question was open. The clock is read
      // before the conversation check, so nothing awaits between that check and the send.
      const answeredAt = await $.clock.now()
      if (s.sid !== sid) return { drop: MOVED_TEXT }
      if (answer !== send) return { drop: 'cache-tax test: not sent.' }
      // A test that lands on a cache that really is cold pays like any cold send, so it is scored like one.
      if (isCold(s, answeredAt) && s.ctx >= BIG_TOKENS) s.coldWritePending = true
      return next(e)
    }
    // Without the time of the last response nothing says whether the cache is cold: the price is shown once and the message goes through.
    if (s.resumedAt) {
      const cold = mayBeCold(s, now)
      s.resumedAt = 0
      if (cold && s.ctx >= BIG_TOKENS) $.ui.log(unknownText(s))
      return next(e)
    }
    if (!isCold(s, now) || s.ctx < BIG_TOKENS) return next(e)
    const unattended = UNATTENDED.has(e.origin.kind)
    // Hosts that start a process per turn (claude -p) lose the in-memory ack, so the refusal is also kept in the store.
    // A read that fails proves no refusal, so the prompt is guarded as usual.
    const guardStart = guardRead()
    const [acked, savedGuard] = unattended ? [undefined, LOOKUP_FAILED] : await Promise.all([
      Promise.resolve($.store.get(ackedKey(s))).catch(() => undefined),
      Promise.resolve($.store.get(KEY_GUARD)).catch(() => LOOKUP_FAILED),
    ])
    adoptFresh(savedGuard, guardStart)
    const at = await $.clock.now()
    // The guard mode can change while these reads wait, by a command here or a read of the stored one, so they do not
    // depend on it: whichever mode is in force when they return has what it decides on. Claude Code's plan figures now,
    // since a ping or a subagent may have brought newer ones than the turn's, then the model, which is stale after
    // /model and prices the rewrite, so it is read last and nothing waits between it and the decision.
    if (!unattended) {
      // Kept the moment the read returns and whatever becomes of this prompt, so another prompt deciding meanwhile, or
      // this one declined and tried again, has what it saw. The read carries no date of its own.
      const planSeq = ++s.planSeq
      // Only the plan figures are taken here. The cache report this read carries is left alone: the guard decides on
      // what the last turn reported, so nothing read at the send can make it quieter than the turn left it.
      const current = await Promise.resolve($.session.usage()).then(u => u.rateLimits, () => null)
      s.plan = planAfter(s.plan, current, 0, planSeq)
    }
    const model = await Promise.resolve($.session.model()).catch(() => LOOKUP_FAILED)
    // Nothing below waits before the prompt is sent or the question opens, so it decides on what was just read; a prompt
    // whose conversation changed during the reads gets none of it.
    if (s.sid !== submitSid) return { drop: MOVED_TEXT }
    if (!isCold(s, at) || s.ctx < BIG_TOKENS) return next(e)
    // A lookup that failed leaves the model unknown for every figure below: no price, so nothing passes on one. Under
    // limits, a lookup that names no model counts the same.
    const named = typeof model === 'string' && model !== ''
    if (named) setModel(s, model)
    else if (model === LOOKUP_FAILED || (s.limits && !unattended)) setModel(s, null)
    tellUnpriced($, s)
    // A refusal grants one resend, whichever rule would also let it through, so it is used up here: claimed in memory
    // before anything waits, so a second prompt in this process cannot use it, and deleted from the store before the
    // send, so another process cannot either. The conversation is checked again after that wait.
    const storedAck = typeof acked === 'number' && acked !== s.ackClaimed && s.lastResponseAt > 0 && Math.abs(acked - s.lastResponseAt) < ACK_SLACK_MS
    if (!unattended && (s.ackedAt === s.lastRequestAt || storedAck)) {
      // Another process gave the price when it refused this; here it has not been printed. Worded before the wait below.
      const unsaid = s.ackedAt === s.lastRequestAt ? '' : `${guardText(s, at)} Sending it, since it was refused once.`
      s.ackedAt = 0
      if (typeof acked === 'number') s.ackClaimed = acked
      await $.store.delete(ackedKey(s))
      if (s.sid !== submitSid) return { drop: MOVED_TEXT }
      if (unsaid && !awaitingPrefix(s)) $.ui.log(unsaid)
      s.coldWritePending = true
      return next(e)
    }
    // A model with no price row has no estimate to compare, so the floor never lets it through.
    const usd = coldUsd(s)
    const guard = s.guard
    const limits = s.limits
    const optedIn = guardLoaded && headless && sendHeadless && !explicitRefuse && !limits && e.origin.kind === 'sdk' && guard === 0
    const judged = judgedUsd(s)
    const under = guard !== 'warn' && judged != null && !reaches(judged, guard)
    const verdict = limits && !unattended ? limitsVerdict(limits, s.plan, judged, s.lastModel, at) : null
    const roomy = verdict?.allow === true
    if (guard === 'warn' || unattended || under || optedIn || roomy) {
      const why = optedIn ? ', since Headless prompts is set to send' : unattended ? `, since this ${e.origin.kind} prompt cannot be sent again` : under ? `, since it is under your ${fmtUsd(guard)} floor`
        : verdict?.allow ? `, ${verdict.because}` : ''
      $.ui.log(`${guardText(s, at)} Sending anyway${why}; ${holdNote(s, at, false)}.`)
      s.coldWritePending = true
      return next(e)
    }
    // Ask before the turn starts: the button lets this very prompt through, still the user's own.
    const send = sendLabel(s)
    // The figure in the question is the five-minute one the clock is on; the reader is told which one decided.
    const askingParts = [
      verdict && !verdict.allow ? `Asking because ${verdict.why}.` : '',
      judged != null && usd != null && judged !== usd
        ? `The five-minute lifetime was read by a ping timer and no turn has confirmed it, so this was judged at the one-hour price, ${fmtUsd(judged)}.` : '',
    ].filter(Boolean)
    // One list for the question and the refusal, so the two cannot give different reasons.
    const asking = askingParts.map(part => ` ${part}`).join('')
    // What the question says of the cache is settled before anyone is asked: a turn that ends while the dialog is open
    // can change what is cached, and the answer is to this question, with these figures. What keepwarm will do is a
    // promise, so the refusal reads it after the answer, when a window may have been armed, stopped or run out.
    const told = guardText(s, at)
    const empty = nothingCached(s)
    const savedNote = usd == null || empty ? '' : ` (${fmtUsd(usd)} saved)`
    const answer = await ask($, questionLines(s, at, 'cold', askingParts).join('\n'), send)
    // A person can take minutes to answer. If /clear or a resume moved the process to another conversation meanwhile, the
    // answer belongs to the old one: nothing is sent, scored or stored under the new id.
    if (s.sid !== submitSid) return { drop: MOVED_TEXT }
    if (answer === send) {
      s.coldWritePending = true
      return next(e)
    }
    if (answer !== null) return { drop: `cache-tax: not sent, nothing paid${savedNote}. Send it again to be asked again, or /clear and start from a note.` }
    // No dialog to answer (dismissed, or a run with no one to ask): refuse once, the resend pays.
    s.ackedAt = s.lastRequestAt
    const conversation = s.sessionUsage
    if (s.lastResponseAt) await $.store.set(ackedKey(s), s.lastResponseAt)
    // The question may have been open for minutes, so the promise below is counted from now. The refusal is already
    // recorded above, against the request it was asked about; a clock that cannot be read leaves the earlier time.
    const refusedAt = await Promise.resolve($.clock.now()).catch(() => at)
    if (s.sid !== submitSid || s.sessionUsage !== conversation) return { drop: MOVED_TEXT }
    const override = headless && sendHeadless && (explicitRefuse || limits) && e.origin.kind === 'sdk' ? ` Headless prompts: send is overridden by guard ${limits ? 'limits' : 'refuse'}. Use /cache-tax guard default to restore the default.` : ''
    const reason = `cache-tax: ${told}${asking} Send it again to pay it, and ${holdNote(s, refusedAt, true, empty)}. Or /clear and start from a note.${override}`
    if (headless) $.ui.log(reason)
    return { drop: reason }
  })

  on('turn.step', async function* ($, e, next) {
    let sid = s.sid
    let gen = s.gen
    let requestAt = 0
    if (!e.agentId) {
      s.mainSeq++
      s.epoch++
      await reseat($, s)
      sid = s.sid
      gen = s.gen
      // Capture the off count before the clock read; an off during that read must still defeat automatic arming.
      if (e.index === 0) {
        s.turnOffs = s.offs
        s.cacheVoid = false
      }
      const now = await $.clock.now()
      if (s.sid !== sid) return yield* next(e)
      // A compaction leaves a summary where tens of messages were; a rewind takes a few off. A request over fewer than half the
      // last one's messages is read as a compaction, whether or not session.compact arrived. The context stays as it was, so
      // turn.complete still scores a cold write this turn paid against it before the live figure replaces it.
      if (s.gen === gen) {
        if (e.messageCount * 2 < s.transcript) markCompacted($, s)
        s.transcript = e.messageCount
        gen = s.gen
      }
      s.lastRequestAt = now
      requestAt = now
      // The clock counts from this request, so a row that said cold says warm from here, as the card does.
      redrawOffRow($, s)
      dropColdResume($, s, now)
    }
    const previous = s.ctx
    const r = yield* next(e)
    if (s.sid !== sid) return r
    if (requestAt && r.usage) s.planStepAt = requestAt
    // Each request's write is priced at its own prompt length's tier (Haiku 5.5 changes price at 100k), not the turn's sum.
    const u = r.usage
    if (!e.agentId && u && !s.compacted) {
      const price = priceOf(u.model || e.model, u.input_tokens + u.cache_read_input_tokens + u.cache_creation_input_tokens)
      const rewritten = rewrittenTokens(previous, u.cache_read_input_tokens, u.cache_creation_input_tokens)
      const was = s.stepWrites ?? { tokens: 0, usd: 0, plainUsd: 0, priced: true, largest: 0 }
      const named = typeof u.ephemeral_1h_input_tokens === 'number' && u.cache_creation_input_tokens > 0
      s.stepWrites = {
        tokens: was.tokens + rewritten,
        usd: was.usd + (price && named ? rewritten * paidWriteRate(TTL_MS, price, u) / 1e6 : 0),
        plainUsd: was.plainUsd + (price && !named ? rewritten * price[1] / 1e6 : 0),
        priced: was.priced && (rewritten === 0 || price != null),
        largest: Math.max(was.largest, rewritten),
      }
    }
    if (!e.agentId && u && s.gen === gen && awaitingPrefix(s) && u.cache_read_input_tokens + u.cache_creation_input_tokens > 0) {
      // A response over the new prefix can wait on a tool before turn.complete. Its summary write still scores nothing.
      s.prefixReady = true
      s.ctx = u.input_tokens + u.cache_read_input_tokens + u.cache_creation_input_tokens
      setModel(s, u.model || e.model)
      s.waitForTurn = false
      s.skipping = false
      s.skipSaid = false
      s.idleSpentUsd = 0
      s.idleGen++
      await arm($, s)
    }
    return r
  })

  on('turn.complete', async ($, e, next) => {
    // A main turn's end is under way from here to the hook's last line, however it returns, and the state is whole
    // again there if nothing else began meanwhile (State.epoch).
    const epoch = e.agentId ? 0 : ++s.epoch
    if (!e.agentId) s.settling++
    // Whether this turn's usage read came back, and whether the hook then reached its last line.
    let read = false
    let whole = false
    try {
      const sid = s.sid
      const sessionUsage = s.sessionUsage
      // What this turn's own requests left is taken now, before anything waits: a turn that completes while this one
      // reads the engine would otherwise score these receipts, or find them cleared.
      const writes = e.agentId ? null : s.stepWrites
      const sentCold = !e.agentId && s.coldWritePending
      if (!e.agentId) {
        s.stepWrites = null
        s.coldWritePending = false
      }
      // The plan figures are dated by the last main request that reported usage, taken now before a later turn's step
      // replaces it; without one, by the turn's start.
      const stepAt = s.planStepAt
      if (!e.agentId) s.planStepAt = 0
      const turnSeq = e.agentId ? 0 : ++s.mainSeq
      // The model this turn ran on is a fact as the turn ends, so it is written now (State.modelSeq).
      if (!e.agentId && e.usage?.model) setModel(s, e.usage.model)
      // The lifetime this turn's write is priced at if a later turn's end is read first (see `overtaken` below).
      const endTtl = ttlOf(s)
      // A /keepwarm typed after this turn ended is newer than anything the turn decides: its window is not replaced.
      const commands = s.commandGen
      const r = await next(e)
      if (e.agentId || s.sid !== sid || s.sessionUsage !== sessionUsage) return r
      if (e.usage) {
        sessionUsage.read += e.usage.cache_read_input_tokens
        sessionUsage.written += e.usage.cache_creation_input_tokens
      }
      // An off at any point in this turn wins over every window the turn would open; a host that raised no
      // step falls back to the count at completion.
      const offs = s.turnOffs ?? s.offs
      s.turnOffs = null
      const now = await $.clock.now()
      if (s.sid !== sid) return r
      // A sleeping host may deliver this turn before the expired window's timer.
      if (s.deadline && now >= s.deadline) await stop($, s, null)
      if (s.sid !== sid) return r
      // turn.step stamps the exact request time; when no step of this turn did, the turn's end is the floor.
      // A turn aborted before it sent anything touched no cache, so it leaves the clock alone.
      if ((e.usage || !e.isAborted) && now - s.lastRequestAt > e.durationMs) s.lastRequestAt = now
      if (e.usage || (!e.isAborted && e.reason !== 'error')) s.lastResponseAt = now
      const compacted = s.compacted
      const prevContext = compacted ? s.preCompactCtx : s.ctx
      if (s.prefixReady || e.usage || (!e.isAborted && e.reason !== 'error')) {
        s.compacted = false
        s.prefixReady = false
        s.preCompactCtx = 0
      }
      if (s.lastRequestAt) s.resumedAt = 0
      s.waitForTurn = false
      if (e.usage || (!e.isAborted && e.reason !== 'error')) {
        // For a host that raised no step.
        dropColdResume($, s, now)
        s.skipping = false
        s.skipSaid = false
        s.idleSpentUsd = 0
        s.idleGen++
      }
      s.ackedAt = 0
      // The clock and the prefix are this turn's from here, and the reads below can be slow.
      redrawOffRow($, s)
      // Always covers a break within the idle budget and its window (six hours unless set otherwise) after a turn
      // that reached the cache (a turn that failed before any response touched nothing, and its cache may be cold): a
      // window of at least that length at the default period, which brings back a stopped window and replaces a shorter
      // one or a testing period. Another session's /keepwarm off or /keepwarm always changes the shared switch and its
      // window, so every such turn reads them.
      if (e.usage) {
        const gen = s.alwaysGen
        const read = ++s.alwaysRead
        const shared = s.storeWrites.has(KEY_ALWAYS) ? (s.always ? s.alwaysMs : 0) : alwaysWindow(await $.store.get(KEY_ALWAYS))
        if (s.sid !== sid) return r
        // A /keepwarm always during the read set the switch and window itself; the read is older, so it is dropped. So
        // is one that began before a later turn's read, which has already been applied.
        const latest = read > s.alwaysLanded
        if (latest) s.alwaysLanded = read
        if (latest && s.offs === offs && s.alwaysGen === gen) {
          s.always = shared > 0
          if (shared) s.alwaysMs = shared
        }
        // A turn whose read was not the latest leaves the renewal to the turn whose read was.
        if (latest && s.always) await startWindow($, s, Math.max(s.alwaysMs, s.deadline - now), PING_AFTER_MS, offs, gen)
        if (s.sid !== sid) return r
      }
      const u = e.usage
      if (u) {
        // Kept for this turn's receipt: a later turn on another model can end while the usage read below is out.
        const turnModel = u.model || s.lastModel
        tellUnpriced($, s)
        const prev = prevContext
        // A turn's usage is its responses summed, so a ten-step turn reports ten
        // reads of the context. The live window is the engine's figure; the sum
        // is only the fallback for a host that reports no tokens.
        const written = u.cache_creation_input_tokens
        const planAt = stepAt || now - e.durationMs
        // A read is numbered as it begins, since that is when Claude Code's figures are taken, and its figures are kept
        // the moment it returns: they are the account's, so a conversation that changed meanwhile still keeps them.
        const planSeq = ++s.planSeq
        const cacheSeq = ++s.usageSeq
        const cacheAsOf = s.lastRequestAt
        // A turn that waited while a later turn's end began its read is not the one this read describes (State.turnLanded).
        const overtaken = turnSeq < s.turnLanded
        if (!overtaken) s.turnLanded = turnSeq
        const usage = await $.session.usage()
        // Nothing else was sent since this turn ended: the latest miss in this read is the turn's own (State.mainSeq).
        const alone = s.mainSeq === turnSeq
        s.plan = planAfter(s.plan, usage.rateLimits, planAt, planSeq)
        const live = usage.context.tokens
        // The tally object is new for each conversation: it tells one left and come back to during the read from this one.
        if (s.sid !== sid || s.sessionUsage !== sessionUsage) return r
        // An older turn's read landing after a newer one's must not bring back the report or the smaller context it
        // saw: the guard stays quiet under 50,000 tokens. Its own write is still scored, at the lifetime its own read named.
        // An overtaken turn's read is still the latest look at the engine, so the report and the live context size it
        // brings are kept like any read's. What is the turn's own is not the newest: its summed usage is no context
        // size for now, its write is scored at the lifetime known when it ended, and it opens a window only while no
        // later turn's end has taken its read and that lifetime holds a ping (see `wanted` and `extend` below).
        const freshest = cacheSeq >= s.usageLanded
        // Whether this turn may open a window is a question of turns, not of reads (State.turnEnded): an overtaken
        // turn's read lands with the higher number and must not take the window from the turn that overtook it, and a
        // turn whose read comes back before a later turn's is still the latest to have ended.
        const latestTurn = turnSeq >= s.turnEnded
        if (turnSeq > s.turnEnded) s.turnEnded = turnSeq
        const turnTtl = overtaken ? endTtl : cacheReport(usage, cacheAsOf)?.ttlMs ?? ttlOf(s)
        keepCacheReport(s, usage, cacheAsOf, cacheSeq)
        if (freshest && (!overtaken || (live && live > 0))) {
          s.usageLanded = cacheSeq
          s.ctx = live && live > 0 ? live : u.input_tokens + u.cache_read_input_tokens + written
        }
        read = true
        // After compaction, only the preceding requests can prove a rewrite. Summed usage cannot separate the summary.
        const write = writes ? writes.tokens : compacted ? 0 : rewrittenTokens(prev, u.cache_read_input_tokens, written)
        // With no per-request receipts this is a conservative estimate: later reads can hide an earlier rewrite.
        const rewrote = writes ? writes.largest : write
        const full = prev > 20000 && rewrote >= 0.5 * prev
        if (full || (sentCold && write > 0)) {
          // Priced per request when the steps reported usage; otherwise at the tier of the context the comeback re-sent.
          const price = priceOf(turnModel, prev || s.ctx)
          const usd = writes ? writes.priced ? writes.usd + writes.plainUsd * (turnTtl === SHORT_TTL_MS ? SHORT_WRITE_SHARE : 1) : null : price ? write * paidWriteRate(turnTtl, price, u) / 1e6 : null
          const causes = alone ? missCauses(usage) : null
          s.misses.push({ at: now, seq: turnSeq, tokens: write, usd, causes })
          // With always on, its own window governs renewal, shorter than three hours or not; the guard promised that one.
          // A window that could send no ping is not opened: the report just kept names the lifetime this turn wrote.
          // A turn whose usage read comes back after a later turn's says nothing about the cache now, so it opens none.
          // While the later turn's read is still out, the earlier turn may still open one (State.turnEnded).
          const wanted = latestTurn && autoWarm && !s.always && s.deadline < now + AUTO_WARM_MS && s.offs === offs && s.commandGen === commands
          // An overtaken turn read a later turn's report, so the lifetime known when it ended must hold a ping too.
          const extend = wanted && pingsHold(s) && (!overtaken || s.every < endTtl)
          const armed = extend && await startWindow($, s, AUTO_WARM_MS, s.every, offs, s.alwaysGen, sid)
          if (s.sid !== sid) return r
          const cause = causeText(causes)
          $.ui.log(`cold write of ${fmtTok(write)} tokens paid (${fmtUsd(usd)}).` + (cause ? ` ${cause}.` : '') +
            (wanted && !pingsHold(s) ? ` Keepwarm was not armed: ${shortLifeText(s)}.` : '') +
            (armed ? pingFloor > 0 ? ` Keepwarm armed for up to ${fmtDuration(AUTO_WARM_MS)}` + (coldUsd(s) == null ? '' : '; pings may stop sooner at the idle spending limit') + '. /keepwarm off to stop.' : ` Keeping the cache warm for ${fmtDuration(AUTO_WARM_MS)} so it is not paid again today; /keepwarm off to stop.` : ''))
        } else if (sentCold && write === 0) $.ui.log(noRewriteText(s, now))
      }
      await arm($, s)
      // A turn that brought no usage, an aborted one, read nothing in: it mends no state left open before it.
      whole = read
      return r
    } finally {
      if (!e.agentId) {
        s.settling--
        // A hook that returned early, for a conversation that changed under it, that failed, or that had no usage to
        // read in settles nothing.
        if (whole) settle(s, epoch, s.cacheVoid ? null : e.usage?.model ?? null)
      }
    }
  })

  on('session.compact', async ($, e, next) => {
    const sid = s.sid
    // A compaction of the main conversation resets the prefix as it lands: it is under way while it runs (State.epoch).
    const own = !e.agentId && e.trigger !== 'precompute'
    if (own) {
      s.epoch++
      s.settling++
    }
    try {
      const r = await next(e)
      if (own && r.skip === undefined && s.sid === sid) {
        markCompacted($, s)
        // Between turns nothing is left to score, and the next turn's summary write is not a cold write.
        s.ctx = 0
        const shown = s.coldResume !== null
        s.coldResume = null
        disarm(s)
        await arm($, s)
        if (shown) updateStatus($, s, await $.clock.now())
      }
      return r
    } finally {
      if (own) s.settling--
    }
  })
}
