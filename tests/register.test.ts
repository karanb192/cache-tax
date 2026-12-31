import { describe, expect, mock, test, tier } from 'claude-code/testing'
import type { Engine, Plugin, TestBody } from 'claude-code/testing'
import type { CommandRunInput, ConfigSetInput, ModelForkResult, On, PromptSubmitInput, RenderPropsOf, SessionRateLimit, SessionStartInput, TurnCompleteInput, TurnUsage } from 'claude-code'

import { statusIcons } from '../hooks/status-icons'
import { autoWarmFrom, clockTimeAt, fmtClockTime, fmtDuration, freshState, parseClockTime, parseDuration, pingFloorFrom, pricesFrom, readSurfaces, resetForClear, rowWhenOffFrom, seedFromResume } from '../hooks/register'

tier('user')

const MIN = 60 * 1000
const HOUR = 60 * MIN
const START = 1_000_000

const session: SessionStartInput = { surface: null, isInteractive: true, cwd: '/work' }
type Surface = NonNullable<SessionStartInput['surface']>

const usage = (over: Partial<TurnUsage> = {}): TurnUsage => ({
  input_tokens: 2, output_tokens: 10, cache_read_input_tokens: 200000, cache_creation_input_tokens: 500, model: 'claude-fable-5-1', ...over,
})

// TurnCompleteInput is a union on `reason`; the tests only drive the answered arm.
type AnsweredTurn = Exclude<TurnCompleteInput, { reason: 'refusal' }>
let turns = 0
const turn = (over: Partial<AnsweredTurn> = {}): TurnCompleteInput => ({
  answer: 'ok', durationMs: 1000, isAborted: false, turnId: 't' + ++turns, reason: 'answer', usage: usage(), ...over,
})

const run = (command: 'keepwarm' | 'cache-tax', args: string): CommandRunInput => ({
  command, args, origin: { kind: 'composer' }, presentation: { isFullscreen: false, columns: 80 },
})

const prompt = (text: string): PromptSubmitInput => ({ text, wait: false, origin: { kind: 'composer' } })
const themeChange = (value: string): ConfigSetInput => ({ key: 'theme', value, previous: 'dark', provider: { plugin: 'engine', tier: 'core' }, origin: { kind: 'composer' } })

type ForkAnswer = null | ModelForkResult | { read: number; write: number; out?: number; input?: number }

// Looser than the engine's type on purpose: the mod must cope with a report it cannot read.
type PromptCacheFixture = { isWarm?: boolean; expiresAt?: unknown; ttl?: string; recacheTokens?: number; lastMissCauses?: unknown }

// The world beneath the mod: its store, the engine's answers, and a fork that
// replies from a script so each test decides what the cache looked like.
function world(on: On, forkAnswers: ForkAnswer[], opts: { store?: Map<string, unknown>; commands?: string[]; live?: { tokens?: number }; startedAt?: () => number; sid?: string | (() => string); model?: string | (() => string); version?: { version: string; builtAt?: string }; modelGate?: () => Promise<void>; usageGate?: () => Promise<void>; stepGate?: () => Promise<void>; compactGate?: () => Promise<void>; compactSkip?: string; bandText?: string; theme?: { value: string }; noColor?: boolean; denyTheme?: boolean; writtenTheme?: string; themeGate?: () => Promise<void>; themeFails?: () => boolean; envGate?: () => Promise<void>; startGate?: () => Promise<void>; surfacesGate?: () => Promise<void>; surfacesFail?: () => boolean; roster?: Array<[string, Surface]>; rosterGate?: (op: 'attach' | 'detach', clientId: string) => Promise<void>; gate?: () => Promise<void>; steps?: TurnUsage[]; rateLimits?: SessionRateLimit[] | (() => SessionRateLimit[]); promptCache?: PromptCacheFixture | (() => PromptCacheFixture | undefined); storeGate?: (op: 'get' | 'set' | 'delete', key: string) => Promise<void>; keysGate?: () => Promise<void> } = {}) {
  if (opts.store) {
    const store = opts.store
    // A read takes its value first and is delivered after the gate, as a reply can arrive late.
    on('store.get', async ($, e) => { const value = store.get(e.key); await opts.storeGate?.('get', e.key); return { value } })
    on('store.set', async ($, e) => { await opts.storeGate?.('set', e.key); store.set(e.key, e.value); return { value: undefined } })
    on('store.delete', async ($, e) => { await opts.storeGate?.('delete', e.key); store.delete(e.key); return { value: undefined } })
    on('store.keys', async () => { const value = [...store.keys()]; await opts.keysGate?.(); return { value } })
  } else mock.store(on, {})
  const reads = { theme: 0, env: 0 }
  on('env.get', async ($, e) => { reads.env++; await opts.envGate?.(); return { value: e.name === 'NO_COLOR' && opts.noColor ? '1' : undefined } })
  on('config.list', async () => {
    reads.theme++
    await opts.themeGate?.()
    if (opts.themeFails?.()) throw new Error('config unavailable')
    return { value: [{ key: 'theme', label: 'Theme', kind: 'choice', value: opts.theme?.value ?? 'dark', provider: { plugin: 'engine', tier: 'core' }, isLocked: false }] }
  })
  on('config.set', ($, e) => opts.denyTheme ? { deny: 'theme locked' } : { value: opts.writtenTheme ?? e.value })
  const forks: number[] = []
  const status: Array<string | undefined> = []
  const logs: string[] = []
  const entered: string[] = []
  // The engine's roster of surfaces, by client: changed as an event is raised, before anything waits on it. A start
  // surface is the client the engine would name `<surface>:default`, unless one of that surface is already attached.
  const roster = new Map<string, Surface>(opts.roster ?? [])
  // A read takes the roster first and is delivered, or fails, after the gate.
  // How often each was asked of the engine beneath the mod.
  const calls = { surfaces: 0, attach: 0, detach: 0 }
  const drawn = { renders: 0 }
  on('session.surfaces', async () => {
    calls.surfaces++
    const value = [...new Set(roster.values())]
    await opts.surfacesGate?.()
    if (opts.surfacesFail?.()) throw new Error('roster unavailable')
    return { value }
  })
  on('session.start', async ($, e) => {
    if (e.surface && ![...roster.values()].includes(e.surface)) roster.set(`${e.surface}:default`, e.surface)
    await opts.startGate?.()
    return { cwd: e.cwd }
  })
  on('session.end', ($, e) => ({ sessionId: e.sessionId }))
  on('session.attach', async ($, e) => { calls.attach++; roster.set(e.clientId, e.surface); await opts.rosterGate?.('attach', e.clientId); return { clientId: e.clientId } })
  on('session.detach', async ($, e) => { calls.detach++; roster.delete(e.clientId); await opts.rosterGate?.('detach', e.clientId); return { clientId: e.clientId } })
  on('session.id', () => ({ value: typeof opts.sid === 'function' ? opts.sid() : opts.sid ?? 'S1' }))
  on('session.version', () => ({ value: opts.version ?? { version: '1.2.3', builtAt: 'test-build' } }))
  on('session.model', async () => { await opts.modelGate?.(); return { value: (typeof opts.model === 'function' ? opts.model() : opts.model) ?? 'claude-fable-5-1' } })
  on('session.usage', async () => {
    await opts.usageGate?.()
    const pc = typeof opts.promptCache === 'function' ? opts.promptCache() : opts.promptCache
    return { value: { startedAt: opts.startedAt?.() ?? START, context: { window: 1000000, tokens: opts.live?.tokens }, rateLimits: (typeof opts.rateLimits === 'function' ? opts.rateLimits() : opts.rateLimits) ?? [], ...(pc === undefined ? {} : { promptCache: pc }) } as never }
  })
  const registered: string[] = []
  on('command.register', ($, e) => { registered.push(e.name); return { value: { command: e.name } } })
  on('command.list', () => ({ value: (opts.commands ?? []).map(name => ({ name, description: '', source: 'plugin' as const })) }))
  on('turn.complete', ($, e) => ({ text: e.answer }))
  on('turn.step', async function* ($, e) {
    const u = opts.steps?.shift() ?? null
    await opts.stepGate?.()
    yield { kind: 'stop' as const, stopReason: 'end_turn' as const, usage: u }
    return { turnId: e.turnId, index: e.index, answer: '', toolUses: [], stopReason: 'end_turn' as const, usage: u }
  })
  on('prompt.submit', ($, e) => { entered.push(e.text); return { text: e.text } })
  on('session.compact', async ($, e) => {
    await opts.compactGate?.()
    return opts.compactSkip === undefined ? { messages: e.messages } : { skip: opts.compactSkip }
  })
  on('classic.SessionStart', () => ({}))
  on('ui.log', ($, e) => { logs.push(e.text); return { value: undefined } })
  on('ui.status', ($, e) => { status.push(e.text); return { value: undefined } })
  on('ui.render', ($, e) => { drawn.renders++; return $.ui.resolve(e).Text({ children: [opts.bandText ?? ''] }) })
  on('model.fork', async () => {
    forks.push(forks.length)
    if (opts.gate) await opts.gate()
    const a = forkAnswers.shift()
    // Older Claude Code releases returned null instead of a failure object.
    if (a === null || a === undefined) return { value: null as unknown as ModelForkResult }
    if ('isAnswered' in a) return { value: a }
    const value: ModelForkResult = { isAnswered: true, text: 'warm', usage: { input_tokens: a.input ?? 2, output_tokens: a.out ?? 1, cache_read_input_tokens: a.read, cache_creation_input_tokens: a.write } }
    return { value }
  })
  return { forks, status, logs, entered, reads, registered, calls, drawn }
}

const warm: ForkAnswer = { read: 200000, write: 0 }

describe('warm pings across a restart', () => {
  const record = { at: START + 50 * MIN, responseAt: START, model: 'claude-fable-5-1', build: '1.2.3@test-build' }
  const resume = { session_id: 'S1', source: 'resume' as const, seconds_since_last_response: 62 * 60, context_tokens: 52000, prompt_cache_likely_expired: true }

  test('only an answered warm ping records the cache clock, model and build', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const store = new Map<string, unknown>()
    world(on, [warm, { read: 0, write: 52000 }], { store })
    await $.session.start(session)
    await $.turn.complete(turn())
    await $.command.run(run('keepwarm', '3h'))
    await clock.advance(50 * MIN)
    expect(store.get('warm:S1')).toEqual(record)
    await clock.advance(50 * MIN)
    expect(store.has('warm:S1')).toBe(false)
  })

  test('the first returning message at minute 62 uses the confirmed warm ping', async ($, on) => {
    mock.clock(on, { now: START + 62 * MIN })
    const store = new Map<string, unknown>([['warm:S1', record], ['deadline:S1', START + 3 * HOUR]])
    const w = world(on, [], { store })
    await $.session.start(session)
    await $.classic.SessionStart(resume)
    expect((await $.command.run(run('cache-tax', ''))).text).toContain('warm, 48m left')
    expect(w.logs).toEqual([])
    expect(w.status.some(text => text?.includes('re-writes'))).toBe(false)
    expect((await $.prompt.submit(prompt('continue'))).drop).toBe(undefined)
    await $.turn.complete(turn({ usage: usage({ cache_read_input_tokens: 51885, cache_creation_input_tokens: 1816 }) }))
    expect((await $.command.run(run('cache-tax', ''))).text).toContain('0 cold writes paid')
    expect(store.get('deadline:S1')).toBe(START + 3 * HOUR)
  })

  test('switching models after resume restores the guard on the first send', async ($, on) => {
    mock.clock(on, { now: START + 62 * MIN })
    let model = record.model
    const store = new Map<string, unknown>([['warm:S1', record], ['deadline:S1', START + 3 * HOUR]])
    world(on, [], { store, model: () => model })
    await $.session.start(session)
    await $.classic.SessionStart(resume)
    expect((await $.command.run(run('cache-tax', ''))).text).toContain('warm, 48m left')
    model += '[1m]'
    expect((await $.prompt.submit(prompt('continue'))).drop).toMatch(/went cold/)
    expect(store.get('acked:S1')).toBe(START)
  })

  test('the CLI can deliver the classic resume before session.start', async ($, on) => {
    mock.clock(on, { now: START + 62 * MIN })
    const store = new Map<string, unknown>([['warm:S1', record], ['deadline:S1', START + 3 * HOUR]])
    const w = world(on, [], { store })
    await $.classic.SessionStart(resume)
    await $.session.start(session)
    expect((await $.command.run(run('cache-tax', ''))).text).toContain('warm, 48m left')
    expect(w.logs).toEqual([])
    expect(w.status.some(text => text?.includes('re-writes'))).toBe(false)
  })

  test('a delayed response timestamp still matches the same real turn', async ($, on) => {
    mock.clock(on, { now: START + 62 * MIN })
    world(on, [], { store: new Map<string, unknown>([['warm:S1', { ...record, responseAt: START + 1500 }], ['deadline:S1', START + 3 * HOUR]]) })
    await $.classic.SessionStart(resume)
    await $.session.start(session)
    expect((await $.prompt.submit(prompt('continue'))).drop).toBe(undefined)
  })

  test('a slow receipt read cannot postpone the cold guard or override off', async ($, on) => {
    mock.clock(on, { now: START + 62 * MIN })
    const entered = latch(), release = latch()
    const store = new Map<string, unknown>([['warm:S1', record], ['deadline:S1', START + 3 * HOUR]])
    world(on, [], { store, storeGate: async (op, key) => {
      if (op === 'get' && key === 'warm:S1') { entered.open(); await release.wait }
    } })
    await $.session.start(session)
    const resuming = $.classic.SessionStart(resume)
    await entered.wait
    await $.command.run(run('keepwarm', 'off'))
    const send = await $.prompt.submit(prompt('continue'))
    release.open()
    await resuming
    expect(send.drop).toMatch(/went cold/)
    expect((await $.command.run(run('cache-tax', ''))).text).toContain('COLD')
  })

  test('compaction completes while its optional store deletion is blocked or fails', async ($, on) => {
    mock.clock(on, { now: START })
    const entered = latch(), release = latch()
    world(on, [], { store: new Map(), storeGate: async (op, key) => {
      if (op === 'delete' && key === 'warm:S1') {
        entered.open()
        await release.wait
        throw new Error('receipt store unavailable')
      }
    } })
    await $.session.start(session)
    await $.turn.complete(turn())
    const compact = $.session.compact({ trigger: 'manual', messages: [{ role: 'user', text: 'summary', toolUses: [] }] })
    await entered.wait
    await compact
    release.open()
    expect((await $.command.run(run('cache-tax', ''))).text).toContain('reset by compaction')
  })

  for (const event of ['clear', 'compaction'] as const) {
    test(`a receipt write that finishes during ${event} cannot restore the old ping`, async ($, on) => {
      const clock = mock.clock(on, { now: START })
      const store = new Map<string, unknown>()
      const entered = latch(), release = latch()
      world(on, [warm], { store, storeGate: async (op, key) => {
        if (op === 'set' && key === 'warm:S1') {
          entered.open()
          await release.wait
        }
      } })
      await $.session.start(session)
      await $.turn.complete(turn())
      await $.command.run(run('keepwarm', '3h'))
      const ping = clock.advance(50 * MIN)
      await entered.wait
      const change = event === 'clear' ? $.session.end({ reason: 'clear', sessionId: 'S1', resume: { id: 'S1' } })
        : $.session.compact({ trigger: 'auto', messages: [{ role: 'user', text: 'summary', toolUses: [] }] })
      // Observe the invalidation while the old write is still held.
      const invalidated = event === 'clear' ? /keepwarm is off/ : /after compaction/
      let status = ''
      for (let n = 0; n < 20 && !invalidated.test(status); n++) status = (await $.command.run(run('keepwarm', 'status'))).text ?? ''
      release.open()
      await Promise.all([change, ping])
      expect(status).toMatch(invalidated)
      expect(store.has('warm:S1')).toBe(false)
    })
  }

  for (const [reason, value] of [
    ['different model', { ...record, model: 'claude-fable-5-1[1m]' }],
    ['different build', { ...record, build: '1.2.3@other' }],
    ['different last turn', { ...record, responseAt: START - MIN }],
    ['future ping', { ...record, at: START + 63 * MIN }],
    ['expired ping', { ...record, at: START + MIN }],
    ['incomplete receipt', { at: record.at }],
  ] as const) {
    test(`resume ignores a receipt with ${reason}`, async ($, on) => {
      mock.clock(on, { now: START + 62 * MIN })
      const store = new Map<string, unknown>([['warm:S1', value], ['deadline:S1', START + 3 * HOUR]])
      const w = world(on, [], { store })
      await $.session.start(session)
      await $.classic.SessionStart(resume)
      expect(w.status.at(-1)).toMatch(/^keepwarm paused · cold now, .* · the next message re-writes /)
      expect((await $.prompt.submit(prompt('continue'))).drop).toMatch(/went cold/)
    })
  }
})

function latch() {
  let open = () => {}
  const wait = new Promise<void>(resolve => { open = resolve })
  return { wait, open }
}

const SUPERSEDED = 'keepwarm was superseded by a newer command or conversation'
const RAN_OUT = 'keepwarm is off: a window ran out while this command ran, so none is open'

describe('overlapping keepwarm settings', () => {
  test('a turn finishing while off is being saved cannot re-enable always', async ($, on) => {
    mock.clock(on, { now: START })
    const store = new Map<string, unknown>([['always', true]])
    const entered = latch(), release = latch()
    world(on, [], { store, storeGate: async (op, key) => {
      if (op === 'delete' && key === 'always') { entered.open(); await release.wait }
    } })
    await $.session.start(session)
    const off = $.command.run(run('keepwarm', 'off'))
    await entered.wait
    await $.turn.complete(turn())
    release.open()
    await off
    expect(store.has('deadline:S1')).toBe(false)
    expect((await $.command.run(run('keepwarm', 'status'))).text).toBe('keepwarm is off')
  })
  for (const scenario of ['off then arm', 'arm then clear', 'always then off'] as const) {
    test(scenario, async ($, on) => {
      mock.clock(on, { now: START })
      const store = new Map<string, unknown>()
      const entered = latch(), release = latch(), competing = latch()
      let hold = false
      let watchSecond = false
      world(on, [], { store, storeGate: async (op, key) => {
        const first = scenario === 'off then arm' ? op === 'delete' && key === 'deadline:S1'
          : op === 'set' && key === (scenario === 'arm then clear' ? 'deadline:S1' : 'always')
        if (hold && first) {
          hold = false
          entered.open()
          await release.wait
        }
        if (watchSecond && ((scenario === 'off then arm' && op === 'set' && key === 'every:S1') ||
            (scenario === 'arm then clear' && op === 'delete' && key === 'acked:S1') ||
            (scenario === 'always then off' && op === 'delete' && key === 'every:S1'))) competing.open()
      } })
      await $.session.start(session)
      await $.command.run(run('keepwarm', '1h'))
      hold = true
      const first = $.command.run(run('keepwarm', scenario === 'off then arm' ? 'off' : scenario === 'arm then clear' ? '2h' : 'always'))
      await entered.wait
      watchSecond = true
      const second = scenario === 'arm then clear' ? $.session.end({ reason: 'clear', sessionId: 'S1', resume: { id: 'S1' } })
        : $.command.run(run('keepwarm', scenario === 'off then arm' ? '2h every 3m' : 'off'))
      await competing.wait
      release.open()
      const [overtaken, newer] = await Promise.all([first, second])
      // The command that was overtaken says so, and no longer that it is on or off.
      expect(overtaken.text).toBe(SUPERSEDED)
      if (scenario === 'off then arm') {
        expect(store.get('deadline:S1')).toBe(START + 2 * HOUR)
        expect(store.get('every:S1')).toBe(3 * MIN)
        expect((newer as { text: string }).text).toMatch(/^keepwarm on for 2h00m, a ping 3m after each idle stretch/)
      } else expect([...store.keys()]).toEqual([])
      if (scenario === 'always then off') expect((newer as { text: string }).text).toBe('keepwarm is off, and always is off for every session from its next turn')
    })
  }

  // A clock whose nth read from now can be held open, to stop a command partway through. A held read answers with the
  // time it is released at.
  const heldClock = (on: On) => {
    const clock = { now: START }
    let countdown = 0
    let current: { reached: () => void; gate: Promise<void> } | null = null
    on('clock.now', async () => {
      if (current && --countdown === 0) {
        const held = current
        current = null
        held.reached()
        await held.gate
      }
      return { value: clock.now }
    })
    on('clock.after', () => new Promise<{ value: void }>(() => {}))
    on('clock.every', () => new Promise<{ value: void }>(() => {}))
    const holdAt = (n: number) => {
      const reached = latch(), gate = latch()
      countdown = n
      current = { reached: reached.open, gate: gate.wait }
      return { held: reached.wait, release: gate.open }
    }
    return { holdAt, clock }
  }

  for (const args of ['2h', '']) {
    // Read 2 is taken as the window opens, read 3 as its timer is set.
    for (const read of [2, 3]) {
      test(`an off during clock read ${read} of /keepwarm ${args || 'on its own'} leaves it off, and the first command says it was overtaken`, async ($, on) => {
        const { holdAt } = heldClock(on)
        const store = new Map<string, unknown>()
        let deletes = 0
        world(on, [], { store, storeGate: async op => { if (op === 'delete') deletes++ } })
        await $.session.start(session)
        const hold = holdAt(read)
        const first = $.command.run(run('keepwarm', args))
        await hold.held
        expect((await $.command.run(run('keepwarm', 'off'))).text).toBe('keepwarm is off')
        // The off cleared the window. The command it overtook does not clear it a second time.
        const cleared = deletes
        hold.release()
        expect((await first).text).toBe(SUPERSEDED)
        expect(deletes).toBe(cleared)
        expect([...store.keys()]).toEqual([])
        expect((await $.command.run(run('keepwarm', 'status'))).text).toBe('keepwarm is off')
      })
    }
  }

  for (const olderFirst of [true, false]) {
    test(`a window opened after an off survives the command the off overtook, whichever finishes ${olderFirst ? 'first' : 'last'}`, async ($, on) => {
      const { holdAt } = heldClock(on)
      const store = new Map<string, unknown>()
      world(on, [], { store })
      await $.session.start(session)
      const older = holdAt(3)
      const first = $.command.run(run('keepwarm', '2h'))
      await older.held
      expect((await $.command.run(run('keepwarm', 'off'))).text).toBe('keepwarm is off')
      const newer = holdAt(2)
      const second = $.command.run(run('keepwarm', '1h'))
      await newer.held
      if (olderFirst) {
        older.release()
        await first
        newer.release()
      } else {
        newer.release()
        await second
        older.release()
      }
      expect((await first).text).toBe(SUPERSEDED)
      expect((await second).text).toMatch(/^keepwarm on for 1h00m/)
      expect(store.get('deadline:S1')).toBe(START + HOUR)
      expect((await $.command.run(run('keepwarm', 'status'))).text).toMatch(/^keepwarm 1h00m left/)
    })
  }

  test('a /keepwarm cancelled by the old window running out says no window is open', async ($, on) => {
    let now = START
    let hold: { reached: () => void; gate: Promise<void> } | null = null
    let reads = 0
    on('clock.now', async () => {
      const value = now
      // Read 2 of the command is taken as its window opens.
      if (hold && ++reads === 2) {
        const held = hold
        hold = null
        held.reached()
        await held.gate
      }
      return { value }
    })
    on('clock.after', () => new Promise<{ value: void }>(() => {}))
    on('clock.every', () => new Promise<{ value: void }>(() => {}))
    const store = new Map<string, unknown>()
    world(on, [], { store })
    await $.session.start(session)
    await $.command.run(run('keepwarm', '1m'))
    now = START + 2 * MIN
    const reached = latch(), gate = latch()
    hold = { reached: reached.open, gate: gate.wait }
    const first = $.command.run(run('keepwarm', '2h'))
    await reached.wait
    // The turn's end finds the one-minute window over and clears it, which also cancels the window being opened.
    await $.turn.complete(turn())
    gate.open()
    expect((await first).text).toBe(RAN_OUT)
    expect(store.has('deadline:S1')).toBe(false)
    expect((await $.command.run(run('keepwarm', 'status'))).text).toBe('keepwarm is off')
  })

  test('a turn that renews always while /keepwarm 8h sets its timer leaves the command saying what is open', async ($, on) => {
    const { holdAt } = heldClock(on)
    const store = new Map<string, unknown>([['always', true]])
    world(on, [], { store })
    await $.session.start(session)
    const hold = holdAt(3)
    const first = $.command.run(run('keepwarm', '8h'))
    await hold.held
    // The turn keeps the longer window's end: it is renewed, not replaced.
    await $.turn.complete(turn())
    hold.release()
    expect((await first).text).toMatch(/^keepwarm on for 8h00m/)
    expect(store.get('deadline:S1')).toBe(START + 8 * HOUR)
  })

  test('a turn that renews always over a shorter /keepwarm as it sets its timer leaves the command saying its window is not the one open', async ($, on) => {
    const { holdAt } = heldClock(on)
    const store = new Map<string, unknown>([['always', true]])
    world(on, [], { store })
    await $.session.start(session)
    const hold = holdAt(3)
    const first = $.command.run(run('keepwarm', '10m every 2m'))
    await hold.held
    await $.turn.complete(turn())
    hold.release()
    expect((await first).text).toBe('keepwarm is on, but not as typed: a different window was opened while this command ran; /keepwarm status shows it')
    expect((await $.command.run(run('keepwarm', 'status'))).text).toMatch(/^keepwarm 6h00m left/)
    expect(store.get('deadline:S1')).toBe(START + 6 * HOUR)
    expect(store.has('every:S1')).toBe(false)
  })

  test('a window that runs out while its own timer is being set is not reported as on', async ($, on) => {
    const { holdAt, clock } = heldClock(on)
    const store = new Map<string, unknown>()
    world(on, [], { store })
    await $.session.start(session)
    const hold = holdAt(3)
    const first = $.command.run(run('keepwarm', '1m'))
    await hold.held
    // The machine slept through the minute: the read that was out comes back after the window's end.
    clock.now = START + 2 * MIN
    hold.release()
    expect((await first).text).toBe(RAN_OUT)
    expect([...store.keys()]).toEqual([])
    expect((await $.command.run(run('keepwarm', 'status'))).text).toBe('keepwarm is off')
  })

  test('an always overtaken by a window with its own period names the setting and gives no ping advice', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const store = new Map<string, unknown>()
    const entered = latch(), release = latch()
    let hold = false
    world(on, [], { store, storeGate: async (op, key) => {
      if (hold && op === 'set' && key === 'always') {
        hold = false
        entered.open()
        await release.wait
      }
    } })
    await $.session.start(session)
    await $.turn.complete(turn())
    await clock.advance(2 * HOUR)
    hold = true
    const always = $.command.run(run('keepwarm', 'always'))
    await entered.wait
    expect((await $.command.run(run('keepwarm', '10m every 2m'))).text).toMatch(/^keepwarm on for 10m/)
    release.open()
    expect((await always).text).toBe('keepwarm always on: every session is armed for up to 6h00m after its last turn; /keepwarm off turns it off for good; pings may stop sooner at the idle spending limit')
    expect(store.get('every:S1')).toBe(2 * MIN)
  })

  test('an off overtaken by a new window says so, and that always is off', async ($, on) => {
    mock.clock(on, { now: START })
    const store = new Map<string, unknown>([['always', true]])
    const entered = latch(), release = latch()
    let hold = false
    world(on, [], { store, storeGate: async (op, key) => {
      if (hold && op === 'delete' && key === 'always') {
        hold = false
        entered.open()
        await release.wait
      }
    } })
    await $.session.start(session)
    hold = true
    const off = $.command.run(run('keepwarm', 'off'))
    await entered.wait
    expect((await $.command.run(run('keepwarm', '2h'))).text).toMatch(/^keepwarm on for 2h00m/)
    release.open()
    expect((await off).text).toBe(`${SUPERSEDED}; always is off for every session from its next turn`)
    expect(store.get('deadline:S1')).toBe(START + 2 * HOUR)
    expect(store.has('always')).toBe(false)
  })

  test('a cold write whose window an off cancels as it opens does not say keepwarm was armed', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const store = new Map<string, unknown>()
    const entered = latch(), release = latch(), stopping = latch()
    let hold = false
    const w = world(on, [], { store, storeGate: async (op, key) => {
      if (hold && op === 'set' && key === 'deadline:S1') {
        hold = false
        entered.open()
        await release.wait
      }
      // The off's own delete of the deadline queues behind the held write; this one does not.
      if (op === 'delete' && key === 'always') stopping.open()
    } })
    await $.session.start(session)
    await $.turn.complete(turn())
    await clock.advance(2 * HOUR)
    await $.prompt.submit(prompt('hi'))
    await $.prompt.submit(prompt('hi'))
    hold = true
    const paid = $.turn.complete(turn({ usage: usage({ cache_read_input_tokens: 0, cache_creation_input_tokens: 200000 }) }))
    await entered.wait
    const off = $.command.run(run('keepwarm', 'off'))
    await stopping.wait
    release.open()
    await paid
    expect((await off).text).toBe('keepwarm is off')
    expect(w.logs.at(-1)).toBe('cold write of 200k tokens paid ($4.00).')
    expect(store.has('deadline:S1')).toBe(false)
  })
})

for (const [read, label] of [[999499, '999k'], [999500, '1.0M'], [1000000, '1.0M']] as const) {
  test(`a warm read of ${read} tokens displays as ${label}`, async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const w = world(on, [{ read, write: 0 }])
    await $.session.start(session)
    await $.turn.complete(turn())
    await $.command.run(run('keepwarm', '6h'))
    await clock.advance(50 * MIN)
    expect(w.status.at(-1)).toContain(`last ping read ${label} `)
  })
}
// A ping that finds nothing to fork leaves the window waiting, with a wake at the cold mark and no further fork.
const nothing: ForkAnswer = { isAnswered: false, reason: 'nothing-to-fork' }
const noTokens = { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 }
const busy: ForkAnswer = { isAnswered: false, reason: 'api-error', status: 429, error: 'rate_limit', usage: noTokens }

const bandProps: RenderPropsOf['AbovePrompt'] = {
  hasSurvey: false, isCollapsed: false, isWorking: false, maxRows: 10, bodyColumns: 75,
  scroll: { offset: 0, bodyRows: 10 }, view: {},
}

describe('cache indicator', () => {
  for (const surface of ['terminal', 'desktop'] as const) {
    test(`${surface}: idle countdown refreshes without commands or extra pings`, async ($, on) => {
      const clock = mock.clock(on, { now: START })
      const w = world(on, [warm])
      await $.session.start({ ...session, surface, isInteractive: true })
      await $.turn.complete(turn())
      await $.command.run(run('keepwarm', '6h'))
      const ui = await $.ui.mount({ plugin: 'cache-tax', surface, component: 'AbovePrompt', props: bandProps })
      await clock.advance(11 * MIN)
      expect((await ui.find({ type: 'Text', text: 'cache-tax' }))?.text).toMatch(/keepwarm 5h49m left · ping in 39m/)
      expect((await ui.find({ type: 'Text', text: 'cache-tax' }))?.text).toContain('201k tokens · 1h rewrite up to $4.01')
      expect(w.forks.length).toBe(0)
      await clock.advance(39 * MIN)
      expect(w.forks.length).toBe(1)
      await clock.advance(MIN)
      expect((await ui.find({ type: 'Text', text: 'cache-tax' }))?.text).toMatch(/keepwarm 5h09m left · ping in 49m · last ping read 200k/)
      expect(w.forks.length).toBe(1)
    })
  }

  test('a ping a timer can still send inside its second of tolerance is counted down to, and goes out', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const w = world(on, [warm], { steps: [usage()] })
    await $.session.start(session)
    await $.turn.complete(turn())
    await clock.advance(500)
    await $.command.run(run('keepwarm', '4m every 4m'))
    await clock.advance(250)
    // A request moves the next ping past the deadline, but the timer already set fires inside the tolerance.
    for await (const c of $.turn.step({ turnId: 'next', index: 0, model: 'claude-fable-5-1', messageCount: 3 })) void c
    const card = (await $.command.run(run('cache-tax', ''))).text ?? ''
    expect(card).toMatch(/^Keepwarm: on, .* · ping in /m)
    expect(card).not.toMatch(/the window ends before a ping is due/)
    await clock.advance(4 * MIN)
    expect(w.forks.length).toBe(1)
  })

  test('the plain status countdown refreshes while idle and stops with its window', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const w = world(on, [])
    await $.session.start(session)
    await $.turn.complete(turn())
    await $.command.run(run('keepwarm', '6h'))
    const afterArming = w.status.length
    await clock.advance(11 * MIN)
    expect(w.status.length - afterArming).toBe(11)
    expect(w.status.at(-1)).toBe('keepwarm 5h49m left · ping in 39m · 201k tokens · 1h rewrite up to $4.01')
    await $.command.run(run('keepwarm', 'off'))
    const afterOff = w.status.length
    await clock.advance(2 * MIN)
    expect(w.status.length).toBe(afterOff)
    await $.command.run(run('keepwarm', '2m'))
    await clock.advance(MIN)
    // A two-minute window ends before the ping due 37 minutes after the last request, so none is counted down to.
    expect(w.status.at(-1)).toBe('keepwarm 1m left · the window ends before a ping is due · 201k tokens · 1h rewrite up to $4.01')
    await clock.advance(MIN)
    expect(w.status.at(-1)).toBe(undefined)
    const afterExpiry = w.status.length
    await clock.advance(2 * MIN)
    expect(w.status.length).toBe(afterExpiry)
    await $.command.run(run('keepwarm', '6h'))
    await $.classic.SessionStart({ source: 'clear' })
    const afterClear = w.status.length
    await clock.advance(2 * MIN)
    expect(w.status.length).toBe(afterClear)
    expect(w.forks.length).toBe(0)
  })

  test('refreshing during API backoff preserves the retry delay', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const w = world(on, [busy, busy, warm])
    await $.session.start(session)
    await $.turn.complete(turn())
    await $.command.run(run('keepwarm', '6h'))
    await clock.advance(52 * MIN)
    expect(w.status.at(-1)).toBe('keepwarm 5h08m left · API busy, ping retry 2 of 3 · 201k tokens · 1h rewrite up to $4.01')
    expect(w.forks.length).toBe(2)
    await clock.advance(MIN)
    expect(w.forks.length).toBe(3)
    expect(w.status.at(-1)).toMatch(/ping in 50m · last ping read 200k/)
  })

  test('redraws reuse session preferences and theme changes repaint immediately', async ($, on) => {
    mock.clock(on, { now: START })
    const w = world(on, [])
    await $.session.start({ ...session, surface: 'desktop', isInteractive: true })
    await $.command.run(run('keepwarm', '90m'))
    const ui = await $.ui.mount({ plugin: 'cache-tax', surface: 'desktop', component: 'AbovePrompt', props: bandProps })
    await $.turn.complete(turn())
    await $.command.run(run('keepwarm', '2h'))
    expect((await ui.find({ type: 'Svg' }))?.props.source).toBe(statusIcons.dark.warm.svg)
    expect(w.reads).toEqual({ theme: 1, env: 1 })
    await $.config.set(themeChange('light'))
    expect((await ui.find({ type: 'Svg' }))?.props.source).toBe(statusIcons.light.warm.svg)
    await $.config.set(themeChange('dark'))
    expect((await ui.find({ type: 'Svg' }))?.props.source).toBe(statusIcons.dark.warm.svg)
    expect(w.reads).toEqual({ theme: 1, env: 1 })
    expect(w.forks.length).toBe(0)
  })

  describe('a session that starts with no surface, as the desktop app runs its own', () => {
    const desktop = { surface: 'desktop' as const, clientId: 'desktop:default' }

    test('the row is drawn once the desktop app attaches, and the status entry is cleared', async ($, on) => {
      mock.clock(on, { now: START })
      const w = world(on, [])
      await $.session.start(session)
      await $.turn.complete(turn())
      await $.command.run(run('keepwarm', '90m'))
      expect(w.status.at(-1)).toMatch(/^keepwarm 1h30m left/)
      expect(w.reads).toEqual({ theme: 0, env: 0 })
      await $.session.attach(desktop)
      expect(w.status.at(-1)).toBeUndefined()
      const ui = await $.ui.mount({ plugin: 'cache-tax', surface: 'desktop', component: 'AbovePrompt', props: bandProps })
      expect((await ui.find({ type: 'Svg' }))?.props.source).toBe(statusIcons.dark.warm.svg)
      expect((await ui.find({ type: 'Text', text: /^warm$/ }))?.props.color).toBe('success')
      expect(w.reads).toEqual({ theme: 1, env: 1 })
    })

    test('the theme and NO_COLOR are read again each time the session gains its row', async ($, on) => {
      mock.clock(on, { now: START })
      const w = world(on, [])
      await $.session.start(session)
      await arm($)
      await $.session.attach(desktop)
      expect(w.reads).toEqual({ theme: 1, env: 1 })
      await $.session.detach({ ...desktop, reason: 'detach' })
      expect(w.reads).toEqual({ theme: 1, env: 1 })
      await $.session.attach(desktop)
      expect(w.status.at(-1)).toBeUndefined()
      expect(w.reads).toEqual({ theme: 2, env: 2 })
    })

    test('a desktop ask for the row draws it where the roster never names the app', async ($, on) => {
      mock.clock(on, { now: START })
      const w = world(on, [])
      await $.session.start(session)
      await $.turn.complete(turn())
      await $.command.run(run('keepwarm', '90m'))
      expect(w.status.at(-1)).toMatch(/^keepwarm 1h30m left/)
      const ui = await $.ui.mount({ plugin: 'cache-tax', surface: 'desktop', component: 'AbovePrompt', props: bandProps })
      expect((await ui.find({ type: 'Svg' }))?.props.source).toBe(statusIcons.dark.warm.svg)
      expect(w.status.at(-1)).toBeUndefined()
      expect(w.reads).toEqual({ theme: 1, env: 1 })
    })

    test('a phone that asks alone draws no row and leaves the status entry in place', async ($, on) => {
      mock.clock(on, { now: START })
      const w = world(on, [])
      await $.session.start(session)
      await $.turn.complete(turn())
      await $.command.run(run('keepwarm', '90m'))
      const phone = await $.ui.mount({ plugin: 'cache-tax', surface: 'mobile', component: 'AbovePrompt', props: bandProps })
      expect(await phone.find({ type: 'Text', text: /^warm$/ })).toBeFalsy()
      expect(w.status.at(-1)).toMatch(/^keepwarm 1h30m left/)
      expect(w.reads).toEqual({ theme: 0, env: 0 })
    })

    test('the status entry comes back when the last client that draws a row detaches', async ($, on) => {
      mock.clock(on, { now: START })
      const w = world(on, [])
      await $.session.start(session)
      await $.turn.complete(turn())
      await $.command.run(run('keepwarm', '90m'))
      await $.session.attach(desktop)
      await $.session.attach({ surface: 'desktop', clientId: 'desktop:second' })
      await $.session.detach({ ...desktop, reason: 'detach' })
      expect(w.status.at(-1)).toBeUndefined()
      await $.session.detach({ surface: 'desktop', clientId: 'desktop:second', reason: 'detach' })
      expect(w.status.at(-1)).toMatch(/^keepwarm 1h30m left/)
      expect(w.reads).toEqual({ theme: 1, env: 1 })
    })

    test('a client that draws no row, such as a phone, leaves the status entry in place', async ($, on) => {
      mock.clock(on, { now: START })
      const w = world(on, [])
      await $.session.start(session)
      await $.turn.complete(turn())
      await $.command.run(run('keepwarm', '90m'))
      await $.session.attach({ surface: 'mobile', clientId: 'mobile:default' })
      expect(w.status.at(-1)).toMatch(/^keepwarm 1h30m left/)
      await $.session.detach({ surface: 'mobile', clientId: 'mobile:default', reason: 'detach' })
      expect(w.status.at(-1)).toMatch(/^keepwarm 1h30m left/)
      expect(w.reads).toEqual({ theme: 0, env: 0 })
    })

    test('Display status keeps the labelled status entry when the desktop app attaches', { options: { display: 'status' } }, async ($, on) => {
      mock.clock(on, { now: START })
      const w = world(on, [])
      await $.session.start(session)
      await $.turn.complete(turn())
      await $.command.run(run('keepwarm', '90m'))
      await $.session.attach(desktop)
      const ui = await $.ui.mount({ plugin: 'cache-tax', surface: 'desktop', component: 'AbovePrompt', props: bandProps })
      expect(await ui.find({ type: 'Svg' })).toBeFalsy()
      expect(w.status.at(-1)).toMatch(/^cache-tax · warm · keepwarm 1h30m left/)
    })

    test('a client that leaves while the theme is read does not clear the status entry', async ($, on) => {
      mock.clock(on, { now: START })
      let release = () => {}
      let held = () => {}
      const holding = new Promise<void>(resolve => { held = resolve })
      const w = world(on, [], { themeGate: () => new Promise<void>(resolve => { release = resolve; held() }) })
      await $.session.start(session)
      await $.turn.complete(turn())
      await $.command.run(run('keepwarm', '90m'))
      const clearedBefore = w.status.filter(text => text === undefined).length
      const attaching = $.session.attach(desktop)
      await holding
      await $.session.detach({ ...desktop, reason: 'detach' })
      release()
      await attaching
      expect(w.status.at(-1)).toMatch(/^keepwarm 1h30m left/)
      expect(w.status.filter(text => text === undefined).length).toBe(clearedBefore)
    })

    test('a terminal session keeps its row when a desktop client comes and goes', async ($, on) => {
      mock.clock(on, { now: START })
      const w = world(on, [])
      await $.session.start({ ...session, surface: 'terminal' })
      await $.turn.complete(turn())
      await $.command.run(run('keepwarm', '90m'))
      const texts = w.status.length
      await $.session.attach(desktop)
      await $.session.detach({ ...desktop, reason: 'detach' })
      expect(w.status.slice(texts).every(text => text === undefined)).toBe(true)
      const ui = await $.ui.mount({ plugin: 'cache-tax', surface: 'terminal', component: 'AbovePrompt', props: bandProps })
      expect(await ui.find({ type: 'Text', text: /^\[>\]$/ })).toBeTruthy()
      expect(w.reads).toEqual({ theme: 1, env: 1 })
    })

    // Holds one awaited call open: `wait` is the gate, `holding` resolves once the call is inside it.
    const gate = () => {
      let release = () => {}
      let held = () => {}
      const holding = new Promise<void>(resolve => { held = resolve })
      return { holding, release: () => release(), wait: () => new Promise<void>(resolve => { release = resolve; held() }) }
    }
    const arm = async ($: Parameters<TestBody>[0]) => {
      await $.turn.complete(turn())
      await $.command.run(run('keepwarm', '90m'))
    }
    const band = { plugin: 'cache-tax', component: 'AbovePrompt', props: bandProps } as const

    test('after a reload with a named desktop client attached, the row goes when that client leaves', async ($, on) => {
      mock.clock(on, { now: START })
      const w = world(on, [])
      const named = { surface: 'desktop' as const, clientId: 'desktop:window-1' }
      await $.session.attach(named)
      await $.session.start({ ...session, surface: 'desktop' })
      await arm($)
      expect(w.status.every(text => text === undefined)).toBe(true)
      await $.session.detach({ ...named, reason: 'detach' })
      expect(w.status.at(-1)).toMatch(/^keepwarm 1h30m left/)
    })

    test('after a reload with two desktop clients attached, the row stays until the second leaves', async ($, on) => {
      mock.clock(on, { now: START })
      const w = world(on, [])
      const one = { surface: 'desktop' as const, clientId: 'desktop:window-1' }
      const two = { surface: 'desktop' as const, clientId: 'desktop:window-2' }
      await $.session.attach(one)
      await $.session.attach(two)
      await $.session.start({ ...session, surface: 'desktop' })
      await arm($)
      await $.session.detach({ ...one, reason: 'detach' })
      expect(w.status.every(text => text === undefined)).toBe(true)
      await $.session.detach({ ...two, reason: 'detach' })
      expect(w.status.at(-1)).toMatch(/^keepwarm 1h30m left/)
    })

    test('a phone already drawing gets the row when the desktop app attaches', async ($, on) => {
      mock.clock(on, { now: START })
      world(on, [])
      await $.session.start(session)
      await arm($)
      const phone = await $.ui.mount({ ...band, surface: 'mobile' })
      expect(await phone.find({ type: 'Text', text: /^warm$/ })).toBeFalsy()
      await $.session.attach(desktop)
      expect(await phone.find({ type: 'Text', text: /^warm$/ })).toBeTruthy()
    })

    test('a roster read that returns after a newer one has landed does not undo it', async ($, on) => {
      mock.clock(on, { now: START })
      let hold = false
      const g = gate()
      const w = world(on, [], { surfacesGate: () => { if (!hold) return Promise.resolve(); hold = false; return g.wait() } })
      await $.session.start(session)
      await arm($)
      await $.session.attach(desktop)
      hold = true
      const leaving = $.session.detach({ ...desktop, reason: 'detach' })
      await g.holding
      await $.session.attach(desktop)
      g.release()
      await leaving
      expect(w.status.at(-1)).toBeUndefined()
    })

    // Holds the first call after `arm()` sets it, and lets every other one through.
    const once = () => {
      const g = gate()
      const state = { hold: false }
      return { ...g, arm: () => { state.hold = true }, wait: () => { if (!state.hold) return Promise.resolve(); state.hold = false; return g.wait() } }
    }

    // The row's reads are held while keepwarm or the conversation changes, and the outcome is the one the same change
    // has with no read held: the first test of each change is that baseline.
    describe('a roster or settings read held open while keepwarm or the conversation changes', () => {
      const changes: Record<string, { run: ($: Engine, move: (id: string) => void) => Promise<void>; keepwarm: string; row: boolean; forks: number }> = {
        '/keepwarm off': {
          run: async $ => { await $.command.run(run('keepwarm', 'off')) },
          keepwarm: 'Keepwarm: off (/keepwarm to arm it for 6h00m)', row: false, forks: 0,
        },
        '/clear': {
          run: async ($, move) => {
            await $.session.end({ reason: 'clear', sessionId: 'S1', resume: { id: 'S1' } })
            move('S2')
            await $.classic.SessionStart({ source: 'clear', session_id: 'S2' })
          },
          keepwarm: 'Keepwarm: off (/keepwarm to arm it for 6h00m)', row: false, forks: 0,
        },
        'a resume': {
          run: async ($, move) => {
            await $.session.end({ reason: 'resume', sessionId: 'S1', resume: { id: 'S1' } })
            move('S2')
            await $.classic.SessionStart({ session_id: 'S2', source: 'resume', seconds_since_last_response: 30 * MIN / 1000, context_tokens: 200000 })
          },
          keepwarm: 'Keepwarm: on, 1h30m left · ping in 20m', row: true, forks: 1,
        },
      }
      const reads = { 'no read': null, 'the roster read': 'surfacesGate', 'the theme read': 'themeGate', 'the NO_COLOR read': 'envGate' } as const
      for (const [name, change] of Object.entries(changes)) for (const [label, read] of Object.entries(reads)) {
        test(`${name} with ${label} held as the desktop app attaches`, async ($, on) => {
          const clock = mock.clock(on, { now: START })
          const g = once()
          let sid = 'S1'
          const w = world(on, [warm, warm, warm], { sid: () => sid, store: new Map<string, unknown>(), ...(read ? { [read]: g.wait } : {}) })
          await $.session.start(session)
          await arm($)
          if (read) g.arm()
          const attaching = $.session.attach(desktop)
          if (read) await g.holding
          else await attaching
          await change.run($, id => { sid = id })
          if (read) g.release()
          await attaching
          // Read before anything is drawn: a desktop draw is itself word that the app is here and would turn the row on.
          expect(w.status.at(-1)).toBeUndefined()
          const card = (await $.command.run(run('cache-tax', ''))).text ?? ''
          expect(card.split('\n').find(line => line.startsWith('Keepwarm:'))).toBe(change.keepwarm)
          // A phone draws the row only while the session has one, and its asking turns none on.
          const phone = await $.ui.mount({ ...band, surface: 'mobile' })
          expect(Boolean(await phone.find({ type: 'Text', text: /^warm$/ }))).toBe(change.row)
          await clock.advance(55 * MIN)
          expect(w.forks.length).toBe(change.forks)
        })
      }
    })

    // What is beneath the mod's own row, held on request: the first draw waits on `first`, every later one on `later`.
    // The first draw answers with the text set while it was held, so a drawing that shows that text waited for it.
    const beneath = (on: On) => {
      const first = once()
      const state = { draws: 0, text: '', reached: () => {}, letThrough: () => {} }
      const redrawWaiting = new Promise<void>(resolve => { state.reached = resolve })
      const later = new Promise<void>(resolve => { state.letThrough = resolve })
      on('ui.render', { plugin: 'cache-tax', component: 'AbovePrompt' }, async ($, e) => {
        const isFirst = ++state.draws === 1
        if (isFirst) await first.wait()
        else { state.reached(); await later }
        return $.ui.resolve(e).Text({ children: [isFirst ? state.text : ''] })
      })
      return { first, redrawWaiting, letThrough: () => state.letThrough(), draws: () => state.draws, say: (text: string) => { state.text = text } }
    }

    test('what is beneath the row can be held: the drawing shows what a held first draw answered after its release', async ($, on) => {
      mock.clock(on, { now: START })
      const b = beneath(on)
      world(on, [])
      await $.session.start(session)
      await arm($)
      await $.session.attach(desktop)
      b.first.arm()
      const mounting = $.ui.mount({ ...band, surface: 'desktop' })
      await b.first.holding
      b.say('said while held')
      b.letThrough()
      b.first.release()
      const ui = await mounting
      expect(b.draws()).toBe(1)
      expect(await ui.find({ type: 'Text', text: /^said while held$/ })).toBeTruthy()
      expect((await ui.find({ type: 'Svg' }))?.props.source).toBe(statusIcons.dark.warm.svg)
    })

    test('a desktop draw that waited on what is beneath it does not bring the row back after the app left', async ($, on) => {
      mock.clock(on, { now: START })
      const b = beneath(on)
      const w = world(on, [])
      await $.session.start(session)
      await arm($)
      await $.session.attach(desktop)
      b.first.arm()
      const mounting = $.ui.mount({ ...band, surface: 'desktop' })
      await b.first.holding
      await $.session.detach({ ...desktop, reason: 'detach' })
      const cleared = w.status.filter(text => text === undefined).length
      // The redraw the detach asked for starts only once the held draw has answered, so its arrival beneath is the
      // sign that the held draw's own work is over. It stays held there, so nothing later has run yet.
      expect(b.draws()).toBe(1)
      b.first.release()
      await b.redrawWaiting
      expect(w.status.filter(text => text === undefined).length).toBe(cleared)
      expect(w.status.at(-1)).toMatch(/^keepwarm 1h30m left/)
      // A redraw is a new request from the desktop surface, so once those are let through the row is back.
      b.letThrough()
      const ui = await mounting
      expect((await ui.find({ type: 'Svg' }))?.props.source).toBe(statusIcons.dark.warm.svg)
      expect(w.status.at(-1)).toBeUndefined()
    })

    test('the status entry is written back when the app leaves, returns and leaves again while the row waits on its settings', async ($, on) => {
      const clock = once()
      on('clock.now', async () => { await clock.wait(); return { value: START } })
      on('clock.after', () => new Promise<{ value: void }>(() => {}))
      on('clock.every', () => new Promise<{ value: void }>(() => {}))
      const settings = once()
      const w = world(on, [], { themeGate: settings.wait })
      await $.session.start(session)
      await arm($)
      await $.session.attach(desktop)
      expect(w.status.at(-1)).toBeUndefined()
      clock.arm()
      const leaving = $.session.detach({ ...desktop, reason: 'detach' })
      await clock.holding
      settings.arm()
      await $.session.attach(desktop)
      clock.release()
      await settings.holding
      // The app is wanted again, so the clock that came back writes no status entry.
      expect(w.status.at(-1)).toBeUndefined()
      await $.session.detach({ ...desktop, reason: 'detach' })
      settings.release()
      await leaving
      expect(w.status.at(-1)).toMatch(/^keepwarm 1h30m left/)
      const ui = await $.ui.mount({ ...band, surface: 'mobile' })
      expect(await ui.find({ type: 'Text', text: /^warm$/ })).toBeFalsy()
    })

    test('a settings read that fails after the app left and came back writes the status entry back', async ($, on) => {
      const clock = once()
      on('clock.now', async () => { await clock.wait(); return { value: START } })
      on('clock.after', () => new Promise<{ value: void }>(() => {}))
      on('clock.every', () => new Promise<{ value: void }>(() => {}))
      let fail = false
      const w = world(on, [], { themeFails: () => fail })
      await $.session.start(session)
      await arm($)
      await $.session.attach(desktop)
      expect(w.status.at(-1)).toBeUndefined()
      clock.arm()
      const leaving = $.session.detach({ ...desktop, reason: 'detach' })
      await clock.holding
      await $.session.attach(desktop)
      fail = true
      clock.release()
      await leaving
      expect(w.status.at(-1)).toMatch(/^keepwarm 1h30m left/)
      fail = false
      const ui = await $.ui.mount({ ...band, surface: 'desktop' })
      expect((await ui.find({ type: 'Svg' }))?.props.source).toBe(statusIcons.dark.warm.svg)
      expect(w.status.at(-1)).toBeUndefined()
    })

    test('a settings read that fails leaves the status entry and does not block the row for good', async ($, on) => {
      mock.clock(on, { now: START })
      let fail = true
      const w = world(on, [], { themeFails: () => fail })
      await $.session.start(session)
      await arm($)
      await $.session.attach(desktop)
      expect(w.status.at(-1)).toMatch(/^keepwarm 1h30m left/)
      fail = false
      const ui = await $.ui.mount({ ...band, surface: 'desktop' })
      expect((await ui.find({ type: 'Svg' }))?.props.source).toBe(statusIcons.dark.warm.svg)
      expect(w.status.at(-1)).toBeUndefined()
    })

    describe('the other events of the session namespace, heard by the hook that hears attach and detach', () => {
      // The kit skips a hook beneath that throws and fails the call with `no implementation for <event>`: that is the
      // failure a caller gets from beneath, with or without the mod.
      const failure = (work: Promise<unknown>) => work.then(() => null, (error: unknown) => String(error instanceof Error ? error.message : error))

      test('an unrelated event reaches what is beneath with its argument and comes back with its answer, with no roster read', async ($, on) => {
        mock.clock(on, { now: START })
        const w = world(on, [])
        const seen: unknown[] = []
        on('session.stop', ($, e) => { seen.push(e); return { isTurnRunning: true } })
        on('session.load', ($, e) => { seen.push(e); return { skip: 'held beneath' } })
        await $.session.start(session)
        await arm($)
        const before = { ...w.calls }
        expect(await $.session.stop({ isTurnRunning: false, source: 'user', via: 'client' })).toEqual({ isTurnRunning: true })
        expect(await $.session.load({ id: 'S9' })).toEqual({ skip: 'held beneath' })
        expect(seen).toEqual([{ isTurnRunning: false, source: 'user', via: 'client' }, { id: 'S9' }])
        expect(w.calls).toEqual(before)
        expect(w.reads).toEqual({ theme: 0, env: 0 })
        expect(w.status.at(-1)).toMatch(/^keepwarm 1h30m left/)
      })

      test('an unrelated event that fails beneath fails the same way, with no roster read', async ($, on) => {
        mock.clock(on, { now: START })
        const w = world(on, [])
        on('session.stop', () => { throw new Error('stop failed beneath') })
        await $.session.start(session)
        await arm($)
        const before = { ...w.calls }
        expect(await failure($.session.stop({ isTurnRunning: true }))).toBe('no implementation for session.stop')
        expect(w.calls).toEqual(before)
      })

      // The roster read the mod makes is itself an event of this namespace: one read beneath per join or leave shows
      // the hook does no roster work on hearing it.
      test('an attach and a detach are each handed beneath once and answered from there, with one roster read each', async ($, on) => {
        mock.clock(on, { now: START })
        const w = world(on, [])
        await $.session.start(session)
        await arm($)
        const before = { ...w.calls }
        expect(await $.session.attach(desktop)).toEqual({ clientId: 'desktop:default' })
        expect(w.calls).toEqual({ surfaces: before.surfaces + 1, attach: before.attach + 1, detach: before.detach })
        expect(await $.session.detach({ ...desktop, reason: 'detach' })).toEqual({ clientId: 'desktop:default' })
        expect(w.calls).toEqual({ surfaces: before.surfaces + 2, attach: before.attach + 1, detach: before.detach + 1 })
      })

      test('an attach that fails beneath fails the same way, is not handed on again and reads no roster', async ($, on) => {
        mock.clock(on, { now: START })
        const w = world(on, [], { rosterGate: op => op === 'attach' ? Promise.reject(new Error('attach refused beneath')) : Promise.resolve() })
        await $.session.start(session)
        await arm($)
        const before = { ...w.calls }
        expect(await failure($.session.attach(desktop))).toBe('no implementation for session.attach')
        expect(w.calls).toEqual({ ...before, attach: before.attach + 1 })
        expect(w.status.at(-1)).toMatch(/^keepwarm 1h30m left/)
      })

      test('a detach that fails beneath fails the same way, is not handed on again, reads no roster and leaves the row', async ($, on) => {
        mock.clock(on, { now: START })
        const w = world(on, [], { rosterGate: op => op === 'detach' ? Promise.reject(new Error('detach refused beneath')) : Promise.resolve() })
        await $.session.start(session)
        await arm($)
        await $.session.attach(desktop)
        expect(w.status.at(-1)).toBeUndefined()
        const before = { ...w.calls }
        const writes = w.status.length
        expect(await failure($.session.detach({ ...desktop, reason: 'detach' }))).toBe('no implementation for session.detach')
        expect(w.calls).toEqual({ ...before, detach: before.detach + 1 })
        expect(w.status.length).toBe(writes)
      })

      test('Display status reads no roster at the start, on an attach or on a detach', { options: { display: 'status' } }, async ($, on) => {
        mock.clock(on, { now: START })
        const w = world(on, [])
        await $.session.start({ ...session, surface: 'terminal' })
        await arm($)
        expect(await $.session.attach(desktop)).toEqual({ clientId: 'desktop:default' })
        expect(await $.session.detach({ ...desktop, reason: 'detach' })).toEqual({ clientId: 'desktop:default' })
        expect(w.calls).toEqual({ surfaces: 0, attach: 1, detach: 1 })
        expect(w.status.at(-1)).toMatch(/keepwarm 1h30m left/)
      })
    })

    describe('a roster that cannot be read', () => {
      type Engine$ = Parameters<typeof readSurfaces>[0]
      const engineWith = (session: object) => ({ session }) as unknown as Engine$

      test('a build that lacks the call, a call that throws and a read that rejects all read as no answer', async () => {
        expect(await readSurfaces(engineWith({}))).toBeNull()
        expect(await readSurfaces(engineWith({ surfaces: () => { throw new TypeError('not here') } }))).toBeNull()
        expect(await readSurfaces(engineWith({ surfaces: () => Promise.reject(new Error('roster unavailable')) }))).toBeNull()
        expect(await readSurfaces(engineWith({ surfaces: () => Promise.resolve(['desktop']) }))).toEqual(['desktop'])
      })

      test('a terminal session still starts, registers its commands and draws its row', async ($, on) => {
        mock.clock(on, { now: START })
        const w = world(on, [], { surfacesFail: () => true })
        await $.session.start({ ...session, surface: 'terminal' })
        expect(w.registered).toEqual(['keepwarm', 'cache-tax'])
        await arm($)
        expect(w.status.at(-1)).toBeUndefined()
        const ui = await $.ui.mount({ ...band, surface: 'terminal' })
        expect(await ui.find({ type: 'Text', text: /^\[>\]$/ })).toBeTruthy()
        expect(await ui.find({ type: 'Text', text: /^warm$/ })).toBeTruthy()
        expect(w.reads).toEqual({ theme: 1, env: 1 })
      })

      test('a session with no surface starts on the status entry, and the first desktop draw brings the row', async ($, on) => {
        mock.clock(on, { now: START })
        const w = world(on, [], { surfacesFail: () => true })
        await $.session.start(session)
        expect(w.registered).toEqual(['keepwarm', 'cache-tax'])
        await arm($)
        expect(w.status.at(-1)).toMatch(/^keepwarm 1h30m left/)
        await $.session.attach(desktop)
        expect(w.status.at(-1)).toMatch(/^keepwarm 1h30m left/)
        const ui = await $.ui.mount({ ...band, surface: 'desktop' })
        expect((await ui.find({ type: 'Svg' }))?.props.source).toBe(statusIcons.dark.warm.svg)
        expect(w.status.at(-1)).toBeUndefined()
      })

      test('a later read that fails leaves the row as it was last seen', async ($, on) => {
        mock.clock(on, { now: START })
        let fail = false
        const w = world(on, [], { surfacesFail: () => fail })
        await $.session.start(session)
        await arm($)
        await $.session.attach(desktop)
        expect(w.status.at(-1)).toBeUndefined()
        const writes = w.status.length
        fail = true
        await $.session.detach({ ...desktop, reason: 'detach' })
        expect(w.status.length).toBe(writes)
        const ui = await $.ui.mount({ ...band, surface: 'desktop' })
        expect((await ui.find({ type: 'Svg' }))?.props.source).toBe(statusIcons.dark.warm.svg)
      })

      test('a read that fails late does not undo an attach that landed while it was out', async ($, on) => {
        mock.clock(on, { now: START })
        const g = once()
        let fail = false
        // Only the held read fails: the one after it is let through and answers.
        const w = world(on, [], { surfacesGate: g.wait, surfacesFail: () => { const failing = fail; fail = false; return failing } })
        await $.session.start(session)
        await arm($)
        await $.session.attach(desktop)
        g.arm()
        const leaving = $.session.detach({ ...desktop, reason: 'detach' })
        await g.holding
        await $.session.attach(desktop)
        const writes = w.status.length
        fail = true
        g.release()
        await leaving
        expect(w.status.length).toBe(writes)
        expect(w.status.at(-1)).toBeUndefined()
      })

      test('a start held beneath whose read then fails does not undo an attach that landed while it waited', async ($, on) => {
        mock.clock(on, { now: START })
        const g = gate()
        let fail = false
        const w = world(on, [], { startGate: g.wait, surfacesFail: () => fail })
        const starting = $.session.start(session)
        await g.holding
        await $.session.attach(desktop)
        fail = true
        g.release()
        await starting
        await arm($)
        // No draw has been asked for, so nothing but the attach can have turned the row on.
        expect(w.status.at(-1)).toBeUndefined()
        expect(w.status.some(text => typeof text === 'string')).toBe(false)
      })

      test('a start held beneath whose read then fails does not undo a detach that landed while it waited', async ($, on) => {
        mock.clock(on, { now: START })
        const g = gate()
        let fail = false
        const w = world(on, [], { startGate: g.wait, surfacesFail: () => fail })
        const starting = $.session.start({ ...session, surface: 'desktop' })
        await g.holding
        await $.session.detach({ ...desktop, reason: 'detach' })
        fail = true
        g.release()
        await starting
        await arm($)
        // The session started on the desktop app, which has left: the start surface is the older word.
        expect(w.status.at(-1)).toMatch(/^keepwarm 1h30m left/)
        expect(w.reads).toEqual({ theme: 0, env: 0 })
      })

      test('a start whose read fails late does not undo a desktop draw that came while it was out', async ($, on) => {
        mock.clock(on, { now: START })
        const g = once()
        const w = world(on, [], { surfacesGate: g.wait, surfacesFail: () => true })
        g.arm()
        const starting = $.session.start(session)
        await g.holding
        await $.ui.mount({ ...band, surface: 'desktop' })
        g.release()
        await starting
        await arm($)
        expect(w.status.at(-1)).toBeUndefined()
        const ui = await $.ui.mount({ ...band, surface: 'desktop' })
        expect((await ui.find({ type: 'Svg' }))?.props.source).toBe(statusIcons.dark.warm.svg)
      })
    })

    test('an empty roster read that returns after a desktop draw does not take the row away', async ($, on) => {
      mock.clock(on, { now: START })
      const g = once()
      const w = world(on, [], { surfacesGate: g.wait })
      await $.session.start(session)
      await arm($)
      g.arm()
      const joining = $.session.attach({ surface: 'mobile', clientId: 'mobile:default' })
      await g.holding
      const ui = await $.ui.mount({ ...band, surface: 'desktop' })
      g.release()
      await joining
      expect((await ui.find({ type: 'Svg' }))?.props.source).toBe(statusIcons.dark.warm.svg)
      expect(w.status.at(-1)).toBeUndefined()
    })

    test('a desktop draw that turns the row on redraws a phone that was showing nothing', async ($, on) => {
      mock.clock(on, { now: START })
      world(on, [])
      await $.session.start(session)
      await arm($)
      const phone = await $.ui.mount({ ...band, surface: 'mobile' })
      expect(await phone.find({ type: 'Text', text: /^warm$/ })).toBeFalsy()
      await $.ui.mount({ ...band, surface: 'desktop' })
      expect(await phone.find({ type: 'Text', text: /^warm$/ })).toBeTruthy()
    })

    test('a draw while NO_COLOR is still being read draws no row, then draws it in the newest theme', async ($, on) => {
      mock.clock(on, { now: START })
      const g = once()
      const w = world(on, [], { envGate: g.wait, noColor: true })
      await $.session.start(session)
      await arm($)
      g.arm()
      const attaching = $.session.attach(desktop)
      await g.holding
      const ui = await $.ui.mount({ ...band, surface: 'desktop' })
      expect(await ui.find({ type: 'Svg' })).toBeFalsy()
      expect(await ui.find({ type: 'Text', text: /^warm$/ })).toBeFalsy()
      g.release()
      await attaching
      expect(await ui.find({ type: 'Svg' })).toBeFalsy()
      expect((await ui.find({ type: 'Text', text: /^warm$/ }))?.props.color).toBeUndefined()
      expect(w.reads).toEqual({ theme: 1, env: 1 })
    })

    test('a theme read that returns after a theme change does not write over it', async ($, on) => {
      mock.clock(on, { now: START })
      const g = once()
      world(on, [], { themeGate: g.wait })
      await $.session.start(session)
      await arm($)
      g.arm()
      const attaching = $.session.attach(desktop)
      await g.holding
      await $.config.set(themeChange('light'))
      g.release()
      await attaching
      const ui = await $.ui.mount({ ...band, surface: 'desktop' })
      expect((await ui.find({ type: 'Svg' }))?.props.source).toBe(statusIcons.light.warm.svg)
    })

    test('a roster that already names the desktop app at a fresh load gives the row with no attach event', async ($, on) => {
      mock.clock(on, { now: START })
      const w = world(on, [], { roster: [['desktop:window-1', 'desktop']] })
      await $.session.start(session)
      await arm($)
      expect(w.status.every(text => text === undefined)).toBe(true)
      expect(w.reads).toEqual({ theme: 1, env: 1 })
    })

    test('a phone whose draw waits on the clock gets no row once the desktop app has left', async ($, on) => {
      let hold = false
      const g = gate()
      on('clock.now', async () => { if (hold) { hold = false; await g.wait() } return { value: START } })
      on('clock.after', () => new Promise<{ value: void }>(() => {}))
      on('clock.every', () => new Promise<{ value: void }>(() => {}))
      world(on, [])
      await $.session.start(session)
      await arm($)
      await $.session.attach(desktop)
      await $.session.attach({ surface: 'mobile', clientId: 'mobile:default' })
      hold = true
      const mounting = $.ui.mount({ ...band, surface: 'mobile' })
      await g.holding
      await $.session.detach({ ...desktop, reason: 'detach' })
      g.release()
      const phone = await mounting
      expect(await phone.find({ type: 'Text', text: /^warm$/ })).toBeFalsy()
    })

    test('a detach that finishes after the same client attached again leaves the row on', async ($, on) => {
      mock.clock(on, { now: START })
      const g = gate()
      const w = world(on, [], { rosterGate: op => op === 'detach' ? g.wait() : Promise.resolve() })
      await $.session.start(session)
      await arm($)
      await $.session.attach(desktop)
      const leaving = $.session.detach({ ...desktop, reason: 'detach' })
      await g.holding
      await $.session.attach(desktop)
      g.release()
      await leaving
      expect(w.status.at(-1)).toBeUndefined()
      const ui = await $.ui.mount({ ...band, surface: 'desktop' })
      expect((await ui.find({ type: 'Svg' }))?.props.source).toBe(statusIcons.dark.warm.svg)
    })

    test('a client that detaches before its attach has finished leaves no row behind', async ($, on) => {
      mock.clock(on, { now: START })
      const g = gate()
      const w = world(on, [], { rosterGate: op => op === 'attach' ? g.wait() : Promise.resolve() })
      await $.session.start(session)
      await arm($)
      const attaching = $.session.attach(desktop)
      await g.holding
      await $.session.detach({ ...desktop, reason: 'detach' })
      g.release()
      await attaching
      expect(w.status.at(-1)).toMatch(/^keepwarm 1h30m left/)
    })

    test('a client that attaches while the session start waits keeps its row', async ($, on) => {
      mock.clock(on, { now: START })
      const g = gate()
      const w = world(on, [], { startGate: g.wait })
      const starting = $.session.start(session)
      await g.holding
      await $.session.attach(desktop)
      g.release()
      await starting
      await arm($)
      expect(w.status.every(text => text === undefined)).toBe(true)
      const ui = await $.ui.mount({ ...band, surface: 'desktop' })
      expect((await ui.find({ type: 'Svg' }))?.props.source).toBe(statusIcons.dark.warm.svg)
    })

    test('a session that starts on the desktop surface gives the row up when that client detaches', async ($, on) => {
      mock.clock(on, { now: START })
      const w = world(on, [])
      await $.session.start({ ...session, surface: 'desktop' })
      await arm($)
      expect(w.status.at(-1)).toBeUndefined()
      await $.session.detach({ ...desktop, reason: 'detach' })
      expect(w.status.at(-1)).toMatch(/^keepwarm 1h30m left/)
    })

    test('a phone that drew the row beside the desktop app loses it when the desktop app leaves', async ($, on) => {
      mock.clock(on, { now: START })
      const w = world(on, [])
      await $.session.start(session)
      await arm($)
      await $.session.attach(desktop)
      await $.session.attach({ surface: 'mobile', clientId: 'mobile:default' })
      const phone = await $.ui.mount({ ...band, surface: 'mobile' })
      expect(await phone.find({ type: 'Text', text: /^warm$/ })).toBeTruthy()
      await $.session.detach({ ...desktop, reason: 'detach' })
      expect(await phone.find({ type: 'Text', text: /^warm$/ })).toBeFalsy()
      expect(w.status.at(-1)).toMatch(/^keepwarm 1h30m left/)
    })

    test('a theme change that lands while NO_COLOR is read is the theme the row is drawn in', async ($, on) => {
      mock.clock(on, { now: START })
      const g = gate()
      world(on, [], { envGate: g.wait })
      await $.session.start(session)
      await arm($)
      const attaching = $.session.attach(desktop)
      await g.holding
      await $.config.set(themeChange('light'))
      g.release()
      await attaching
      const ui = await $.ui.mount({ ...band, surface: 'desktop' })
      expect((await ui.find({ type: 'Svg' }))?.props.source).toBe(statusIcons.light.warm.svg)
    })
  })

  for (const surface of ['terminal', 'desktop'] as const) {
    test(`${surface}: a denied theme change preserves the existing cold color`, async ($, on) => {
      const clock = mock.clock(on, { now: START })
      world(on, [nothing], { denyTheme: true })
      await $.session.start({ ...session, surface, isInteractive: true })
      await $.turn.complete(turn())
      await $.command.run(run('keepwarm', '90m'))
      const ui = await $.ui.mount({ plugin: 'cache-tax', surface, component: 'AbovePrompt', props: bandProps })
      await clock.advance(HOUR)
      expect((await $.config.set(themeChange('light'))).deny).toBe('theme locked')
      await clock.advance(MIN)
      if (surface === 'terminal') expect((await ui.find({ type: 'Text', text: /^\[>\]$/ }))?.props.color).toBe('#d97757')
      else expect((await ui.find({ type: 'Svg' }))?.props.source).toBe(statusIcons.dark.cold.svg)
      expect((await ui.find({ type: 'Text', text: /^cold$/ }))?.props.color).toBe('#d97757')
    })

    test(`${surface}: the written theme wins over the requested value`, async ($, on) => {
      const clock = mock.clock(on, { now: START })
      world(on, [nothing], { writtenTheme: 'light' })
      await $.session.start({ ...session, surface, isInteractive: true })
      await $.turn.complete(turn())
      await $.command.run(run('keepwarm', '90m'))
      const ui = await $.ui.mount({ plugin: 'cache-tax', surface, component: 'AbovePrompt', props: bandProps })
      await clock.advance(HOUR)
      await $.config.set(themeChange('dark'))
      if (surface === 'terminal') expect((await ui.find({ type: 'Text', text: /^\[>\]$/ }))?.props.color).toBe('#c15f3c')
      else expect((await ui.find({ type: 'Svg' }))?.props.source).toBe(statusIcons.light.cold.svg)
      expect((await ui.find({ type: 'Text', text: /^cold$/ }))?.props.color).toBe('#c15f3c')
    })
  }

  for (const surface of ['terminal', 'desktop'] as const) {
    test(`${surface}: icon follows state and theme without terminal images`, async ($, on) => {
      const clock = mock.clock(on, { now: 10 * HOUR })
      const theme = { value: 'dark' }
      const w = world(on, [nothing], { theme })
      await $.session.start({ ...session, surface, isInteractive: true })
      await $.command.run(run('keepwarm', '3h'))
      const ui = await $.ui.mount({ plugin: 'cache-tax', surface, component: 'AbovePrompt', props: bandProps })
      const icon = () => ui.find(surface === 'terminal' ? { type: 'Text', text: /^\[>\]$/ } : { type: 'Svg' })
      const check = async (state: 'neutral' | 'warm' | 'cold', light: boolean) => {
        expect(await ui.find({ type: 'Image' })).toBe(undefined)
        if (surface === 'terminal') {
          expect(await ui.find({ type: 'Svg' })).toBe(undefined)
          expect((await icon())?.props.bold).toBe(true)
          expect((await icon())?.props.color).toBe(state === 'warm' ? 'success' : state === 'cold' ? (light ? '#c15f3c' : '#d97757') : undefined)
        } else {
          expect((await icon())?.props.source).toBe(statusIcons[light ? 'light' : 'dark'][state].svg)
          expect((await icon())?.props.alt).toBe('Cache Tax')
        }
      }
      await check('neutral', false)
      await $.turn.complete(turn())
      await check('warm', false)
      await clock.advance(HOUR)
      await check('cold', false)
      await $.config.set(themeChange('light'))
      await check('cold', true)
      expect((await ui.find({ type: 'Text', text: /^cold$/ }))?.props.color).toBe('#c15f3c')
      expect(w.forks.length).toBe(1)
      await $.command.run(run('keepwarm', 'off'))
      expect(await icon()).toBe(undefined)
    })

    test(`${surface}: NO_COLOR uses a bold text icon and uncolored state`, async ($, on) => {
      mock.clock(on, { now: START })
      world(on, [], { noColor: true })
      await $.session.start({ ...session, surface, isInteractive: true })
      await $.turn.complete(turn())
      await $.command.run(run('keepwarm', '90m'))
      const ui = await $.ui.mount({ plugin: 'cache-tax', surface, component: 'AbovePrompt', props: bandProps })
      expect(await ui.find({ type: 'Image' })).toBe(undefined)
      expect(await ui.find({ type: 'Svg' })).toBe(undefined)
      expect((await ui.find({ type: 'Text', text: /^\[>\]$/ }))?.props.bold).toBe(true)
      expect((await ui.find({ type: 'Text', text: /^warm$/ }))?.props.color).toBe(undefined)
    })
  }

  for (const surface of ['terminal', 'desktop'] as const) {
    test(`${surface}: unknown, warm, cold and warm again agree with the card`, async ($, on) => {
      const clock = mock.clock(on, { now: 10 * HOUR })
      const w = world(on, [nothing], { bandText: 'other mod' })
      await $.session.start({ ...session, surface, isInteractive: true })
      const ui = await $.ui.mount({ plugin: 'cache-tax', surface, component: 'AbovePrompt', props: bandProps })
      expect(await ui.find({ text: 'cache-tax' })).toBe(undefined)
      await $.command.run(run('keepwarm', '3h'))
      expect((await ui.find({ type: 'Text', text: /^(warm|cold|unknown|stopped)$/ }))?.props.color).toBe(undefined)
      expect((await ui.find({ type: 'Text', text: 'cache-tax' }))?.text).toMatch(/unknown.*waiting for the first turn/)
      await $.turn.complete(turn())
      expect((await ui.find({ type: 'Text', text: /^(warm|cold|unknown|stopped)$/ }))?.props.color).toBe('success')
      expect((await ui.find({ type: 'Text', text: 'cache-tax' }))?.text).toMatch(/warm.*ping in 50m/)
      await clock.advance(HOUR)
      expect((await ui.find({ type: 'Text', text: /^(warm|cold|unknown|stopped)$/ }))?.props.color).toBe('#d97757')
      expect((await ui.find({ type: 'Text', text: 'cache-tax' }))?.text).toMatch(/cold.*cold now/)
      expect((await $.command.run(run('cache-tax', ''))).text).toMatch(/State: COLD/)
      expect(w.forks.length).toBe(1)
      expect((await ui.find({ text: /^other mod$/ }))?.text).toBe('other mod')
      await $.turn.complete(turn())
      expect((await ui.find({ type: 'Text', text: /^(warm|cold|unknown|stopped)$/ }))?.props.color).toBe('success')
      expect((await $.command.run(run('cache-tax', ''))).text).toMatch(/State: warm/)
      expect(w.status.filter(Boolean)).toEqual([])
      await $.command.run(run('keepwarm', 'off'))
      expect(await ui.find({ text: 'cache-tax' })).toBe(undefined)
      expect(w.forks.length).toBe(1)
    })
  }

  test('cold resume, compaction and clear reset the row without a ping', async ($, on) => {
    const clock = mock.clock(on, { now: 10 * HOUR })
    const w = world(on, [], { store: new Map([['deadline:S1', 13 * HOUR]]) })
    await $.session.start({ ...session, surface: 'terminal', isInteractive: true })
    const ui = await $.ui.mount({ plugin: 'cache-tax', surface: 'terminal', component: 'AbovePrompt', props: bandProps })
    await $.classic.SessionStart({ session_id: 'S1', source: 'resume', seconds_since_last_response: 7200, context_tokens: 200000, prompt_cache_likely_expired: true })
    expect((await ui.find({ type: 'Text', text: /^(warm|cold|unknown|stopped)$/ }))?.props.color).toBe('#d97757')
    await $.session.compact({ trigger: 'manual', messages: [{ role: 'user', text: 'summary', toolUses: [] }] })
    expect((await ui.find({ type: 'Text', text: /^(warm|cold|unknown|stopped)$/ }))?.props.color).toBe(undefined)
    expect((await ui.find({ type: 'Text', text: 'cache-tax' }))?.text).toMatch(/unknown.*after compaction/)
    await clock.advance(HOUR)
    expect(w.forks.length).toBe(0)
    await $.turn.complete(turn())
    expect((await ui.find({ type: 'Text', text: /^(warm|cold|unknown|stopped)$/ }))?.props.color).toBe('success')
    await $.classic.SessionStart({ source: 'clear' })
    expect(await ui.find({ text: 'cache-tax' })).toBe(undefined)
    await clock.advance(HOUR)
    expect(w.forks.length).toBe(0)
  })

  test('window expiry removes the row and surveys retain their band', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const w = world(on, [], { bandText: 'survey' })
    await $.session.start({ ...session, surface: 'terminal', isInteractive: true })
    await $.turn.complete(turn())
    await $.command.run(run('keepwarm', '10m'))
    const ui = await $.ui.mount({ plugin: 'cache-tax', surface: 'terminal', component: 'AbovePrompt', props: bandProps })
    const survey = await $.ui.mount({ plugin: 'cache-tax', surface: 'terminal', component: 'AbovePrompt', props: { ...bandProps, hasSurvey: true } })
    expect(await survey.find({ text: 'cache-tax' })).toBe(undefined)
    expect((await survey.find({ text: 'survey' }))?.text).toBe('survey')
    await clock.advance(10 * MIN)
    expect(await ui.find({ text: 'cache-tax' })).toBe(undefined)
    expect(w.forks.length).toBe(0)
  })

  test('a warm resume restores green and ignores subagent cache activity', async ($, on) => {
    const clock = mock.clock(on, { now: 10 * HOUR })
    const w = world(on, [nothing], { store: new Map<string, unknown>([['deadline:S1', 13 * HOUR]]) })
    await $.session.start({ ...session, surface: 'terminal', isInteractive: true })
    await $.classic.SessionStart({ session_id: 'S1', source: 'resume', seconds_since_last_response: 30 * 60, context_tokens: 200000 })
    const ui = await $.ui.mount({ plugin: 'cache-tax', surface: 'terminal', component: 'AbovePrompt', props: bandProps })
    expect((await ui.find({ type: 'Text', text: /^(warm|cold|unknown|stopped)$/ }))?.props.color).toBe('success')
    await $.turn.complete(turn({ agentId: 'worker' }))
    await $.session.compact({ trigger: 'manual', agentId: 'worker', messages: [{ role: 'user', text: 'summary', toolUses: [] }] })
    await clock.advance(30 * MIN)
    expect((await ui.find({ type: 'Text', text: /^(warm|cold|unknown|stopped)$/ }))?.props.color).toBe('#d97757')
    expect(w.forks.length).toBe(1)
  })

  for (const surface of ['vscode', 'mobile', null] as const) {
    test(`${surface ?? 'headless'} keeps the plain status fallback`, async ($, on) => {
      mock.clock(on, { now: START })
      const w = world(on, [])
      await $.session.start({ ...session, surface })
      await $.turn.complete(turn())
      await $.command.run(run('keepwarm', '90m'))
      expect(w.status.at(-1)).toBe('keepwarm 1h30m left · ping in 50m · 201k tokens · 1h rewrite up to $4.01')
      expect(w.status.at(-1)).not.toMatch(/\x1b/)
      expect(w.forks.length).toBe(0)
    })
  }

  test('a warm ping keeps the green row and a cold read stops it neutrally', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const w = world(on, [warm, { read: 0, write: 200000 }])
    await $.session.start({ ...session, surface: 'terminal', isInteractive: true })
    await $.turn.complete(turn())
    await $.command.run(run('keepwarm', '3h'))
    const ui = await $.ui.mount({ plugin: 'cache-tax', surface: 'terminal', component: 'AbovePrompt', props: bandProps })
    await clock.advance(50 * MIN)
    expect((await ui.find({ type: 'Text', text: /^(warm|cold|unknown|stopped)$/ }))?.props.color).toBe('success')
    expect((await ui.find({ type: 'Text', text: 'cache-tax' }))?.text).toMatch(/last ping read 200k/)
    await clock.advance(50 * MIN)
    expect((await ui.find({ type: 'Text', text: /^(warm|cold|unknown|stopped)$/ }))?.props.color).toBe(undefined)
    expect((await ui.find({ type: 'Text', text: 'cache-tax' }))?.text).toMatch(/stopped.*cache was already gone/)
    await clock.advance(HOUR)
    expect(w.forks.length).toBe(2)
  })

  for (const failure of [
    { isAnswered: false, reason: 'api-error', status: 400, error: 'invalid_request', usage: noTokens },
    { isAnswered: false, reason: 'empty-reply', usage: usage() },
    { isAnswered: false, reason: 'aborted', usage: usage() },
  ] satisfies ModelForkResult[]) {
    test(`structured fork failure ${failure.reason} stops without retrying`, async ($, on) => {
      const clock = mock.clock(on, { now: START })
      const w = world(on, [failure])
      await $.session.start({ ...session, surface: 'terminal', isInteractive: true })
      await $.turn.complete(turn())
      await $.command.run(run('keepwarm', '3h every 1m'))
      const ui = await $.ui.mount({ plugin: 'cache-tax', surface: 'terminal', component: 'AbovePrompt', props: bandProps })
      await clock.advance(MIN)
      expect((await ui.find({ type: 'Text', text: /^(warm|cold|unknown|stopped)$/ }))?.props.color).toBe(undefined)
      expect((await ui.find({ type: 'Text', text: 'cache-tax' }))?.text).toMatch(/stopped/)
      await clock.advance(2 * HOUR)
      expect(w.forks.length).toBe(1)
    })
  }
})

describe('parse and format', () => {
  test('durations', async () => {
    expect(parseDuration('6h')).toBe(6 * HOUR)
    expect(parseDuration('90m')).toBe(90 * MIN)
    expect(parseDuration('2h30m')).toBe(150 * MIN)
    expect(parseDuration('soon')).toBe(null)
    expect(fmtDuration(150 * MIN)).toBe('2h30m')
    expect(fmtDuration(7 * MIN)).toBe('7m')
    expect(fmtDuration((15 * 24 + 9) * 60 * MIN)).toBe('15d 9h')
  })
})

describe('guard', () => {
  test('refuses a cold send once with the price, then lets the resend through', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const w = world(on, [])
    await $.session.start(session)
    await $.turn.complete(turn())
    await clock.advance(3 * HOUR)
    const first = await $.prompt.submit(prompt('hi'))
    expect(first.drop).toMatch(/cache-tax: the prompt cache went cold 2h00m ago\. Sending this re-writes up to 200,502 tokens at \$20\/MTok = \$4\.01/)
    expect(w.entered).toEqual([])
    const second = await $.prompt.submit(prompt('hi'))
    expect(second.drop).toBe(undefined)
    expect(w.entered).toEqual(['hi'])
  })

  test('a resend from a new process, as claude -p starts per turn, goes through', async ($, on) => {
    mock.clock(on, { now: 10 * HOUR })
    // The refused send's process stored its ack; this one rebuilds the last request time a second later.
    const store = new Map<string, unknown>([['acked:S1', 8 * HOUR + 1000]])
    const w = world(on, [], { store })
    await $.session.start({ ...session, isInteractive: false })
    await $.classic.SessionStart({ session_id: 'S1', source: 'resume', seconds_since_last_response: 7200, context_tokens: 200000, prompt_cache_likely_expired: true })
    const resend = await $.prompt.submit(prompt('hi'))
    expect(resend.drop).toBe(undefined)
    expect(w.entered).toEqual(['hi'])
    expect(store.has('acked:S1')).toBe(false)
    expect(w.logs).toEqual([expect.stringMatching(/^the prompt cache went cold 1h00m ago\. .* Sending it, since it was refused once\.$/)])
  })

  test('a refusal is stored for the next process', async ($, on) => {
    mock.clock(on, { now: 10 * HOUR })
    const store = new Map<string, unknown>()
    world(on, [], { store })
    await $.session.start(session)
    await $.classic.SessionStart({ session_id: 'S1', source: 'resume', seconds_since_last_response: 7200, context_tokens: 200000, prompt_cache_likely_expired: true })
    const first = await $.prompt.submit(prompt('hi'))
    expect(first.drop).toMatch(/cache-tax: the prompt cache went cold/)
    expect(store.get('acked:S1')).toBe(8 * HOUR)
  })

  test('a refusal after a long response stores when that response ended, which a resumed process rebuilds', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const store = new Map<string, unknown>()
    world(on, [], { store })
    await $.session.start(session)
    for await (const c of $.turn.step({ turnId: 'long', index: 0, model: 'claude-fable-5-1', messageCount: 3 })) void c
    await clock.advance(2 * MIN)
    await $.turn.complete(turn({ turnId: 'long', durationMs: 2 * MIN }))
    await clock.advance(3 * HOUR)
    expect((await $.prompt.submit(prompt('hi'))).drop).toMatch(/cache-tax: the prompt cache went cold/)
    const now = START + 2 * MIN + 3 * HOUR
    // claude -p's next process: seconds_since_last_response counts from the response's end, not the request's start.
    expect(store.get('acked:S1')).toBe(now - 3 * 3600 * 1000)
  })

  test('an API error without a response preserves the stored refusal identity', async ($, on) => {
    const clock = mock.clock(on, { now: 10 * HOUR })
    const store = new Map<string, unknown>()
    const w = world(on, [], { store })
    await $.session.start(session)
    await $.classic.SessionStart({ session_id: 'S1', source: 'resume', seconds_since_last_response: 7200, context_tokens: 200000 })
    for await (const c of $.turn.step({ turnId: 'failed', index: 0, model: 'claude-fable-5-1', messageCount: 3 })) void c
    await clock.advance(2 * MIN)
    await $.turn.complete(turn({ turnId: 'failed', reason: 'error', isAborted: false, durationMs: 2 * MIN, usage: undefined }))
    await clock.advance(2 * HOUR)
    expect((await $.prompt.submit(prompt('hi'))).drop).toMatch(/^cache-tax:/)
    expect(store.get('acked:S1')).toBe(8 * HOUR)
    await $.classic.SessionStart({ session_id: 'S1', source: 'resume', seconds_since_last_response: 4 * 3600 + 120, context_tokens: 200000 })
    expect((await $.prompt.submit(prompt('hi'))).drop).toBe(undefined)
    expect(w.entered).toEqual(['hi'])
    expect(store.has('acked:S1')).toBe(false)
  })

  test('/clear forgets the stored refusal', async ($, on) => {
    mock.clock(on, { now: 10 * HOUR })
    const store = new Map<string, unknown>()
    world(on, [], { store })
    await $.session.start(session)
    await $.classic.SessionStart({ session_id: 'S1', source: 'resume', seconds_since_last_response: 7200, context_tokens: 200000, prompt_cache_likely_expired: true })
    await $.prompt.submit(prompt('hi'))
    expect(store.has('acked:S1')).toBe(true)
    await $.session.end({ reason: 'clear', sessionId: 'S1', resume: { id: 'S1' } })
    expect(store.has('acked:S1')).toBe(false)
  })

  test('lets slash commands, warm sends and small contexts through', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const w = world(on, [])
    await $.session.start(session)
    await $.turn.complete(turn())
    await clock.advance(30 * MIN)
    await $.prompt.submit(prompt('warm one'))
    await clock.advance(3 * HOUR)
    await $.prompt.submit(prompt('/clear'))
    await $.turn.complete(turn({ usage: usage({ cache_read_input_tokens: 20000 }) }))
    await clock.advance(3 * HOUR)
    await $.prompt.submit(prompt('small one'))
    expect(w.entered).toEqual(['warm one', '/clear', 'small one'])
  })

  test('warn mode shows the price and sends', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const w = world(on, [])
    await $.session.start(session)
    const r = await $.command.run(run('cache-tax', 'guard warn'))
    expect(r.text).toMatch(/guard set to warn/)
    await $.turn.complete(turn())
    await clock.advance(3 * HOUR)
    await $.prompt.submit(prompt('hi'))
    expect(w.entered).toEqual(['hi'])
    expect(w.logs.at(-1)).toMatch(/Sending anyway/)
  })

  test('with a dollar floor, a cheaper cold send goes through with its price and is scored', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const store = new Map<string, unknown>()
    const w = world(on, [warm, warm, warm, warm], { store })
    await $.session.start(session)
    const r = await $.command.run(run('cache-tax', 'guard refuse 5'))
    expect(r.text).toMatch(/guard set to ask at \$5\.00 or more/)
    expect(store.get('guard')).toBe(5)
    expect((await $.command.run(run('cache-tax', ''))).text).toMatch(/Guard: ask first at \$5\.00 or more/)
    await $.turn.complete(turn())
    await clock.advance(3 * HOUR)
    expect((await $.prompt.submit(prompt('hi'))).drop).toBe(undefined)
    expect(w.entered).toEqual(['hi'])
    expect(w.logs.at(-1)).toMatch(/= \$4\.01.* Sending anyway, since it is under your \$5\.00 floor/)
    await $.turn.complete(turn({ usage: usage({ cache_read_input_tokens: 0, cache_creation_input_tokens: 2000 }) }))
    expect(w.logs.at(-1)).toMatch(/cold write of 2k tokens paid/)
  })

  for (const [tokens, usd] of [[250000, '5.00'], [300000, '6.00']] as const) {
    test(`with a $5 floor, a $${usd} cold send is refused once, then the resend goes through`, async ($, on) => {
      const clock = mock.clock(on, { now: START })
      const w = world(on, [], { live: { tokens } })
      await $.session.start(session)
      await $.command.run(run('cache-tax', 'guard refuse 5'))
      await $.turn.complete(turn())
      await clock.advance(3 * HOUR)
      expect((await $.prompt.submit(prompt('hi'))).drop).toMatch(`= $${usd}`)
      expect(w.entered).toEqual([])
      expect((await $.prompt.submit(prompt('hi'))).drop).toBe(undefined)
      expect(w.entered).toEqual(['hi'])
    })
  }

  test('with a dollar floor, a model with no price row is still refused', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const w = world(on, [], { model: 'some-new-model' })
    await $.session.start(session)
    await $.command.run(run('cache-tax', 'guard refuse 5'))
    await $.turn.complete(turn({ usage: usage({ model: 'some-new-model' }) }))
    await clock.advance(3 * HOUR)
    expect((await $.prompt.submit(prompt('hi'))).drop).toMatch(/= n\/a/)
    expect(w.entered).toEqual([])
  })

  for (const [before, after, refused] of [['claude-haiku-5-5', 'claude-fable-5-1', true], ['claude-fable-5-1', 'claude-haiku-5-5', false]] as const) {
    test(`with a dollar floor, a switch from ${before} to ${after} is priced at the model now selected`, async ($, on) => {
      const clock = mock.clock(on, { now: START })
      let model: string = before
      const w = world(on, [], { model: () => model })
      await $.session.start(session)
      await $.command.run(run('cache-tax', 'guard refuse 1'))
      await $.turn.complete(turn({ usage: usage({ model: before }) }))
      model = after
      await clock.advance(3 * HOUR)
      const r = await $.prompt.submit(prompt('hi'))
      if (refused) {
        expect(r.drop).toMatch(/= \$4\.01/)
        expect(w.entered).toEqual([])
      } else {
        expect(r.drop).toBe(undefined)
        expect(w.logs.at(-1)).toMatch(/Sending anyway, since it is under your \$1\.00 floor/)
      }
    })
  }

  test('the dollar floor is restored from the store, and plain refuse or warn replaces it', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const store = new Map<string, unknown>([['guard', 5]])
    const w = world(on, [], { store })
    await $.session.start(session)
    await $.turn.complete(turn())
    await clock.advance(3 * HOUR)
    expect((await $.prompt.submit(prompt('hi'))).drop).toBe(undefined)
    for (const bad of ['refuse 0', 'refuse -1', 'refuse five', 'warn 5', 'refuse 5 0']) {
      expect((await $.command.run(run('cache-tax', `guard ${bad}`))).text).toMatch(/takes default, warn, refuse, refuse with a dollar floor such as refuse 5, limits, or test/)
    }
    expect(store.get('guard')).toBe(5)
    await $.command.run(run('cache-tax', 'guard refuse'))
    expect(store.get('guard')).toBe('refuse')
    await clock.advance(3 * HOUR)
    expect((await $.prompt.submit(prompt('again'))).drop).toMatch(/^cache-tax:/)
    expect(w.entered).toEqual(['hi'])
  })

  test('a paid cold write is scored and arms keepwarm for three hours', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const w = world(on, [warm, warm, warm, warm])
    await $.session.start(session)
    await $.turn.complete(turn())
    await clock.advance(3 * HOUR)
    await $.prompt.submit(prompt('hi'))
    await $.prompt.submit(prompt('hi'))
    await $.turn.complete(turn({ usage: usage({ cache_read_input_tokens: 0, cache_creation_input_tokens: 200502 }) }))
    expect(w.logs.at(-1)).toMatch(/cold write of 201k tokens paid \(\$4\.01\)\. Keepwarm armed for up to 3h00m/)
    expect(w.status.at(-1)).toMatch(/^keepwarm 3h00m left · ping in 50m/)
    await clock.advance(50 * MIN)
    expect(w.forks.length).toBe(1)
    const card = await $.command.run(run('cache-tax', 'status'))
    expect(card.text).toMatch(/Session: 1 cold write paid, \$4\.01/)
    expect(card.text).toMatch(/Keepwarm: on, 2h10m left/)
  })

  test('context comes from the live window, not the turn\'s summed usage', async ($, on) => {
    mock.clock(on, { now: START })
    const live: { tokens?: number } = {}
    const w = world(on, [], { live })
    await $.session.start(session)
    await $.turn.complete(turn())
    live.tokens = 100000
    await $.turn.complete(turn({ usage: usage({ cache_read_input_tokens: 500000, cache_creation_input_tokens: 2000 }) }))
    const card = await $.command.run(run('cache-tax', 'status'))
    expect(card.text).toMatch(/Context: 100,000 tokens/)
    expect(card.text).toMatch(/0 cold writes paid/)
    expect(w.status.at(-1)).toBe(undefined)
  })

  test('/clear forgets the context, the clock and the tally', async () => {
    const s = freshState()
    s.ctx = 200000
    s.lastRequestAt = START - 2 * HOUR
    s.ackedAt = s.lastRequestAt
    s.misses = [{ at: START, seq: 1, tokens: 200000, usd: 4, causes: null }]
    let cancelled = false
    s.pending = { cancel: () => { cancelled = true } }
    resetForClear(s)
    expect(s.ctx).toBe(0)
    expect(s.lastRequestAt).toBe(0)
    expect(s.ackedAt).toBe(0)
    expect(s.misses).toEqual([])
    expect(s.pending).toBe(null)
    expect(cancelled).toBe(true)
  })

  test('an unguarded full miss is scored too', async ($, on) => {
    mock.clock(on, { now: START })
    const w = world(on, [warm])
    await $.session.start(session)
    await $.turn.complete(turn())
    await $.turn.complete(turn({ usage: usage({ cache_read_input_tokens: 0, cache_creation_input_tokens: 200502 }) }))
    const card = await $.command.run(run('cache-tax', 'status'))
    expect(card.text).toMatch(/1 cold write paid/)
    expect(w.status.at(-1)).toMatch(/^keepwarm 3h00m left/)
  })

  test('stays quiet after a compaction until the first new turn', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const w = world(on, [])
    await $.session.start(session)
    await $.turn.complete(turn())
    await clock.advance(3 * HOUR)
    await $.session.compact({ trigger: 'manual', messages: [{ role: 'user', text: 'old', toolUses: [] }] })
    await $.prompt.submit(prompt('after compact'))
    expect(w.entered).toEqual(['after compact'])
    const card = await $.command.run(run('cache-tax', 'status'))
    expect(card.text).toMatch(/reset by compaction/)
  })

  test('a cold resume seeds the guard before any turn and keeps the estimate to show', async () => {
    const s = freshState()
    const now = START
    seedFromResume(s, { source: 'resume', model: 'claude-fable-5-1', context_tokens: 396113, seconds_since_last_response: 3 * 3600, prompt_cache_likely_expired: true, estimated_cache_write_usd: 7.92 }, now)
    expect(s.coldResume).toEqual({ tokens: 396113, usd: 7.92 })
    expect(s.ctx).toBe(396113)
    expect(s.lastRequestAt).toBe(now - 3 * HOUR)
    for (const fields of [{ source: 'startup' }, { source: 'resume', context_tokens: 20000, prompt_cache_likely_expired: true }] as const) {
      const other = freshState()
      seedFromResume(other, fields, now)
      expect(other.coldResume).toBe(null)
    }
  })

  test('warns once when the hook form is installed beside it', async ($, on) => {
    mock.clock(on, { now: START })
    const w = world(on, [], { commands: ['cache-tax:status'] })
    await $.session.start(session)
    expect(w.logs.at(-1)).toMatch(/hook form .* is also installed/)
  })
})

describe('keepwarm', () => {
  test('pings 50 minutes after the last request, then again, and reports the read', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const w = world(on, [warm, warm])
    await $.session.start(session)
    const r = await $.command.run(run('keepwarm', '6h'))
    expect(r.text).toMatch(/keepwarm on for 6h00m/)
    await $.turn.complete(turn())
    await clock.advance(49 * MIN)
    expect(w.forks.length).toBe(0)
    await clock.advance(1 * MIN)
    expect(w.forks.length).toBe(1)
    expect(w.status.at(-1)).toMatch(/keepwarm 5h10m left · ping in 50m · last ping read 200k \$0\.05/)
    await clock.advance(50 * MIN)
    expect(w.forks.length).toBe(2)
  })

  test('a new turn resets the countdown', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const w = world(on, [warm])
    await $.session.start(session)
    await $.command.run(run('keepwarm', '6h'))
    await $.turn.complete(turn())
    await clock.advance(40 * MIN)
    await $.turn.complete(turn())
    await clock.advance(40 * MIN)
    expect(w.forks.length).toBe(0)
    await clock.advance(10 * MIN)
    expect(w.forks.length).toBe(1)
  })

  test('stops when a ping reads cold', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const w = world(on, [{ read: 0, write: 180000 }, warm])
    await $.session.start(session)
    await $.command.run(run('keepwarm', '6h'))
    await $.turn.complete(turn())
    await clock.advance(50 * MIN)
    expect(w.forks.length).toBe(1)
    expect(w.status.at(-1)).toMatch(/keepwarm stopped: the ping read 0 and wrote 180k tokens \(\$3\.60\)/)
    await clock.advance(120 * MIN)
    expect(w.forks.length).toBe(1)
    const s = await $.command.run(run('keepwarm', 'status'))
    expect(s.text).toMatch(/stopped/)
  })

  test('stops when the engine returns null, a cold snapshot or an API error', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const w = world(on, [null])
    await $.session.start(session)
    await $.command.run(run('keepwarm', '1h'))
    await $.turn.complete(turn())
    await clock.advance(50 * MIN)
    expect(w.forks.length).toBe(1)
    expect(w.status.at(-1)).toMatch(/either the snapshot was cold or the API call failed/)
  })

  test('the window ends on its own, forgetting the every knob, and off cancels', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const store = new Map<string, unknown>()
    const w = world(on, [warm, warm, warm], { store })
    await $.session.start(session)
    await $.command.run(run('keepwarm', '3m every 1m'))
    await $.turn.complete(turn())
    await clock.advance(1 * MIN)
    expect(w.forks.length).toBe(1)
    await clock.advance(5 * MIN)
    expect(w.forks.length).toBe(2)
    expect(w.status.at(-1)).toBe(undefined)
    expect(store.has('every:S1')).toBe(false)
    expect(store.has('deadline:S1')).toBe(false)
    await $.command.run(run('keepwarm', '6h'))
    await $.turn.complete(turn())
    await clock.advance(10 * MIN)
    expect(w.forks.length).toBe(2)
    const off = await $.command.run(run('keepwarm', 'off'))
    expect(off.text).toBe('keepwarm is off')
    await clock.advance(60 * MIN)
    expect(w.forks.length).toBe(2)
  })

  test('the every knob lasts one window only', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const w = world(on, [warm, warm, warm, warm])
    await $.session.start(session)
    await $.command.run(run('keepwarm', '1h every 1m'))
    await $.turn.complete(turn())
    await clock.advance(2 * MIN)
    expect(w.forks.length).toBe(2)
    await $.command.run(run('keepwarm', 'off'))
    await $.command.run(run('keepwarm', '6h'))
    await $.turn.complete(turn())
    await clock.advance(10 * MIN)
    expect(w.forks.length).toBe(2)
    await $.command.run(run('keepwarm', '1h every 1m'))
    await $.turn.complete(turn())
    await clock.advance(1 * MIN)
    expect(w.forks.length).toBe(3)
    await $.command.run(run('keepwarm', '6h'))
    await $.turn.complete(turn())
    await clock.advance(10 * MIN)
    expect(w.forks.length).toBe(3)
  })

  test('a bare /keepwarm arms six hours', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const w = world(on, [warm])
    await $.session.start(session)
    const r = await $.command.run(run('keepwarm', ''))
    expect(r.text).toMatch(/^keepwarm on for 6h00m, a ping 50m after each idle stretch/)
    await $.turn.complete(turn())
    expect(w.status.at(-1)).toBe('keepwarm 6h00m left · ping in 50m · 201k tokens · 1h rewrite up to $4.01')
    await clock.advance(50 * MIN)
    expect(w.forks.length).toBe(1)
  })

  test('always is remembered, arms every session start, and off ends it for good', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const store = new Map<string, unknown>([['always', true], ['deadline:S1', START - MIN], ['every:S1', MIN]])
    const w = world(on, [warm], { store })
    await $.session.start(session)
    expect(w.status.at(-1)).toBe('keepwarm 6h00m left · waiting for the first turn')
    expect(store.get('deadline:S1')).toBe(START + 6 * HOUR)
    expect(store.has('every:S1')).toBe(false)
    await $.turn.complete(turn())
    await clock.advance(1 * MIN)
    expect(w.forks.length).toBe(0)
    await clock.advance(49 * MIN)
    expect(w.forks.length).toBe(1)
    const card = await $.command.run(run('cache-tax', ''))
    expect(card.text).toMatch(/Keepwarm: on, 5h10m left · ping in 50m · last ping read 200k \$0\.05 \(always\)/)
    const off = await $.command.run(run('keepwarm', 'off'))
    expect(off.text).toBe('keepwarm is off, and always is off for every session from its next turn')
    expect(store.has('always')).toBe(false)
    expect(w.status.at(-1)).toBe(undefined)
  })

  test('/keepwarm always sets the switch and arms now', async ($, on) => {
    mock.clock(on, { now: START })
    const store = new Map<string, unknown>()
    const w = world(on, [], { store })
    await $.session.start(session)
    const r = await $.command.run(run('keepwarm', 'always'))
    expect(r.text).toMatch(/^keepwarm always on: every session is armed for up to 6h00m after its last turn/)
    expect(store.get('always')).toBe(true)
    expect(store.get('deadline:S1')).toBe(START + 6 * HOUR)
    expect(w.status.at(-1)).toBe('keepwarm 6h00m left · waiting for the first turn')
  })

  test('always rolls the window forward with each turn, so a long session never outlives it', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const store = new Map<string, unknown>([['always', true]])
    const w = world(on, [warm, warm], { store })
    await $.session.start(session)
    expect(store.get('deadline:S1')).toBe(START + 6 * HOUR)
    // A turn five and a half hours in: a fixed window would end 30m later, before the first ping.
    await clock.advance(5 * HOUR + 30 * MIN)
    await $.turn.complete(turn())
    expect(store.get('deadline:S1')).toBe(START + 11 * HOUR + 30 * MIN)
    await clock.advance(50 * MIN)
    expect(w.forks.length).toBe(1)
    await clock.advance(50 * MIN)
    expect(w.forks.length).toBe(2)
  })

  test('the ping figure counts output tokens at the model\'s rate, Sonnet 5 priced as itself', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const w = world(on, [{ read: 200000, write: 0, out: 1000 }], { model: 'claude-sonnet-5' })
    await $.session.start(session)
    await $.command.run(run('keepwarm', '6h'))
    await $.turn.complete(turn({ usage: usage({ model: 'claude-sonnet-5' }) }))
    await clock.advance(50 * MIN)
    expect(w.status.at(-1)).toBe('keepwarm 5h10m left · ping in 50m · last ping read 200k $0.05 · 201k tokens · 1h rewrite up to $0.80')
    const card = await $.command.run(run('cache-tax', ''))
    expect(card.text).toMatch(/Cold cost: \$0\.80 to re-write it \(warm turn \$0\.04\)/)
    expect(card.text).toMatch(/Break-even: up to 20 pings at the read rate cost one cold write, about 16h40m of idle at one ping per 50m/)
  })

  test('a partial write, a zero read, or a full write stops the loop; a ping\'s own few tokens do not', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const w = world(on, [{ read: 200000, write: 500 }, { read: 75000, write: 70000 }, warm])
    await $.session.start(session)
    await $.command.run(run('keepwarm', '6h every 1m'))
    await $.turn.complete(turn())
    await clock.advance(1 * MIN)
    expect(w.forks.length).toBe(1)
    expect(w.status.at(-1)).toMatch(/^keepwarm 5h59m left · ping in 1m · last ping read 200k/)
    await clock.advance(1 * MIN)
    expect(w.forks.length).toBe(2)
    expect(w.status.at(-1)).toMatch(/^keepwarm stopped: the ping read 75k and wrote 70k tokens/)
    await clock.advance(5 * MIN)
    expect(w.forks.length).toBe(2)
  })

  test('a ping that reads nothing stops the loop too', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const w = world(on, [{ read: 0, write: 0 }, warm])
    await $.session.start(session)
    await $.command.run(run('keepwarm', '6h'))
    await $.turn.complete(turn())
    await clock.advance(50 * MIN)
    expect(w.status.at(-1)).toMatch(/^keepwarm stopped: the ping read 0 and wrote 0 tokens/)
    await clock.advance(60 * MIN)
    expect(w.forks.length).toBe(1)
  })

  test('the ping figure counts uncached input at the base rate', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const w = world(on, [{ read: 200000, write: 0, input: 50000, out: 1000 }], { model: 'claude-sonnet-5' })
    await $.session.start(session)
    await $.command.run(run('keepwarm', '6h'))
    await $.turn.complete(turn({ usage: usage({ model: 'claude-sonnet-5' }) }))
    await clock.advance(50 * MIN)
    expect(w.status.at(-1)).toBe('keepwarm 5h10m left · ping in 50m · last ping read 200k $0.15 · 201k tokens · 1h rewrite up to $0.80')
  })

  test('the card states the break-even for Fable 5.1', async ($, on) => {
    mock.clock(on, { now: START })
    world(on, [])
    await $.session.start(session)
    await $.turn.complete(turn())
    const card = await $.command.run(run('cache-tax', ''))
    expect(card.text).toMatch(/Break-even: up to 80 pings at the read rate cost one cold write, about 2d 18h of idle at one ping per 50m/)
  })

  test('/keepwarm on a cold session schedules no fork before a turn, and does after one', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const w = world(on, [warm])
    await $.session.start(session)
    await $.turn.complete(turn())
    await clock.advance(15 * 24 * HOUR)
    const r = await $.command.run(run('keepwarm', ''))
    expect(r.text).toBe('keepwarm on for 6h00m. The cache is cold now, so the first ping comes 50m after the next turn; pings may stop sooner at the idle spending limit')
    expect(w.status.at(-1)).toBe('keepwarm paused · cold now, no pings until the next turn · window ends in 6h00m · 201k tokens · 1h rewrite up to $4.01')
    await clock.advance(1 * MIN)
    expect(w.forks.length).toBe(0)
    await clock.advance(60 * MIN)
    expect(w.forks.length).toBe(0)
    const card = await $.command.run(run('cache-tax', ''))
    expect(card.text).toMatch(/Keepwarm: on, paused · cold now, no pings until the next turn · window ends in 4h59m/)
    await $.turn.complete(turn())
    expect(w.status.at(-1)).toBe('keepwarm 4h59m left · ping in 50m · 201k tokens · 1h rewrite up to $4.01')
    await clock.advance(49 * MIN)
    expect(w.forks.length).toBe(0)
    await clock.advance(1 * MIN)
    expect(w.forks.length).toBe(1)
  })

  test('the always switch on a cold resume schedules no fork before a turn, and does after one', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const store = new Map<string, unknown>([['always', true]])
    const w = world(on, [warm], { store })
    await $.session.start(session)
    await $.turn.complete(turn())
    await $.command.run(run('keepwarm', 'off'))
    await clock.advance(15 * 24 * HOUR)
    // The test kit cannot raise classic.SessionStart, so the cold state comes from the turn above and a second start arms the switch over it.
    store.set('always', true)
    await $.session.start(session)
    expect(w.status.at(-1)).toBe('keepwarm paused · cold now, no pings until the next turn · window ends in 6h00m · 201k tokens · 1h rewrite up to $4.01')
    await clock.advance(1 * MIN)
    expect(w.forks.length).toBe(0)
    const r = await $.command.run(run('keepwarm', 'always'))
    expect(r.text).toBe('keepwarm always on: every session is armed for up to 6h00m after its last turn; /keepwarm off turns it off for good. The cache is cold now, so the first ping comes 50m after the next turn; pings may stop sooner at the idle spending limit')
    await clock.advance(60 * MIN)
    expect(w.forks.length).toBe(0)
    await $.turn.complete(turn())
    await clock.advance(50 * MIN)
    expect(w.forks.length).toBe(1)
  })

  test('a cold window expires and its testing period does not reach the next auto-window', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const store = new Map<string, unknown>()
    const w = world(on, [warm], { store })
    await $.session.start(session)
    await $.turn.complete(turn())
    await clock.advance(2 * HOUR)
    await $.command.run(run('keepwarm', '90m every 1m'))
    await clock.advance(90 * MIN)
    expect(w.forks.length).toBe(0)
    expect(store.has('deadline:S1')).toBe(false)
    expect(store.has('every:S1')).toBe(false)
    expect(w.status.at(-1)).toBe(undefined)
    expect((await $.command.run(run('keepwarm', 'status'))).text).toBe('keepwarm is off')
    await $.turn.complete(turn({ usage: usage({ cache_read_input_tokens: 0, cache_creation_input_tokens: 200000 }) }))
    await clock.advance(49 * MIN)
    expect(w.forks.length).toBe(0)
    await clock.advance(MIN)
    expect(w.forks.length).toBe(1)
  })

  test('a turn after sleep clears the expired period before the overdue timer runs', async ($, on) => {
    let now = START
    on('clock.now', () => ({ value: now }))
    on('clock.after', () => new Promise<{ value: void }>(() => {}))
    const store = new Map<string, unknown>()
    const w = world(on, [], { store })
    await $.session.start(session)
    await $.turn.complete(turn())
    now += 2 * HOUR
    await $.command.run(run('keepwarm', '90m every 1m'))
    now += 91 * MIN
    expect(store.get('every:S1')).toBe(MIN)
    await $.turn.complete(turn({ usage: usage({ cache_read_input_tokens: 0, cache_creation_input_tokens: 200000 }) }))
    expect(store.has('every:S1')).toBe(false)
    expect(store.get('deadline:S1')).toBe(now + 3 * HOUR)
    expect(w.status.at(-1)).toBe('keepwarm 3h00m left · ping in 50m · 200k tokens · 1h rewrite up to $4.00')
    expect(w.forks.length).toBe(0)
  })

  test('subagent turns do not touch the timer', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const w = world(on, [warm])
    await $.session.start(session)
    await $.command.run(run('keepwarm', '6h'))
    await $.turn.complete(turn())
    await clock.advance(40 * MIN)
    await $.turn.complete(turn({ agentId: 'a1' }))
    await clock.advance(10 * MIN)
    expect(w.forks.length).toBe(1)
  })
})

describe('store per session', () => {
  test('another session\'s window does not arm this one', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const store = new Map<string, unknown>([['deadline:other', START + HOUR], ['every:other', MIN]])
    const w = world(on, [warm], { store, sid: 'mine' })
    await $.session.start(session)
    expect(w.status.at(-1)).toBe(undefined)
    const r = await $.command.run(run('keepwarm', 'status'))
    expect(r.text).toBe('keepwarm is off')
    await $.turn.complete(turn())
    await clock.advance(50 * MIN)
    expect(w.forks.length).toBe(0)
    expect(store.get('deadline:other')).toBe(START + HOUR)
    expect(store.get('every:other')).toBe(MIN)
  })

  test('this session\'s own window is restored on start', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const store = new Map<string, unknown>([['deadline:mine', START + 2 * HOUR], ['every:mine', MIN]])
    const w = world(on, [warm], { store, sid: 'mine' })
    await $.session.start(session)
    expect(w.status.at(-1)).toBe('keepwarm 2h00m left · waiting for the first turn')
    await $.turn.complete(turn())
    await clock.advance(1 * MIN)
    expect(w.forks.length).toBe(1)
  })

  test('a window that lapsed less than a week ago is left for its own session', async ($, on) => {
    const now = START + 30 * 24 * HOUR
    mock.clock(on, { now })
    const store = new Map<string, unknown>([['deadline:recent', now - HOUR], ['every:recent', MIN]])
    world(on, [], { store, sid: 'mine' })
    await $.session.start(session)
    expect([...store.keys()]).toEqual(['deadline:recent', 'every:recent'])
  })

  test('/keepwarm off deletes only this session\'s keys', async ($, on) => {
    mock.clock(on, { now: START })
    const store = new Map<string, unknown>([['deadline:other', START + HOUR], ['every:other', MIN], ['always', true], ['guard', 'warn']])
    world(on, [], { store, sid: 'mine' })
    await $.session.start(session)
    await $.command.run(run('keepwarm', '1h every 1m'))
    expect(store.get('deadline:mine')).toBe(START + HOUR)
    expect(store.get('every:mine')).toBe(MIN)
    await $.command.run(run('keepwarm', 'off'))
    expect(store.has('deadline:mine')).toBe(false)
    expect(store.has('every:mine')).toBe(false)
    expect(store.has('always')).toBe(false)
    expect(store.get('deadline:other')).toBe(START + HOUR)
    expect(store.get('every:other')).toBe(MIN)
    expect(store.get('guard')).toBe('warn')
  })

  test('legacy bare keys are cleared on start; other sessions\' keys, live or dead, and the global switches stay', async ($, on) => {
    mock.clock(on, { now: START })
    const store = new Map<string, unknown>([
      ['deadline:old1', START - 8 * 24 * HOUR], ['every:old1', MIN],
      ['deadline:old2', 0],
      ['deadline', 0], ['every', MIN],
      ['deadline:live', START + HOUR], ['every:live', 2 * MIN],
      ['guard', 'warn'],
    ])
    world(on, [], { store, sid: 'mine' })
    await $.session.start(session)
    expect([...store.keys()]).toEqual(['deadline:old1', 'every:old1', 'deadline:old2', 'deadline:live', 'every:live', 'guard'])
  })

  test('this session\'s own dead window is cleared on start', async ($, on) => {
    mock.clock(on, { now: START })
    const store = new Map<string, unknown>([['deadline:mine', START - MIN], ['every:mine', MIN], ['deadline:other', START - MIN], ['every:other', MIN]])
    world(on, [], { store, sid: 'mine' })
    await $.session.start(session)
    expect([...store.keys()]).toEqual(['deadline:other', 'every:other'])
  })
})

describe('prices', () => {
  for (const [model, cold, warmTurn, pings] of [
    ['claude-opus-5-6', '1.60', '0.04', 40],
    ['claude-opus-5-5', '1.60', '0.04', 40],
    ['claude-opus-5', '2.00', '0.10', 20],
    ['claude-sonnet-5-6', '0.80', '0.02', 40],
    ['claude-sonnet-5-5', '0.80', '0.02', 40],
    ['claude-haiku-5-5', '0.20', '0.01', 20],
    ['claude-fable-5-2', '3.20', '0.04', 80],
    ['claude-mythos-5-2', '3.20', '0.04', 80],
    ['claude-mythos-5-1', '4.00', '0.05', 80],
    ['claude-opus-4-1-20250805', '6.00', '0.30', 20],
    ['claude-opus-4-20250514', '6.00', '0.30', 20],
    ['claude-opus-4@20250514', '6.00', '0.30', 20],
    ['claude-opus-4-1@20250805', '6.00', '0.30', 20],
    ['anthropic.claude-opus-4-1-20250805-v1:0', '6.00', '0.30', 20],
    ['claude-opus-4-1', '6.00', '0.30', 20],
    ['claude-opus-4-5-20251101', '2.00', '0.10', 20],
    ['claude-opus-4-5@20251101', '2.00', '0.10', 20],
    ['anthropic.claude-opus-4-5-20251101-v1:0', '2.20', '0.11', 20],
    ['claude-opus-4-8', '2.00', '0.10', 20],
    ['claude-3-5-haiku-20241022', '0.32', '0.02', 20],
    ['claude-sonnet-4-6', '1.20', '0.06', 20],
    ['claude-sonnet-4-5@20250929', '1.20', '0.06', 20],
    ['claude-haiku-4-5-20251001', '0.40', '0.02', 20],
    ['claude-opus-5-5[1m]', '1.60', '0.04', 40],
    // Bedrock: a global profile at list price, a regional one 10% over it from the 4.5 models on, GovCloud 20% over it.
    ['global.anthropic.claude-sonnet-4-6-v1:0', '1.20', '0.06', 20],
    ['global.anthropic.claude-opus-5-5', '1.60', '0.04', 40],
    ['us.anthropic.claude-opus-5-5', '1.76', '0.04', 40],
    ['eu.anthropic.claude-sonnet-4-6-v1:0', '1.32', '0.07', 20],
    ['apac.anthropic.claude-haiku-5-5', '0.22', '0.01', 20],
    ['jp.anthropic.claude-opus-5-5', '1.76', '0.04', 40],
    ['au.anthropic.claude-haiku-4-5-20251001-v1:0', '0.44', '0.02', 20],
    ['us.anthropic.claude-opus-4-1-20250805-v1:0', '6.00', '0.30', 20],
    ['us-gov.anthropic.claude-sonnet-4-5-20250929-v1:0', '1.44', '0.07', 20],
    ['us-gov.anthropic.claude-opus-5-6', '1.92', '0.05', 40],
    ['Claude Fable 5.2', '3.20', '0.04', 80],
  ] as const) {
    test(`${model} at 200k tokens is priced from its own row`, async ($, on) => {
      mock.clock(on, { now: START })
      world(on, [], { live: { tokens: 200000 } })
      await $.session.start(session)
      await $.turn.complete(turn({ usage: usage({ model }) }))
      const card = await $.command.run(run('cache-tax', ''))
      expect(card.text).toMatch(`Cold cost: $${cold} to re-write it (warm turn $${warmTurn})`)
      expect(card.text).toMatch(`Break-even: up to ${pings} pings`)
    })
  }

  for (const model of ['claude-fable-5-3', 'claude-opus-5-7', 'claude-opus-4-9', 'claude-sonnet-6', 'claude-sonnet-4-7', 'claude-haiku-6',
    'claude-haiku-5-5-extra', 'claude-opus-5-5-extra', 'not-claude-opus-5-5', 'claude-3-haiku-20240307', 'anthropic.claude-opus-5-5-v1-extra', 'proxy.anthropic.claude-opus-5-5', 'us-govx.anthropic.claude-opus-5-5']) {
    test(`${model}, a version the table does not list, borrows no other row`, async ($, on) => {
      mock.clock(on, { now: START })
      const w = world(on, [], { live: { tokens: 200000 } })
      await $.session.start(session)
      await $.turn.complete(turn({ usage: usage({ model }) }))
      await $.turn.complete(turn({ usage: usage({ model }) }))
      const card = await $.command.run(run('cache-tax', ''))
      expect(card.text).toMatch('Cold cost: n/a to re-write it (warm turn n/a)')
      expect(card.text).not.toMatch('Break-even')
      expect(w.logs).toEqual([`no price row for ${model} yet, so dollar figures show n/a. Token counts are unaffected. The Prices option in /config can add a row.`])
    })
  }

  for (const [model, asks] of [['eu.anthropic.claude-sonnet-4-6', true], ['global.anthropic.claude-sonnet-4-6', false]] as const) {
    test(`a dollar floor between the list price and the regional one ${asks ? 'asks' : 'sends'} on ${model}`, async ($, on) => {
      const clock = mock.clock(on, { now: START })
      const w = world(on, [], { live: { tokens: 200000 }, model })
      await $.session.start(session)
      await $.command.run(run('cache-tax', 'guard refuse 1.25'))
      await $.turn.complete(turn({ usage: usage({ model }) }))
      await clock.advance(3 * HOUR)
      const sent = await $.prompt.submit(prompt('hi'))
      // 6 at 1.1 is the $6.6 on the price list, with no floating-point tail on screen.
      if (asks) expect(sent.drop).toMatch(/re-writes up to 200,000 tokens at \$6\.6\/MTok = \$1\.32 /)
      else expect(w.logs.at(-1)).toMatch(/= \$1\.20.* Sending anyway, since it is under your \$1\.25 floor/)
      expect(w.entered).toEqual(asks ? [] : ['hi'])
    })
  }

  for (const [model, line] of [
    ['jp.anthropic.claude-opus-5-5', 'Prices: list price plus 10% (a Bedrock regional endpoint) for this model'],
    ['anthropic.claude-opus-4-5-20251101-v1:0', 'Prices: list price plus 10% (a Bedrock regional endpoint) for this model'],
    ['us-gov.anthropic.claude-opus-5-6', 'Prices: list price plus 20% (Bedrock in GovCloud) for this model'],
    ['global.anthropic.claude-opus-5-5', null],
    ['us.anthropic.claude-opus-4-1-20250805-v1:0', null],
    ['claude-opus-5-5', null],
  ] as const) {
    test(`the card on ${model} ${line ? 'says its price is above list' : 'has no Prices line'}`, async ($, on) => {
      mock.clock(on, { now: START })
      world(on, [], { live: { tokens: 200000 } })
      await $.session.start(session)
      await $.turn.complete(turn({ usage: usage({ model }) }))
      const card = await $.command.run(run('cache-tax', ''))
      if (line) expect((card.text ?? '').split('\n')).toContain(line)
      else expect(card.text).not.toMatch(/^Prices:/m)
    })
  }

  test('a session resumed on a regional Bedrock id is quoted at the regional price, not at a list-price estimate', async ($, on) => {
    mock.clock(on, { now: START + 3 * HOUR })
    const w = world(on, [], { live: { tokens: 200000 } })
    await $.session.start(session)
    const resumed = { session_id: 'S1', source: 'resume' as const, seconds_since_last_response: 7200, context_tokens: 200000, prompt_cache_likely_expired: true, estimated_cache_write_usd: 1.6 }
    await $.classic.SessionStart({ ...resumed, model: 'us.anthropic.claude-opus-5-5' })
    expect(w.status.at(-1)).toBe('the next message re-writes 200k tokens, about $1.76 · /clear starts without them')
    // At list price Claude Code's own estimate stands, whatever the mod's row would give ($1.60 here).
    await $.classic.SessionStart({ ...resumed, model: 'global.anthropic.claude-opus-5-5', estimated_cache_write_usd: 1.5 })
    expect(w.status.at(-1)).toBe('the next message re-writes 200k tokens, about $1.50 · /clear starts without them')
    await $.classic.SessionStart({ ...resumed, model: 'us.anthropic.claude-opus-4-1-20250805-v1:0', estimated_cache_write_usd: 5.5 })
    expect(w.status.at(-1)).toBe('the next message re-writes 200k tokens, about $5.50 · /clear starts without them')
  })

  test('a cold write on a model with no price row is counted and never totalled as $0.00', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    world(on, [], { live: { tokens: 200000 } })
    await $.session.start(session)
    await $.command.run(run('cache-tax', 'guard warn'))
    await $.turn.complete(turn({ usage: usage({ model: 'claude-fable-5-3' }) }))
    await clock.advance(3 * HOUR)
    await $.prompt.submit(prompt('hi'))
    await $.turn.complete(turn({ usage: usage({ model: 'claude-fable-5-3', cache_read_input_tokens: 0, cache_creation_input_tokens: 200000 }) }))
    expect((await $.command.run(run('cache-tax', ''))).text).toMatch(/Session: 1 cold write paid, no price row$/m)
    await $.turn.complete(turn({ usage: usage({ model: 'claude-fable-5-2' }) }))
    await clock.advance(3 * HOUR)
    await $.prompt.submit(prompt('hi'))
    await $.turn.complete(turn({ usage: usage({ model: 'claude-fable-5-2', cache_read_input_tokens: 0, cache_creation_input_tokens: 200000 }) }))
    expect((await $.command.run(run('cache-tax', ''))).text).toMatch(/Session: 2 cold writes paid, \$3\.20 and 1 with no price row$/m)
  })

  test('Haiku 5.5 up to 100k tokens takes the short-prompt row', async ($, on) => {
    mock.clock(on, { now: START })
    world(on, [], { live: { tokens: 100000 } })
    await $.session.start(session)
    await $.turn.complete(turn({ usage: usage({ model: 'claude-haiku-5-5' }) }))
    const card = await $.command.run(run('cache-tax', ''))
    expect(card.text).toMatch('Cold cost: $0.02 to re-write it (warm turn $0.00)')
  })
})

describe('compaction readiness', () => {
  const messages = [{ role: 'user' as const, text: 'summary', toolUses: [] }]
  const summary = () => usage({ cache_read_input_tokens: 0, cache_creation_input_tokens: 30000 })
  const request = async ($: Engine, index = 0, messageCount = 3, agentId?: string) => {
    for await (const chunk of $.turn.step({ turnId: 'active', index, model: 'claude-fable-5-1', messageCount, agentId })) void chunk
  }

  test('off during the first request clock read prevents automatic rearming', async ($, on) => {
    let hold = false
    let release = () => {}
    let opened = () => {}
    const held = new Promise<void>(resolve => { opened = resolve })
    on('clock.now', async () => {
      if (hold) {
        hold = false
        await new Promise<void>(resolve => { release = resolve; opened() })
      }
      return { value: START }
    })
    on('clock.after', () => new Promise<{ value: void }>(() => {}))
    on('clock.every', () => new Promise<{ value: void }>(() => {}))
    const cold = usage({ cache_read_input_tokens: 0, cache_creation_input_tokens: 200000 })
    world(on, [], { steps: [cold] })
    await $.session.start(session)
    await $.turn.complete(turn())
    hold = true
    const pending = request($)
    await held
    await $.command.run(run('keepwarm', 'off'))
    release()
    await pending
    await $.turn.complete(turn({ usage: cold }))
    expect((await $.command.run(run('keepwarm', 'status'))).text).toBe('keepwarm is off')
    expect((await $.command.run(run('cache-tax', ''))).text).toMatch(/1 cold write paid/)
  })

  test('off while a paid request waits preserves its receipt without rearming', async ($, on) => {
    mock.clock(on, { now: START })
    let calls = 0
    let release = () => {}
    let opened = () => {}
    const held = new Promise<void>(resolve => { opened = resolve })
    world(on, [], { live: { tokens: 200000 }, steps: [usage(), usage({ cache_read_input_tokens: 0, cache_creation_input_tokens: 200000 })], stepGate: async () => {
      if (++calls === 2) await new Promise<void>(resolve => { release = resolve; opened() })
    } })
    await $.session.start(session)
    await $.turn.complete(turn())
    await request($)
    const pending = request($, 1)
    await held
    await $.command.run(run('keepwarm', 'off'))
    release()
    await pending
    await $.turn.complete(turn({ usage: usage({ cache_creation_input_tokens: 200500 }) }))
    expect((await $.command.run(run('keepwarm', 'status'))).text).toBe('keepwarm is off')
    expect((await $.command.run(run('cache-tax', ''))).text).toMatch(/1 cold write paid/)
  })

  test('an aborted turn with a successful summary request does not suppress the next cold write', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    world(on, [], { steps: [summary(), summary()], live: { tokens: 30000 } })
    await $.session.start(session)
    await $.turn.complete(turn())
    await $.session.compact({ trigger: 'auto', messages })
    await request($)
    await $.turn.complete(turn({ usage: undefined, reason: 'error', isAborted: true }))
    await clock.advance(2 * HOUR)
    await request($)
    await $.turn.complete(turn({ usage: summary() }))
    expect((await $.command.run(run('cache-tax', ''))).text).toMatch(/1 cold write paid/)
  })

  for (const kind of ['precompute', 'skipped', 'subagent'] as const) {
    test(`${kind} compaction leaves the existing prefix and ping schedule intact`, async ($, on) => {
      const clock = mock.clock(on, { now: START })
      const w = world(on, [warm], { compactSkip: kind === 'skipped' ? 'not needed' : undefined })
      await $.session.start(session)
      await $.turn.complete(turn())
      await $.command.run(run('keepwarm', '3h'))
      await clock.advance(10 * MIN)
      await $.session.compact({ trigger: kind === 'precompute' ? 'precompute' : 'auto', messages, agentId: kind === 'subagent' ? 'child' : undefined })
      expect((await $.command.run(run('cache-tax', ''))).text).toMatch(/State: warm/)
      await clock.advance(40 * MIN)
      expect(w.forks.length).toBe(1)
    })
  }

  for (const trigger of ['manual', 'auto', 'plugin'] as const) {
    test(`${trigger} compaction resumes warming after a response without waiting for the whole turn`, async ($, on) => {
      const clock = mock.clock(on, { now: START })
      const w = world(on, [{ read: 30000, write: 0 }], { steps: [summary()] })
      await $.session.start(session)
      await $.turn.complete(turn())
      await $.command.run(run('keepwarm', '3h'))
      await $.session.compact({ trigger, messages })
      await request($)
      expect((await $.command.run(run('cache-tax', ''))).text).toMatch(/State: warm/)
      await clock.advance(50 * MIN)
      expect(w.forks.length).toBe(1)
      await $.turn.complete(turn({ usage: summary() }))
      expect((await $.command.run(run('cache-tax', ''))).text).toMatch(/Session: 0 cold writes paid/)
    })
  }

  test('a shorter transcript resumes on its response when the compaction hook was hidden', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const w = world(on, [{ read: 30000, write: 0 }], { steps: [usage(), summary()] })
    await $.session.start(session)
    await request($, 0, 40)
    await $.turn.complete(turn())
    await $.command.run(run('keepwarm', '3h'))
    await request($, 0, 3)
    await clock.advance(50 * MIN)
    expect(w.forks.length).toBe(1)
    await $.turn.complete(turn({ usage: summary() }))
    expect(w.logs).toEqual([])
  })

  test('a failed post-compaction request and turn do not establish a warm prefix', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const w = world(on, [warm])
    await $.session.start(session)
    await $.turn.complete(turn())
    await $.command.run(run('keepwarm', '3h'))
    await $.session.compact({ trigger: 'auto', messages })
    await request($)
    await $.turn.complete(turn({ usage: undefined, reason: 'error', isAborted: true }))
    await clock.advance(50 * MIN)
    expect(w.forks.length).toBe(0)
    expect((await $.command.run(run('cache-tax', ''))).text).toMatch(/reset by compaction/)
  })

  test('a subagent response cannot establish the main prefix after compaction', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const w = world(on, [warm], { steps: [summary()] })
    await $.session.start(session)
    await $.turn.complete(turn())
    await $.command.run(run('keepwarm', '3h'))
    await $.session.compact({ trigger: 'auto', messages })
    await request($, 0, 3, 'child')
    await clock.advance(50 * MIN)
    expect(w.forks.length).toBe(0)
  })

  for (const interrupt of ['off', 'clear', 'compact'] as const) {
    test(`${interrupt} during a post-compaction response drops its stale readiness`, async ($, on) => {
      const clock = mock.clock(on, { now: START })
      let release = () => {}
      let opened = () => {}
      const waiting = new Promise<void>(resolve => { opened = resolve })
      const w = world(on, [warm], { steps: [summary()], stepGate: () => new Promise<void>(resolve => { release = resolve; opened() }) })
      await $.session.start(session)
      await $.turn.complete(turn())
      await $.command.run(run('keepwarm', '3h'))
      await $.session.compact({ trigger: 'auto', messages })
      const pending = request($)
      await waiting
      if (interrupt === 'off') {
        await $.command.run(run('keepwarm', 'off'))
        await $.command.run(run('keepwarm', '3h'))
      }
      else if (interrupt === 'clear') await $.session.end({ sessionId: 'S1', reason: 'clear', resume: { id: 'S1' } })
      else await $.session.compact({ trigger: 'auto', messages })
      release()
      await pending
      await clock.advance(50 * MIN)
      expect(w.forks.length).toBe(0)
      expect((await $.command.run(run('cache-tax', ''))).text).toMatch(/Session: 0 cold writes paid/)
    })
  }

  test('a compaction completed after a conversation ended cannot reset the replacement', async ($, on) => {
    mock.clock(on, { now: START })
    let sid = 'S1'
    let release = () => {}
    let opened = () => {}
    const waiting = new Promise<void>(resolve => { opened = resolve })
    world(on, [], { sid: () => sid, compactGate: () => new Promise<void>(resolve => { release = resolve; opened() }) })
    await $.session.start(session)
    await $.turn.complete(turn())
    const pending = $.session.compact({ trigger: 'auto', messages })
    await waiting
    await $.session.end({ sessionId: 'S1', reason: 'clear', resume: { id: 'S1' } })
    sid = 'S2'
    await $.classic.SessionStart({ source: 'clear', session_id: sid })
    await $.turn.complete(turn())
    release()
    await pending
    expect((await $.command.run(run('cache-tax', ''))).text).toMatch(/State: warm/)
  })
})

describe('keepwarm input', () => {
  for (const saved of [null, Infinity, Number.MAX_SAFE_INTEGER, START + 169 * HOUR]) {
    test(`discards an invalid stored deadline ${saved}`, async ($, on) => {
      const clock = mock.clock(on, { now: START })
      const store = new Map<string, unknown>([['deadline:S1', saved], ['every:S1', MIN]])
      const w = world(on, [warm], { store })
      await $.session.start(session)
      await $.turn.complete(turn())
      expect(store.has('deadline:S1')).toBe(false)
      expect(store.has('every:S1')).toBe(false)
      expect((await $.command.run(run('keepwarm', 'status'))).text).toBe('keepwarm is off')
      await clock.advance(HOUR)
      expect(w.forks.length).toBe(0)
    })
  }

  test('restores the longest valid stored deadline', async ($, on) => {
    mock.clock(on, { now: START })
    const store = new Map<string, unknown>([['deadline:S1', START + 168 * HOUR]])
    world(on, [], { store })
    await $.session.start(session)
    expect(store.get('deadline:S1')).toBe(START + 168 * HOUR)
    expect((await $.command.run(run('keepwarm', 'status'))).text).toMatch(/keepwarm 7d 0h left/)
  })

  test('restores a bounded deadline from a fractional millisecond clock', async ($, on) => {
    mock.clock(on, { now: START + 0.5 })
    const deadline = START + 0.5 + 168 * HOUR
    const store = new Map<string, unknown>([['deadline:S1', deadline]])
    world(on, [], { store })
    await $.session.start(session)
    expect(store.get('deadline:S1')).toBe(deadline)
  })

  test('a short window explains when its current timing cannot reach a ping', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const w = world(on, [warm])
    await $.session.start(session)
    await $.turn.complete(turn())
    const short = await $.command.run(run('keepwarm', '30m'))
    expect(short.text).toMatch(/window ends before a ping is due/)
    await clock.advance(30 * MIN)
    expect(w.forks.length).toBe(0)
    const later = await $.command.run(run('keepwarm', '30m'))
    expect(later.text).toMatch(/a ping 50m after each idle stretch/)
    await clock.advance(20 * MIN)
    expect(w.forks.length).toBe(1)
  })

  test('duration arithmetic rejects infinite and unsafe results', async () => {
    expect(parseDuration('9'.repeat(310) + 'h')).toBe(null)
    expect(parseDuration('999999999999h')).toBe(null)
    expect(parseDuration('150119987580m')).toBe(null)
    expect(parseDuration('150119987579m')).toBe(150119987579 * MIN)
    expect(parseDuration('168h')).toBe(168 * HOUR)
  })

  for (const args of ['6h every 1m off', '90m banana', '6h every 2m 5m', '6h always',
    '6h every', '6h every 1m every 2m', 'off always', 'status off',
    '169h', '168h1m', '999999999999h', '9'.repeat(310) + 'h']) {
    test(`rejects ${args.length > 40 ? 'overflow' : args} without changing an armed window`, async ($, on) => {
      const clock = mock.clock(on, { now: START })
      const store = new Map<string, unknown>()
      const writes: string[] = []
      const w = world(on, [warm], { store, storeGate: async (op, key) => { if (op !== 'get') writes.push(`${op}:${key}`) } })
      await $.session.start(session)
      await $.turn.complete(turn())
      await $.command.run(run('keepwarm', 'always 24h'))
      const before = [...store]
      writes.length = 0
      const reply = await $.command.run(run('keepwarm', args))
      expect(reply.text).toBe(args.startsWith('off ') ? 'off takes no other words; keepwarm is unchanged'
        : args.startsWith('status ') ? 'status takes no other words; keepwarm is unchanged'
        : 'keepwarm takes a window from 1m to 168h, such as 6h, 90m or 2h30m, a time such as 19:00 or 2026-12-23 08:30, or always, off, or status; keepwarm is unchanged')
      expect([...store]).toEqual(before)
      expect(writes).toEqual([])
      expect((await $.command.run(run('keepwarm', 'status'))).text).toMatch(/24h00m left · ping in 50m/)
      await clock.advance(49 * MIN)
      expect(w.forks.length).toBe(0)
      await clock.advance(MIN)
      expect(w.forks.length).toBe(1)
    })
  }

  test('overflow before the first turn stores no deadline and schedules no ping', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const store = new Map<string, unknown>()
    const w = world(on, [warm], { store })
    await $.session.start(session)
    const reply = await $.command.run(run('keepwarm', '9'.repeat(310) + 'h'))
    expect(reply.text).toMatch(/^keepwarm takes a window/)
    expect(store.has('deadline:S1')).toBe(false)
    await clock.advance(HOUR)
    expect(w.forks.length).toBe(0)
  })

  test('one-off window boundaries and whitespace remain usable', async ($, on) => {
    mock.clock(on, { now: START })
    const store = new Map<string, unknown>()
    world(on, [], { store })
    await $.session.start(session)
    await $.command.run(run('keepwarm', '1m'))
    expect(store.get('deadline:S1')).toBe(START + MIN)
    await $.command.run(run('keepwarm', '  168h  every\t59m  '))
    expect(store.get('deadline:S1')).toBe(START + 168 * HOUR)
    expect(store.get('every:S1')).toBe(59 * MIN)
  })

  for (const args of ['3h every 60m', '3h every 90m', '3h every 2h']) {
    test(`${args} is refused, since it would only fire on a cold cache`, async ($, on) => {
      mock.clock(on, { now: START })
      world(on, [])
      await $.session.start(session)
      const r = await $.command.run(run('keepwarm', args))
      expect(r.text).toBe('every takes a period from 1m to 59m')
      expect((await $.command.run(run('keepwarm', 'status'))).text).toBe('keepwarm is off')
    })
  }

  test('a ping still out when the hour passes is not called paused, and its warm reply schedules the next', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    let release = () => {}
    const w = world(on, [warm, warm], { gate: async () => { if (w.forks.length === 1) await new Promise<void>(r => { release = r }) } })
    await $.session.start(session)
    await $.turn.complete(turn())
    await $.command.run(run('keepwarm', '3h every 59m'))
    await clock.advance(59 * MIN)
    expect(w.forks.length).toBe(1)
    await clock.advance(1 * MIN)
    expect(w.status.at(-1)).toBe('keepwarm 2h00m left · ping sent, waiting for its reply · 201k tokens · 1h rewrite up to $4.01')
    release()
    await clock.advance(59 * MIN)
    expect(w.forks.length).toBe(2)
  })

  test('every 59m pings before the cache goes cold', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const w = world(on, [warm])
    await $.session.start(session)
    await $.turn.complete(turn())
    await $.command.run(run('keepwarm', '3h every 59m'))
    await clock.advance(59 * MIN)
    expect(w.forks.length).toBe(1)
  })

  for (const args of ['0m', '0h', '0h0m']) {
    test(`a ${args} window is refused`, async ($, on) => {
      mock.clock(on, { now: START })
      world(on, [])
      await $.session.start(session)
      const r = await $.command.run(run('keepwarm', args))
      expect(r.text).toBe('keepwarm takes a window from 1m to 168h, such as 6h, 90m or 2h30m, a time such as 19:00 or 2026-12-23 08:30, or always, off, or status; keepwarm is unchanged')
    })
  }

  test('a stored period of an hour or more falls back to 50m', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const w = world(on, [warm], { store: new Map<string, unknown>([['deadline:S1', START + 3 * HOUR], ['every:S1', 90 * MIN]]) })
    await $.session.start(session)
    await $.turn.complete(turn())
    await clock.advance(50 * MIN)
    expect(w.forks.length).toBe(1)
  })
})

describe('always after /clear', () => {
  test('arms a fresh window under the new session id', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const store = new Map<string, unknown>([['always', true]])
    let sid = 'S1'
    const w = world(on, [warm], { store, sid: () => sid })
    await $.session.start(session)
    await $.turn.complete(turn())
    sid = 'S2'
    await $.classic.SessionStart({ source: 'clear' })
    expect(store.has('deadline:S1')).toBe(false)
    expect(store.get('deadline:S2')).toBe(START + 6 * HOUR)
    expect(w.status.at(-1)).toBe('keepwarm 6h00m left · waiting for the first turn')
    await $.turn.complete(turn())
    await clock.advance(50 * MIN)
    expect(w.forks.length).toBe(1)
  })

  test('without always, /clear leaves keepwarm off', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const w = world(on, [warm])
    await $.session.start(session)
    await $.command.run(run('keepwarm', '3h'))
    await $.turn.complete(turn())
    await $.classic.SessionStart({ source: 'clear' })
    await $.turn.complete(turn())
    await clock.advance(50 * MIN)
    expect(w.forks.length).toBe(0)
  })
})

describe('guard by origin', () => {
  for (const second of ['fails', 'answers'] as const) {
    test(`the send opt-in waits until stored guard preferences are loaded, when the read at the send ${second}`, { options: { headless: 'send' } }, async ($, on) => {
      const clock = mock.clock(on, { now: START })
      let release = () => {}
      let opened = () => {}
      let reads = 0
      const waiting = new Promise<void>(resolve => { opened = resolve })
      const w = world(on, [], { store: new Map([['guard', 'refuse']]), storeGate: async (op, key) => {
        if (op !== 'get' || key !== 'guard') return
        if (reads++ === 0) await new Promise<void>(resolve => { release = resolve; opened() })
        else if (second === 'fails') throw new Error('store down')
      } })
      const starting = $.session.start({ ...session, isInteractive: false })
      await waiting
      await $.turn.complete(turn())
      await clock.advance(3 * HOUR)
      const result = await $.prompt.submit({ ...prompt('hi'), origin: { kind: 'sdk' } })
      release()
      await starting
      expect(result.drop).toMatch(/^cache-tax:/)
      expect(w.entered).toEqual([])
    })
  }

  for (const initial of ['refuse', 5]) {
    test(`guard default clears ${initial} and restores the headless option`, { options: { headless: 'send' } }, async ($, on) => {
      const clock = mock.clock(on, { now: START })
      const store = new Map<string, unknown>([['guard', initial]])
      const w = world(on, [], { store })
      await $.session.start({ ...session, isInteractive: false })
      await $.turn.complete(turn())
      await clock.advance(3 * HOUR)
      await $.command.run(run('cache-tax', 'guard default'))
      expect(store.has('guard')).toBe(false)
      expect((await $.prompt.submit({ ...prompt('hi'), origin: { kind: 'sdk' } })).drop).toBe(undefined)
      expect(w.entered).toEqual(['hi'])
    })
  }

  for (const interactive of [false, true]) {
    test(`an SDK host can answer the guard dialog (interactive ${interactive})`, { options: { headless: 'guard' } }, async ($, on) => {
      const clock = mock.clock(on, { now: START })
      const w = world(on, [])
      const asked = answering(on, 'Send anyway ($4.01)')
      await $.session.start({ ...session, isInteractive: interactive })
      await $.turn.complete(turn())
      await clock.advance(3 * HOUR)
      expect((await $.prompt.submit({ ...prompt('hi'), origin: { kind: 'sdk' } })).drop).toBe(undefined)
      expect(asked.length).toBe(1)
      expect(w.entered).toEqual(['hi'])
    })
  }

  test('the send option still asks an interactive SDK-origin prompt', { options: { headless: 'send' } }, async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const w = world(on, [])
    const asked = answering(on, null)
    await $.session.start(session)
    await $.turn.complete(turn())
    await clock.advance(3 * HOUR)
    expect((await $.prompt.submit({ ...prompt('hi'), origin: { kind: 'sdk' } })).drop).toMatch(/^cache-tax:/)
    expect(asked.length).toBe(1)
    expect(w.entered).toEqual([])
  })

  for (const persisted of [false, true]) {
    test(`an explicit refuse at any price overrides send (persisted ${persisted})`, { options: { headless: 'send' } }, async ($, on) => {
      const clock = mock.clock(on, { now: START })
      const store = new Map<string, unknown>(persisted ? [['guard', 'refuse']] : [])
      const w = world(on, [], { store })
      await $.session.start({ ...session, isInteractive: false })
      if (!persisted) await $.command.run(run('cache-tax', 'guard refuse'))
      await $.turn.complete(turn())
      await clock.advance(3 * HOUR)
      expect((await $.prompt.submit({ ...prompt('hi'), origin: { kind: 'sdk' } })).drop).toMatch(/Headless prompts: send is overridden by guard refuse/)
      expect(w.entered).toEqual([])
    })
  }
  for (const headless of [undefined, 'guard', 'unknown']) {
    test(`headless ${String(headless)} preserves refusal and logs the reason`, { options: headless === undefined ? {} : { headless } }, async ($, on) => {
      const clock = mock.clock(on, { now: START })
      const w = world(on, [])
      await $.session.start({ ...session, isInteractive: false })
      await $.turn.complete(turn())
      await clock.advance(3 * HOUR)
      const r = await $.prompt.submit({ ...prompt('hi'), origin: { kind: 'sdk' } })
      expect(r.drop).toMatch(/cache-tax: the prompt cache went cold/)
      expect(w.logs.at(-1)).toBe(r.drop)
      expect(w.entered).toEqual([])
    })
  }

  for (const kind of ['composer', 'bridge', 'unclassified'] as const) {
    test(`headless send keeps ${kind} prompts guarded`, { options: { headless: 'send' } }, async ($, on) => {
      const clock = mock.clock(on, { now: START })
      const w = world(on, [])
      await $.session.start({ ...session, isInteractive: false })
      await $.turn.complete(turn())
      await clock.advance(3 * HOUR)
      expect((await $.prompt.submit({ ...prompt('hi'), origin: { kind } })).drop).toMatch(/^cache-tax:/)
      expect(w.entered).toEqual([])
    })
  }

  for (const [floor, model, refused] of [[4, 'claude-fable-5-1', true], [5, 'claude-fable-5-1', false], [5, 'unknown', true]] as const) {
    test(`headless send honors floor ${floor} on ${model}`, { options: { headless: 'send' } }, async ($, on) => {
      const clock = mock.clock(on, { now: START })
      const w = world(on, [], { model })
      await $.session.start({ ...session, isInteractive: false })
      await $.turn.complete(turn({ usage: usage({ model }) }))
      await $.command.run(run('cache-tax', `guard refuse ${floor}`))
      await clock.advance(3 * HOUR)
      const r = await $.prompt.submit({ ...prompt('hi'), origin: { kind: 'sdk' } })
      expect(Boolean(r.drop)).toBe(refused)
      expect(w.entered.length).toBe(refused ? 0 : 1)
    })
  }

  test('an opted-in headless run keeps the stored refusal resend path', { options: { headless: 'send' } }, async ($, on) => {
    mock.clock(on, { now: 10 * HOUR })
    const store = new Map<string, unknown>([['guard', 4], ['acked:S1', 8 * HOUR]])
    const w = world(on, [], { store })
    await $.session.start({ ...session, isInteractive: false })
    await $.classic.SessionStart({ session_id: 'S1', source: 'resume', seconds_since_last_response: 7200, context_tokens: 200000 })
    expect((await $.prompt.submit({ ...prompt('hi'), origin: { kind: 'sdk' } })).drop).toBe(undefined)
    expect(w.entered).toEqual(['hi'])
    expect(store.has('acked:S1')).toBe(false)
  })

  test('an opted-in cold headless SDK prompt is sent and scored', { options: { headless: 'send' } }, async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const w = world(on, [])
    await $.session.start({ ...session, isInteractive: false })
    await $.turn.complete(turn())
    await clock.advance(3 * HOUR)
    const r = await $.prompt.submit({ ...prompt('hi'), origin: { kind: 'sdk' } })
    expect(r.drop).toBe(undefined)
    expect(w.entered).toEqual(['hi'])
    expect(w.logs.at(-1)).toMatch(/Sending anyway, since Headless prompts is set to send/)
    await $.turn.complete(turn({ usage: usage({ cache_read_input_tokens: 0, cache_creation_input_tokens: 200000 }) }))
    expect((await $.command.run(run('cache-tax', ''))).text).toMatch(/Session: 1 cold write paid/)
  })

  for (const kind of ['task-notification', 'scheduled-trigger', 'peer', 'peer-send-message', 'observer'] as const) {
    test(`a cold ${kind} prompt is sent and scored, and the next typed prompt is still refused`, async ($, on) => {
      const clock = mock.clock(on, { now: START })
      const w = world(on, [])
      await $.session.start(session)
      await $.turn.complete(turn())
      await clock.advance(3 * HOUR)
      const r = await $.prompt.submit({ text: 'agent finished', wait: false, origin: { kind } })
      expect(r.drop).toBe(undefined)
      expect(w.entered).toEqual(['agent finished'])
      expect(w.logs.at(-1)).toMatch(new RegExp(`Sending anyway, since this ${kind} prompt cannot be sent again`))
      await $.turn.complete(turn({ usage: usage({ cache_read_input_tokens: 0, cache_creation_input_tokens: 200000 }) }))
      expect((await $.command.run(run('cache-tax', ''))).text).toMatch(/Session: 1 cold write paid/)
      await $.command.run(run('keepwarm', 'off'))
      await clock.advance(3 * HOUR)
      expect((await $.prompt.submit(prompt('hi'))).drop).toMatch(/^cache-tax: the prompt cache went cold/)
    })
  }

  for (const origin of [
    { kind: 'bridge' }, { kind: 'sdk' }, { kind: 'unclassified' }, { kind: 'slack-ping' },
    { kind: 'channel', server: 'telegram' }, { kind: 'auto-continuation' },
  ] satisfies PromptSubmitInput['origin'][]) {
    test(`a cold ${origin.kind} prompt, which a person may have sent, is refused like a typed one`, async ($, on) => {
      const clock = mock.clock(on, { now: START })
      world(on, [])
      await $.session.start(session)
      await $.turn.complete(turn())
      await clock.advance(3 * HOUR)
      expect((await $.prompt.submit({ text: 'hi', wait: false, origin })).drop).toMatch(/^cache-tax:/)
    })
  }
})

describe('ping failures', () => {
  test('after a restart with nothing to fork, the window waits for the next turn instead of stopping', async ($, on) => {
    const clock = mock.clock(on, { now: 10 * HOUR })
    const store = new Map<string, unknown>([['deadline:S1', 13 * HOUR]])
    const w = world(on, [{ isAnswered: false, reason: 'nothing-to-fork' }, warm], { store })
    await $.session.start(session)
    await $.classic.SessionStart({ session_id: 'S1', source: 'resume', seconds_since_last_response: 40 * 60, context_tokens: 200000 })
    await clock.advance(10 * MIN)
    expect(w.forks.length).toBe(1)
    expect(w.status.at(-1)).toBe('keepwarm 2h50m left · nothing to fork yet, first ping after the next turn · 200k tokens · 1h rewrite up to $4.00')
    expect(w.logs.filter(l => /nothing to fork yet/.test(l)).length).toBe(1)
    expect(store.get('deadline:S1')).toBe(13 * HOUR)
    await clock.advance(HOUR)
    expect(w.forks.length).toBe(1)
    expect(w.logs.filter(l => /nothing to fork yet/.test(l)).length).toBe(1)
    await $.turn.complete(turn())
    await clock.advance(50 * MIN)
    expect(w.forks.length).toBe(2)
    expect(w.status.at(-1)).toMatch(/ping in 50m · last ping read 200k/)
  })

  for (const status of [429, 529, 500, null]) {
    test(`an API error ${status} is retried and the loop goes on once a ping lands`, async ($, on) => {
      const clock = mock.clock(on, { now: START })
      const w = world(on, [{ isAnswered: false, reason: 'api-error', status, error: 'rate_limit', usage: noTokens }, warm, warm])
      await $.session.start(session)
      await $.turn.complete(turn())
      await $.command.run(run('keepwarm', '3h'))
      await clock.advance(50 * MIN)
      expect(w.forks.length).toBe(1)
      expect(w.status.at(-1)).toBe('keepwarm 2h10m left · API busy, ping retry 1 of 3 · 201k tokens · 1h rewrite up to $4.01')
      await clock.advance(MIN)
      expect(w.forks.length).toBe(2)
      expect(w.status.at(-1)).toMatch(/ping in 50m · last ping read 200k/)
      await clock.advance(50 * MIN)
      expect(w.forks.length).toBe(3)
    })
  }

  test('a lasting 429 stops after three retries, before the cache goes cold', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const w = world(on, [busy, busy, busy, busy])
    await $.session.start(session)
    await $.turn.complete(turn())
    await $.command.run(run('keepwarm', '3h'))
    await clock.advance(57 * MIN)
    expect(w.forks.length).toBe(4)
    expect(w.status.at(-1)).toBe('keepwarm stopped: the API call failed (429) after 3 retries')
    await clock.advance(2 * HOUR)
    expect(w.forks.length).toBe(4)
  })

  test('a retry that would land within a minute of the cache going cold is not tried', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const w = world(on, [busy])
    await $.session.start(session)
    await $.turn.complete(turn())
    await $.command.run(run('keepwarm', '3h every 58m'))
    await clock.advance(58 * MIN)
    expect(w.forks.length).toBe(1)
    expect(w.status.at(-1)).toBe('keepwarm stopped: the API call failed (429)')
  })
})

describe('stale and late ping results', () => {
  // The tsconfig loads no DOM or Node types; the runtime has a real setTimeout to let a released fork finish.
  const realTimer = globalThis as unknown as { setTimeout(fn: () => void, ms: number): unknown }
  const settle = () => new Promise<void>(r => { realTimer.setTimeout(r, 20) })
  const gated = () => {
    let release = () => {}
    return { gate: () => new Promise<void>(r => { release = r }), release: () => release() }
  }

  test('a 429 that lands after a compaction schedules no retry', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const g = gated()
    const w = world(on, [busy], { gate: g.gate })
    await $.session.start(session)
    await $.turn.complete(turn())
    await $.command.run(run('keepwarm', '3h'))
    await clock.advance(50 * MIN)
    expect(w.forks.length).toBe(1)
    await $.session.compact({ trigger: 'manual', messages: [{ role: 'user', text: 'summary', toolUses: [] }] })
    g.release()
    await settle()
    await clock.advance(5 * MIN)
    expect(w.forks.length).toBe(1)
    expect(w.status.at(-1)).toBe('keepwarm 2h05m left · waiting for the first turn after compaction')
  })

  test('a ping still out for another conversation does not show as sent in a cold one resumed meanwhile', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const store = new Map<string, unknown>([['always', true]])
    let sid = 'S1'
    let release = () => {}
    const w = world(on, [warm], { store, sid: () => sid, gate: async () => { if (w.forks.length === 1) await new Promise<void>(r => { release = r }) } })
    await $.session.start(session)
    await $.turn.complete(turn())
    await clock.advance(50 * MIN)
    expect(w.forks.length).toBe(1)
    sid = 'S2'
    await $.classic.SessionStart({ session_id: 'S2', source: 'resume', seconds_since_last_response: 62 * 60, context_tokens: 52000, prompt_cache_likely_expired: true })
    expect(w.status.at(-1)).toMatch(/^keepwarm paused · cold now, no pings until the next turn · window ends in 6h00m/)
    release()
    await settle()
    expect(w.status.at(-1)).toMatch(/^keepwarm paused · cold now, no pings until the next turn · window ends in 6h00m/)
    expect(w.forks.length).toBe(1)
  })

  test('a 429 that lands after /clear with always on leaves the new window alone', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const store = new Map<string, unknown>([['always', true]])
    let sid = 'S1'
    const g = gated()
    const w = world(on, [busy], { store, sid: () => sid, gate: g.gate })
    await $.session.start(session)
    await $.turn.complete(turn())
    await clock.advance(50 * MIN)
    expect(w.forks.length).toBe(1)
    sid = 'S2'
    await $.classic.SessionStart({ source: 'clear' })
    g.release()
    await settle()
    expect(store.get('deadline:S2')).toBe(START + 50 * MIN + 6 * HOUR)
    expect(w.status.at(-1)).toBe('keepwarm 6h00m left · waiting for the first turn')
  })

  test('nothing to fork that lands after a turn does not hold the next ping', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const g = gated()
    const w = world(on, [nothing, warm], { gate: async () => { if (w.forks.length === 1) await g.gate() } })
    await $.session.start(session)
    await $.turn.complete(turn())
    await $.command.run(run('keepwarm', '3h'))
    await clock.advance(50 * MIN)
    await $.turn.complete(turn())
    g.release()
    await settle()
    await clock.advance(50 * MIN)
    expect(w.forks.length).toBe(2)
    expect(w.status.at(-1)).toMatch(/ping in 50m · last ping read 200k/)
  })

  test('a retry whose timer fires inside the last minute is not sent', async ($, on) => {
    let now = START
    const timers: Array<() => void> = []
    on('clock.now', () => ({ value: now }))
    on('clock.after', () => new Promise<{ value: void }>(r => { timers.push(() => r({ value: undefined })) }))
    const w = world(on, [busy, warm])
    await $.session.start(session)
    await $.turn.complete(turn())
    await $.command.run(run('keepwarm', '3h'))
    now += 50 * MIN
    timers.at(-1)?.()
    await settle()
    expect(w.forks.length).toBe(1)
    expect(w.status.at(-1)).toBe('keepwarm 2h10m left · API busy, ping retry 1 of 3 · 201k tokens · 1h rewrite up to $4.01')
    // The host slept through the retry's one-minute slot and wakes 30 seconds before the cache goes cold.
    now += 9.5 * 60 * 1000
    timers.at(-1)?.()
    await settle()
    expect(w.forks.length).toBe(1)
    expect(w.status.at(-1)).toBe('keepwarm stopped: the API call failed (429) after 1 retry')
  })
})

describe('price edge cases', () => {
  test('Claude Haiku 3.5 by display name takes the Haiku 3.5 row', async ($, on) => {
    mock.clock(on, { now: START })
    world(on, [], { live: { tokens: 200000 } })
    await $.session.start(session)
    await $.turn.complete(turn({ usage: usage({ model: 'Claude Haiku 3.5' }) }))
    expect((await $.command.run(run('cache-tax', ''))).text).toMatch('Cold cost: $0.32 to re-write it (warm turn $0.02)')
  })

  test('without step usage, a Haiku 5.5 comeback is priced at the tier of the context it re-sent', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    world(on, [])
    await $.session.start(session)
    await $.command.run(run('cache-tax', 'guard warn'))
    await $.turn.complete(turn({ usage: usage({ model: 'claude-haiku-5-5', cache_read_input_tokens: 0, cache_creation_input_tokens: 99000 }) }))
    await clock.advance(2 * HOUR)
    // Two requests summed: the 99k comeback write under 100k, then a step that crossed it.
    await $.turn.complete(turn({ usage: usage({ model: 'claude-haiku-5-5', cache_read_input_tokens: 0, cache_creation_input_tokens: 100500 }) }))
    expect((await $.command.run(run('cache-tax', ''))).text).toMatch(/Session: 1 cold write paid, \$0\.02/)
  })
})

describe('cold-write receipt evidence', () => {
  test('a refused ping with zero usage adds no receipt before a billed retry', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    world(on, [busy, warm])
    await $.session.start(session)
    await $.turn.complete(turn())
    await $.command.run(run('keepwarm', '90m'))
    await clock.advance(50 * MIN)
    expect((await $.command.run(run('cache-tax', ''))).text).toContain('0 ping receipts, ~$0.00')
    await clock.advance(MIN)
    expect((await $.command.run(run('cache-tax', ''))).text).toContain('1 ping receipt, ~$0.05')
  })

  test('the session card totals main turns once, excludes subagents and resets on clear', async ($, on) => {
    mock.clock(on, { now: START })
    const stepUsage = usage({ cache_read_input_tokens: 120, cache_creation_input_tokens: 20 })
    world(on, [], { steps: [stepUsage, stepUsage] })
    await $.session.start(session)
    for (const index of [0, 1]) {
      for await (const event of $.turn.step({ turnId: 'multi', index, model: stepUsage.model, messageCount: 3 })) void event
    }
    await $.turn.complete(turn({ turnId: 'multi', usage: usage({ cache_read_input_tokens: 240, cache_creation_input_tokens: 40 }) }))
    await $.turn.complete(turn({ usage: stepUsage }))
    await $.turn.complete(turn({ agentId: 'child', usage: stepUsage }))
    const cardText = async () => (await $.command.run(run('cache-tax', ''))).text
    expect(await cardText()).toContain('Main cache: 360 tokens read, 60 written')
    await $.session.compact({ trigger: 'manual', messages: [{ role: 'user', text: 'summary', toolUses: [] }] })
    expect(await cardText()).toContain('Main cache: 360 tokens read, 60 written')
    await $.classic.SessionStart({ source: 'clear' })
    expect(await cardText()).toContain('Main cache: 0 tokens read, 0 written')
  })

  test('clearing during the main turn usage read cannot credit the new conversation', async ($, on) => {
    mock.clock(on, { now: START })
    const entered = latch(), release = latch()
    let hold = false
    world(on, [], { usageGate: async () => { if (hold) { entered.open(); await release.wait } } })
    await $.session.start(session)
    hold = true
    const finishing = $.turn.complete(turn())
    await entered.wait
    hold = false
    await $.session.end({ reason: 'clear', sessionId: 'S1', resume: { id: 'S1' } })
    release.open()
    await finishing
    expect((await $.command.run(run('cache-tax', ''))).text).toContain('Main cache: 0 tokens read, 0 written')
  })

  for (const action of ['turn', 'off', 'clear'] as const) {
    test(`a warming receipt arriving after ${action} belongs to its original conversation`, async ($, on) => {
      const clock = mock.clock(on, { now: START })
      const entered = latch(), release = latch()
      world(on, [warm], { gate: async () => { entered.open(); await release.wait } })
      await $.session.start(session)
      await $.turn.complete(turn())
      await $.command.run(run('keepwarm', '90m'))
      const ping = clock.advance(50 * MIN)
      await entered.wait
      if (action === 'turn') await $.turn.complete(turn())
      if (action === 'off') await $.command.run(run('keepwarm', 'off'))
      if (action === 'clear') await $.classic.SessionStart({ source: 'clear' })
      release.open()
      await ping
      const card = (await $.command.run(run('cache-tax', ''))).text
      expect(card).toContain(action === 'clear' ? '0 ping receipts, ~$0.00' : '1 ping receipt, ~$0.05')
    })
  }

  test('the card prices a billed failed fork and keeps unknown rates out of the total', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    let model = 'claude-fable-5-1'
    world(on, [{ isAnswered: false, reason: 'empty-reply', usage: { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 200000, cache_creation_input_tokens: 0 } }, warm], { model: () => model })
    await $.session.start(session)
    await $.turn.complete(turn())
    await $.command.run(run('keepwarm', '90m'))
    await clock.advance(50 * MIN)
    expect((await $.command.run(run('cache-tax', ''))).text).toContain('1 ping receipt, ~$0.05')
    model = 'unpriced-test-model'
    await $.turn.complete(turn({ usage: usage({ model }) }))
    await $.command.run(run('keepwarm', '90m'))
    await clock.advance(50 * MIN)
    expect((await $.command.run(run('cache-tax', ''))).text).toContain('2 ping receipts, ~$0.05 plus 1 unpriced')
  })

  const step = async ($: Parameters<TestBody>[0], index: number) => {
    for await (const c of $.turn.step({ turnId: 'comeback', index, model: 'claude-fable-5-1', messageCount: 4 })) void c
  }

  for (const perRequest of [false, true]) {
    for (const written of [500, 60000, 200000]) {
      test(`${perRequest ? 'per-request' : 'aggregate'}: a guarded resend reading the prefix does not score ${written} new tokens`, async ($, on) => {
        const clock = mock.clock(on, { now: START })
        const receipt = usage({ cache_creation_input_tokens: written })
        const store = new Map<string, unknown>()
        const w = world(on, [warm], { store, steps: perRequest ? [receipt] : [] })
        await $.session.start(session)
        await $.turn.complete(turn())
        await clock.advance(3 * HOUR)
        expect((await $.prompt.submit(prompt('continue'))).drop).toMatch(/Send it again/)
        expect((await $.prompt.submit(prompt('continue'))).drop).toBe(undefined)
        if (perRequest) await step($, 0)
        await $.turn.complete(turn({ usage: receipt }))
        expect((await $.command.run(run('cache-tax', ''))).text).toMatch(/Session: 0 cold writes paid/)
        expect((await $.command.run(run('keepwarm', 'status'))).text).toBe('keepwarm is off')
        expect(store.has('deadline:S1')).toBe(false)
        expect(w.logs).toEqual(['No cold rewrite was detected in the reported usage. No automatic warming window was opened; /keepwarm to arm one.'])
        await clock.advance(50 * MIN)
        expect(w.forks.length).toBe(0)
      })
    }

    test(`${perRequest ? 'per-request' : 'aggregate'}: a partial rewrite counts only the uncached prior context`, async ($, on) => {
      const clock = mock.clock(on, { now: START })
      const receipt = usage({ cache_read_input_tokens: 160000, cache_creation_input_tokens: 60000 })
      const w = world(on, [], { live: { tokens: 200000 }, steps: perRequest ? [receipt] : [] })
      await $.session.start(session)
      await $.turn.complete(turn())
      await clock.advance(3 * HOUR)
      await $.prompt.submit(prompt('continue'))
      await $.prompt.submit(prompt('continue'))
      if (perRequest) await step($, 0)
      await $.turn.complete(turn({ usage: receipt }))
      expect(w.logs.at(-1)).toMatch(/^cold write of 40k tokens paid \(\$0\.80\)/)
      expect((await $.command.run(run('cache-tax', ''))).text).toMatch(/Session: 1 cold write paid/)
      expect((await $.command.run(run('keepwarm', 'status'))).text).toMatch(/^keepwarm 3h00m left/)
    })
  }

  test('an unguarded full cache hit with a large paste is not a rewrite', async ($, on) => {
    mock.clock(on, { now: START })
    const receipt = usage({ cache_creation_input_tokens: 200000 })
    const w = world(on, [], { steps: [receipt] })
    await $.session.start(session)
    await $.turn.complete(turn())
    await step($, 0)
    await $.turn.complete(turn({ usage: receipt }))
    expect(w.logs).toEqual([])
    expect((await $.command.run(run('cache-tax', ''))).text).toMatch(/Session: 0 cold writes paid/)
  })

  test('later cache reads cannot hide the first request rewriting the prefix', async ($, on) => {
    mock.clock(on, { now: START })
    const cold = usage({ cache_read_input_tokens: 0, cache_creation_input_tokens: 220000 })
    const w = world(on, [], { live: { tokens: 200000 }, steps: [cold, usage({ cache_creation_input_tokens: 60000 })] })
    await $.session.start(session)
    await $.turn.complete(turn())
    await step($, 0)
    await step($, 1)
    await $.turn.complete(turn({ usage: usage({ cache_creation_input_tokens: 280000 }) }))
    expect(w.logs.at(-1)).toMatch(/^cold write of 200k tokens paid \(\$4\.00\)/)
    expect((await $.command.run(run('cache-tax', ''))).text).toMatch(/Session: 1 cold write paid/)
  })

  test('each rewrite uses its own model and prompt tier, and a warm unpriced step adds nothing', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const first = usage({ model: 'claude-haiku-5-5', cache_read_input_tokens: 0, cache_creation_input_tokens: 99000 })
    const second = usage({ model: 'claude-haiku-5-5', cache_read_input_tokens: 50000, cache_creation_input_tokens: 60000 })
    const w = world(on, [], { live: { tokens: 99000 }, steps: [first, second, usage({ model: 'unpriced' })] })
    await $.session.start(session)
    await $.turn.complete(turn())
    await clock.advance(2 * HOUR)
    await step($, 0)
    await step($, 1)
    await step($, 2)
    await $.turn.complete(turn({ usage: usage({ cache_read_input_tokens: 250000, cache_creation_input_tokens: 159500 }) }))
    // 99k at $0.20/MTok, then 49k at $1/MTok. The rest is new content.
    expect(w.logs.at(-1)).toMatch(/^cold write of 148k tokens paid \(\$0\.07\)/)
  })

  test('a rewrite without a price row is not repriced using the final model', async ($, on) => {
    mock.clock(on, { now: START })
    const w = world(on, [], { steps: [usage({ model: 'unpriced', cache_read_input_tokens: 0, cache_creation_input_tokens: 200000 })] })
    await $.session.start(session)
    await $.turn.complete(turn())
    await step($, 0)
    await $.turn.complete(turn({ usage: usage({ cache_read_input_tokens: 0, cache_creation_input_tokens: 200000 }) }))
    expect(w.logs.at(-1)).toMatch(/^cold write of 200k tokens paid \(n\/a\)/)
    expect((await $.command.run(run('cache-tax', ''))).text).toMatch(/1 cold write paid, no price row/)
  })

  test('a step completing after clear cannot add its receipt to the next conversation', async ($, on) => {
    mock.clock(on, { now: START })
    let sid = 'S1'
    let release = () => {}
    let opened = () => {}
    const held = new Promise<void>(resolve => { opened = resolve })
    const w = world(on, [], { sid: () => sid, steps: [usage({ cache_read_input_tokens: 0, cache_creation_input_tokens: 200000 })], stepGate: async () => {
      await new Promise<void>(resolve => { release = resolve; opened() })
    } })
    await $.session.start(session)
    await $.turn.complete(turn())
    const pending = step($, 0)
    await held
    await $.session.end({ reason: 'clear', sessionId: 'S1', resume: { id: 'S1' } })
    sid = 'S2'
    await $.command.run(run('keepwarm', 'status'))
    await $.turn.complete(turn())
    release()
    await pending
    await $.turn.complete(turn())
    expect(w.logs).toEqual([])
    expect((await $.command.run(run('cache-tax', ''))).text).toMatch(/Session: 0 cold writes paid/)
  })

  test('clear during the context read drops the old completion and its automatic window', async ($, on) => {
    mock.clock(on, { now: START })
    let hold = false
    let release = () => {}
    let opened = () => {}
    const held = new Promise<void>(resolve => { opened = resolve })
    const w = world(on, [], { usageGate: async () => {
      if (hold) {
        hold = false
        await new Promise<void>(resolve => { release = resolve; opened() })
      }
    } })
    await $.session.start(session)
    await $.turn.complete(turn())
    hold = true
    const pending = $.turn.complete(turn({ usage: usage({ cache_read_input_tokens: 0, cache_creation_input_tokens: 200000 }) }))
    await held
    await $.session.end({ reason: 'clear', sessionId: 'S1', resume: { id: 'S1' } })
    release()
    await pending
    expect(w.logs).toEqual([])
    expect((await $.command.run(run('cache-tax', ''))).text).toMatch(/Session: 0 cold writes paid/)
    expect((await $.command.run(run('keepwarm', 'status'))).text).toBe('keepwarm is off')
    expect((await $.command.run(run('cache-tax', ''))).text).toMatch(/Context: 0 tokens/)
  })

  for (const mode of ['manual', 'always', 'disabled', 'stopped'] as const) {
    test(`a guarded hit reports the ${mode} warming state without promising an automatic window`, { options: { autoWarm: mode === 'disabled' ? 'off' : 'on' } }, async ($, on) => {
      const clock = mock.clock(on, { now: START })
      const w = world(on, [])
      await $.session.start(session)
      await $.turn.complete(turn())
      if (mode === 'stopped') await $.command.run(run('keepwarm', '3h'))
      await clock.advance(3 * HOUR)
      await $.prompt.submit(prompt('continue'))
      await $.prompt.submit(prompt('continue'))
      if (mode === 'manual') await $.command.run(run('keepwarm', '90m'))
      else if (mode === 'always') await $.command.run(run('keepwarm', 'always 2h'))
      await $.turn.complete(turn())
      const outcome = mode === 'manual' ? 'The existing keepwarm window remains armed for up to 1h30m; it was not extended for a cold write.'
        : mode === 'always' ? 'Always keeps keepwarm armed for up to 2h00m.'
          : mode === 'stopped' ? 'Keepwarm remains stopped: the engine did not send the ping, either the snapshot was cold or the API call failed. No automatic warming window was opened.'
            : 'Auto keepwarm is off; keepwarm stays off.'
      expect(w.logs.at(-1)).toBe(`No cold rewrite was detected in the reported usage. ${outcome}`)
      expect((await $.command.run(run('cache-tax', ''))).text).toMatch(/Session: 0 cold writes paid/)
      expect((await $.command.run(run('keepwarm', 'status'))).text).toMatch(mode === 'disabled' ? /^keepwarm is off$/ : mode === 'stopped' ? /^keepwarm stopped:/ : mode === 'always' ? /^keepwarm 2h00m left/ : /^keepwarm 1h30m left/)
    })
  }

  for (const seatBeforeRelease of [false, true]) {
    test(`clear during the automatic window clock read cannot arm ${seatBeforeRelease ? 'the replacement session' : 'the unseated conversation'}`, async ($, on) => {
      let hold = false
      let reads = 0
      let sid = 'S1'
      let release = () => {}
      let opened = () => {}
      const held = new Promise<void>(resolve => { opened = resolve })
      on('clock.now', async () => {
        if (hold && ++reads === 2) {
          hold = false
          await new Promise<void>(resolve => { release = resolve; opened() })
        }
        return { value: START }
      })
      on('clock.after', () => new Promise<{ value: void }>(() => {}))
      on('clock.every', () => new Promise<{ value: void }>(() => {}))
      const store = new Map<string, unknown>()
      const w = world(on, [], { store, sid: () => sid })
      await $.session.start(session)
      await $.turn.complete(turn())
      hold = true
      const pending = $.turn.complete(turn({ usage: usage({ cache_read_input_tokens: 0, cache_creation_input_tokens: 200000 }) }))
      await held
      await $.session.end({ reason: 'clear', sessionId: 'S1', resume: { id: 'S1' } })
      sid = 'S2'
      if (seatBeforeRelease) await $.classic.SessionStart({ source: 'clear', session_id: sid })
      release()
      await pending
      if (!seatBeforeRelease) await $.classic.SessionStart({ source: 'clear', session_id: sid })
      expect((await $.command.run(run('keepwarm', 'status'))).text).toBe('keepwarm is off')
      expect((await $.command.run(run('cache-tax', ''))).text).toMatch(/Session: 0 cold writes paid/)
      expect(store.has('deadline:S1')).toBe(false)
      expect(store.has('deadline:S2')).toBe(false)
      expect(w.logs).toEqual([])
    })
  }

  for (const stage of ['period reset', 'period write', 'deadline write'] as const) {
    for (const seatBeforeRelease of [false, true]) {
      test(`clear during the automatic window ${stage} cannot arm ${seatBeforeRelease ? 'the replacement session' : 'the unseated conversation'}`, async ($, on) => {
        const clock = mock.clock(on, { now: START })
        let sid = 'S1'
        let hold = false
        let release = () => {}
        let opened = () => {}
        const held = new Promise<void>(resolve => { opened = resolve })
        const store = new Map<string, unknown>(stage === 'period write' ? [['deadline:S1', START + HOUR], ['every:S1', MIN]] : [])
        const deadlineWrites: string[] = []
        const clearing = latch()
        const w = world(on, [warm], { store, sid: () => sid, storeGate: async (op, key) => {
          if (op === 'delete' && key === 'acked:S1') clearing.open()
          if (op === 'set' && key.startsWith('deadline:')) deadlineWrites.push(key)
          const target = stage === 'deadline write' ? op === 'set' && key === 'deadline:S1'
            : op === (stage === 'period write' ? 'set' : 'delete') && key === 'every:S1'
          if (hold && target) {
            hold = false
            await new Promise<void>(resolve => { release = resolve; opened() })
          }
        } })
        await $.session.start(session)
        await $.turn.complete(turn())
        hold = true
        const pending = $.turn.complete(turn({ usage: usage({ cache_read_input_tokens: 0, cache_creation_input_tokens: 200000 }) }))
        await held
        const end = $.session.end({ reason: 'clear', sessionId: 'S1', resume: { id: 'S1' } })
        await clearing.wait
        sid = 'S2'
        if (seatBeforeRelease) await $.classic.SessionStart({ source: 'clear', session_id: sid })
        release()
        await Promise.all([end, pending])
        if (!seatBeforeRelease) await $.classic.SessionStart({ source: 'clear', session_id: sid })
        expect((await $.command.run(run('keepwarm', 'status'))).text).toBe('keepwarm is off')
        expect((await $.command.run(run('cache-tax', ''))).text).toMatch(/Session: 0 cold writes paid/)
        expect(deadlineWrites.filter(key => key !== 'deadline:S1')).toEqual([])
        expect(store.has('deadline:')).toBe(false)
        expect(store.has('deadline:S2')).toBe(false)
        expect(w.logs).toEqual([])
        await $.turn.complete(turn())
        await clock.advance(50 * MIN)
        expect(w.forks).toEqual([])
      })
    }
  }

  test('a stale automatic deadline write cannot erase a replacement manual window with the same deadline', async ($, on) => {
    const clearing = latch()
    const clock = mock.clock(on, { now: START })
    let sid = 'S1'
    let hold = false
    let release = () => {}
    let opened = () => {}
    const held = new Promise<void>(resolve => { opened = resolve })
    const store = new Map<string, unknown>()
    const w = world(on, [warm], { store, sid: () => sid, storeGate: async (op, key) => {
      if (op === 'delete' && key === 'acked:S1') clearing.open()
      if (hold && op === 'set' && key === 'deadline:S1') {
        hold = false
        await new Promise<void>(resolve => { release = resolve; opened() })
      }
    } })
    await $.session.start(session)
    await $.turn.complete(turn())
    hold = true
    const pending = $.turn.complete(turn({ usage: usage({ cache_read_input_tokens: 0, cache_creation_input_tokens: 200000 }) }))
    await held
    const end = $.session.end({ reason: 'clear', sessionId: 'S1', resume: { id: 'S1' } })
    await clearing.wait
    sid = 'S2'
    await $.classic.SessionStart({ source: 'clear', session_id: sid })
    await $.command.run(run('keepwarm', '3h'))
    expect(store.get('deadline:S2')).toBe(START + 3 * HOUR)
    release()
    await Promise.all([end, pending])
    expect(store.get('deadline:S2')).toBe(START + 3 * HOUR)
    expect((await $.command.run(run('keepwarm', 'status'))).text).toMatch(/^keepwarm 3h00m left/)
    await $.turn.complete(turn())
    await clock.advance(50 * MIN)
    expect(w.forks).toEqual([0])
  })
})

describe('per-request pricing and window extension', () => {
  const settle = () => new Promise<void>(r => { (globalThis as unknown as { setTimeout(fn: () => void, ms: number): unknown }).setTimeout(r, 20) })
  const haiku = (read: number, write: number) => usage({ model: 'claude-haiku-5-5', cache_read_input_tokens: read, cache_creation_input_tokens: write })
  const step = async ($: Parameters<TestBody>[0], index: number) => {
    for await (const c of $.turn.step({ turnId: 'comeback', index, model: 'claude-haiku-5-5', messageCount: 2 })) void c
  }

  test('a Haiku 5.5 comeback request over 100k is priced at the long tier though the context before was under it', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    world(on, [], { steps: [haiku(0, 101000)] })
    await $.session.start(session)
    await $.command.run(run('cache-tax', 'guard warn'))
    await $.turn.complete(turn({ usage: haiku(0, 99000) }))
    await clock.advance(2 * HOUR)
    await step($, 0)
    await $.turn.complete(turn({ usage: haiku(0, 101000) }))
    expect((await $.command.run(run('cache-tax', ''))).text).toMatch(/Session: 1 cold write paid, \$0\.10/)
  })

  test('a long warm turn whose requests together write half the context is no cold write', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const w = world(on, [], { steps: Array.from({ length: 30 }, () => usage({ cache_creation_input_tokens: 5000 })) })
    await $.session.start(session)
    await $.command.run(run('cache-tax', 'guard warn'))
    await $.turn.complete(turn())
    await clock.advance(37 * MIN)
    for (let i = 0; i < 30; i++) await step($, i)
    // Thirty requests that each read the 200k context and write 5k of new tool output sum to 150k, three quarters of it.
    await $.turn.complete(turn({ usage: usage({ cache_read_input_tokens: 30 * 200000, cache_creation_input_tokens: 150000 }) }))
    expect(w.logs).toEqual([])
    expect((await $.command.run(run('cache-tax', ''))).text).toMatch(/Session: 0 cold writes paid/)
  })

  test('a Haiku 5.5 comeback does not count later new content at the long tier as a rewrite', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    world(on, [], { steps: [haiku(0, 99000), haiku(99000, 60000)] })
    await $.session.start(session)
    await $.command.run(run('cache-tax', 'guard warn'))
    await $.turn.complete(turn({ usage: haiku(0, 99000) }))
    await clock.advance(2 * HOUR)
    await step($, 0)
    await step($, 1)
    // The 99k rewrite costs $0.0198. The later 60k is new content beside a full cache hit.
    await $.turn.complete(turn({ usage: haiku(99000, 159000) }))
    expect((await $.command.run(run('cache-tax', ''))).text).toMatch(/Session: 1 cold write paid, \$0\.02/)
  })

  test('a ping out when /keepwarm extends the window still counts', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    let release = () => {}
    const w = world(on, [warm, warm], { gate: async () => { if (w.forks.length === 1) await new Promise<void>(r => { release = r }) } })
    await $.session.start(session)
    await $.turn.complete(turn())
    await $.command.run(run('keepwarm', '3h'))
    await clock.advance(50 * MIN)
    expect(w.forks.length).toBe(1)
    await $.command.run(run('keepwarm', '6h'))
    release()
    await settle()
    expect(w.status.at(-1)).toMatch(/ping in 50m · last ping read 200k/)
    await clock.advance(50 * MIN)
    expect(w.forks.length).toBe(2)
  })
})

describe('pings in flight', () => {
  const settle = () => new Promise<void>(r => { (globalThis as unknown as { setTimeout(fn: () => void, ms: number): unknown }).setTimeout(r, 20) })
  // Holds the first fork until released; later forks answer at once.
  const holdFirst = (w: () => { forks: number[] }) => {
    let release = () => {}
    const gate = async () => { if (w().forks.length === 1) await new Promise<void>(r => { release = r }) }
    return { gate, release: () => release() }
  }

  test('extending the window while a ping is out sends no second ping, and a cold reply then stops it', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const h = holdFirst(() => w)
    const w = world(on, [{ read: 0, write: 200000 }, warm], { gate: h.gate })
    await $.session.start(session)
    await $.turn.complete(turn())
    await $.command.run(run('keepwarm', '3h'))
    await clock.advance(50 * MIN)
    await $.command.run(run('keepwarm', '6h'))
    await clock.advance(5 * 1000)
    expect(w.forks.length).toBe(1)
    h.release()
    await settle()
    expect(w.forks.length).toBe(1)
    expect(w.status.at(-1)).toMatch(/keepwarm stopped: the ping read 0 and wrote 200k/)
  })

  test('a main request while a ping is out supersedes its cold reply', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const h = holdFirst(() => w)
    const w = world(on, [{ read: 0, write: 200000 }, warm], { gate: h.gate })
    await $.session.start(session)
    await $.turn.complete(turn())
    await $.command.run(run('keepwarm', '3h'))
    await clock.advance(50 * MIN)
    await clock.advance(MIN)
    for await (const c of $.turn.step({ turnId: 'next', index: 0, model: 'claude-fable-5-1', messageCount: 3 })) void c
    h.release()
    await settle()
    expect(w.status.at(-1)).not.toMatch(/stopped/)
    await $.turn.complete(turn())
    await clock.advance(50 * MIN)
    expect(w.forks.length).toBe(2)
    expect(w.status.at(-1)).toMatch(/ping in 50m · last ping read 200k/)
  })

  test('a turn aborted before any request keeps the reply of a ping that was out', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const h = holdFirst(() => w)
    const w = world(on, [warm, warm], { gate: h.gate })
    await $.session.start(session)
    await $.turn.complete(turn())
    await $.command.run(run('keepwarm', '3h'))
    await clock.advance(50 * MIN)
    await clock.advance(MIN)
    await $.turn.complete(turn({ isAborted: true, usage: undefined }))
    h.release()
    await settle()
    expect(w.status.at(-1)).toMatch(/last ping read 200k/)
    // The next ping counts from the ping's own read, not from the aborted turn.
    await clock.advance(49 * MIN)
    expect(w.forks.length).toBe(2)
  })
})

describe('ping timing races', () => {
  const settle = () => new Promise<void>(r => { (globalThis as unknown as { setTimeout(fn: () => void, ms: number): unknown }).setTimeout(r, 20) })

  test('a timer that fires while another ping waits on the clock never sends a second fork', async ($, on) => {
    let now = START
    let hold: Promise<void> | null = null
    let releaseClock = () => {}
    const timers: Array<() => void> = []
    on('clock.now', async () => {
      const h = hold
      hold = null
      if (h) await h
      return { value: now }
    })
    on('clock.after', () => new Promise<{ value: void }>(r => { timers.push(() => r({ value: undefined })) }))
    // Ping B's fork stays out until released, so it is in flight when A resumes.
    let releaseFork = () => {}
    const w = world(on, [warm, warm], { gate: async () => { if (w.forks.length === 1) await new Promise<void>(r => { releaseFork = r }) } })
    await $.session.start(session)
    await $.turn.complete(turn())
    await $.command.run(run('keepwarm', '3h'))
    now += 50 * MIN
    // Ping A's clock read is held; the extension's own reads go through.
    hold = new Promise<void>(r => { releaseClock = r })
    timers.at(-1)?.()
    await settle()
    await $.command.run(run('keepwarm', '6h'))
    now += 1000
    timers.at(-1)?.()
    await settle()
    expect(w.forks.length).toBe(1)
    releaseClock()
    await settle()
    expect(w.forks.length).toBe(1)
    releaseFork()
    await settle()
    expect(w.forks.length).toBe(1)
    expect(w.status.at(-1)).toMatch(/last ping read 200k/)
  })

  test('a superseded reply followed by an early timer still leaves the window armed', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    let release = () => {}
    const w = world(on, [warm, warm], { gate: async () => { if (w.forks.length === 1) await new Promise<void>(r => { release = r }) } })
    await $.session.start(session)
    await $.turn.complete(turn())
    await $.command.run(run('keepwarm', '3h'))
    await clock.advance(50 * MIN)
    await $.command.run(run('keepwarm', '6h'))
    // A long tool call: the turn's first request lands, and the turn does not complete.
    for await (const c of $.turn.step({ turnId: 'long', index: 0, model: 'claude-fable-5-1', messageCount: 3 })) void c
    release()
    await settle()
    await clock.advance(2 * 1000)
    await clock.advance(50 * MIN)
    expect(w.forks.length).toBe(2)
  })
})

describe('retry after a window extension', () => {
  const settle = () => new Promise<void>(r => { (globalThis as unknown as { setTimeout(fn: () => void, ms: number): unknown }).setTimeout(r, 20) })

  test('a 429 that lands after /keepwarm extends the window waits the full retry delay', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    let release = () => {}
    const w = world(on, [busy, warm], { gate: async () => { if (w.forks.length === 1) await new Promise<void>(r => { release = r }) } })
    await $.session.start(session)
    await $.turn.complete(turn())
    await $.command.run(run('keepwarm', '3h'))
    await clock.advance(50 * MIN)
    await $.command.run(run('keepwarm', '6h'))
    release()
    await settle()
    expect(w.status.at(-1)).toMatch(/API busy, ping retry 1 of 3/)
    // The extension's one-second timer is gone; only the one-minute retry remains.
    await clock.advance(30 * 1000)
    expect(w.forks.length).toBe(1)
    await clock.advance(30 * 1000)
    expect(w.forks.length).toBe(2)
    expect(w.status.at(-1)).toMatch(/last ping read 200k/)
  })
})

describe('one timer at a time', () => {
  const settle = () => new Promise<void>(r => { (globalThis as unknown as { setTimeout(fn: () => void, ms: number): unknown }).setTimeout(r, 20) })

  test('a 429 that lands while /keepwarm is reading the clock leaves one live timer', async ($, on) => {
    let now = START
    let holdNext = false
    let releaseClock = () => {}
    const timers: Array<() => void> = []
    on('clock.now', async () => {
      if (holdNext) {
        holdNext = false
        await new Promise<void>(r => { releaseClock = r })
      }
      return { value: now }
    })
    on('clock.after', () => new Promise<{ value: void }>(r => { timers.push(() => r({ value: undefined })) }))
    // The extension writes its deadline, then arms; holding the next clock read pauses it inside arm().
    let watch = false
    class Store extends Map<string, unknown> {
      override set(key: string, value: unknown) {
        if (watch && key === 'deadline:S1') holdNext = true
        return super.set(key, value)
      }
    }
    let releaseFork = () => {}
    const w = world(on, [busy, busy, busy, warm], { store: new Store(), gate: async () => { if (w.forks.length === 1) await new Promise<void>(r => { releaseFork = r }) } })
    await $.session.start(session)
    await $.turn.complete(turn())
    await $.command.run(run('keepwarm', '3h'))
    now += 50 * MIN
    timers.at(-1)?.()
    await settle()
    expect(w.forks.length).toBe(1)
    const before = timers.length
    watch = true
    const extension = $.command.run(run('keepwarm', '6h'))
    await settle()
    releaseFork()
    await settle()
    releaseClock()
    await extension
    await settle()
    // Two timers were set since the first ping: the retry's, then the extension's. Fire the extension's at
    // one second and the retry's at its minute, a beat apart, as the host would; only a live timer may send.
    expect(timers.length - before).toBe(2)
    now += 1000
    timers[before + 1]?.()
    await settle()
    expect(w.forks.length).toBe(2)
    now += MIN
    timers[before]?.()
    await settle()
    expect(w.forks.length).toBe(2)
  })
})

describe('a paused ping yields to a newer schedule', () => {
  const settle = () => new Promise<void>(r => { (globalThis as unknown as { setTimeout(fn: () => void, ms: number): unknown }).setTimeout(r, 20) })

  test('a ping paused on the clock does not send after a newer ping set a retry', async ($, on) => {
    let now = START
    let holdNext = false
    let releaseClock = () => {}
    const timers: Array<() => void> = []
    on('clock.now', async () => {
      if (holdNext) {
        holdNext = false
        await new Promise<void>(r => { releaseClock = r })
      }
      return { value: now }
    })
    on('clock.after', () => new Promise<{ value: void }>(r => { timers.push(() => r({ value: undefined })) }))
    const w = world(on, [busy, busy, busy, busy])
    await $.session.start(session)
    await $.turn.complete(turn())
    await $.command.run(run('keepwarm', '3h'))
    now += 50 * MIN
    // Ping A pauses on its clock read.
    holdNext = true
    timers.at(-1)?.()
    await settle()
    // The extension sets timer B; B pings, gets a 429 and schedules a one-minute retry.
    await $.command.run(run('keepwarm', '6h'))
    now += 1000
    timers.at(-1)?.()
    await settle()
    expect(w.forks.length).toBe(1)
    expect(w.status.at(-1)).toMatch(/API busy, ping retry 1 of 3/)
    releaseClock()
    await settle()
    expect(w.forks.length).toBe(1)
    expect(w.status.at(-1)).toMatch(/API busy, ping retry 1 of 3/)
  })
})

describe('/clear overlapping /keepwarm', () => {
  const settle = () => new Promise<void>(r => { (globalThis as unknown as { setTimeout(fn: () => void, ms: number): unknown }).setTimeout(r, 20) })

  test('a window armed while /clear is still running keeps a timer', async ($, on) => {
    let now = START
    let hold: Promise<void> | null = null
    const holdNextRead = () => {
      let release = () => {}
      hold = new Promise<void>(r => { release = r })
      return () => release()
    }
    const timers: Array<() => void> = []
    const waits: number[] = []
    on('clock.now', async () => {
      const h = hold
      hold = null
      if (h) await h
      return { value: now }
    })
    on('clock.after', ($, e) => new Promise<{ value: void }>(r => { waits.push(e.ms); timers.push(() => r({ value: undefined })) }))
    const w = world(on, [warm, warm])
    await $.session.start(session)
    await $.turn.complete(turn())
    await $.command.run(run('keepwarm', '3h'))
    now += 50 * MIN
    // Ping A fires and pauses on its clock read.
    const releaseA = holdNextRead()
    timers.at(-1)?.()
    await settle()
    // /clear stops the old window and pauses on its last clock read.
    const releaseClear = holdNextRead()
    const clearing = $.classic.SessionStart({ source: 'clear' })
    await settle()
    // /keepwarm arms a new window meanwhile; then /clear finishes.
    await $.command.run(run('keepwarm', '6h'))
    const beforeClearEnds = timers.length
    releaseClear()
    await clearing
    await settle()
    // /clear reset the state before it first awaited, so the window armed meanwhile kept its timer: the wake at the
    // deadline, since the new conversation has no request yet. Nothing is cancelled or set again when /clear ends.
    expect(timers.length).toBe(beforeClearEnds)
    expect(waits.at(-1)).toBe(6 * HOUR)
    // A wakes, finds the schedule changed and a timer in place, and sends nothing.
    releaseA()
    await settle()
    expect(w.forks.length).toBe(0)
    expect(timers.length).toBe(beforeClearEnds)
    // The first turn of the new conversation starts the pings as usual.
    await $.turn.complete(turn())
    now += 50 * MIN
    timers.at(-1)?.()
    await settle()
    expect(w.forks.length).toBe(1)
  })
})

describe('always covers any break up to six hours', () => {
  const alwaysOn = () => new Map<string, unknown>([['always', true]])

  test('a window that stopped comes back on the next turn', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const store = alwaysOn()
    const w = world(on, [{ read: 0, write: 200000 }, warm], { store })
    await $.session.start(session)
    await $.turn.complete(turn())
    await clock.advance(50 * MIN)
    expect(w.status.at(-1)).toMatch(/^keepwarm stopped: the ping read 0/)
    await $.turn.complete(turn())
    expect(store.get('deadline:S1')).toBe(START + 50 * MIN + 6 * HOUR)
    await clock.advance(50 * MIN)
    expect(w.forks.length).toBe(2)
    expect(w.status.at(-1)).toMatch(/ping in 50m · last ping read 200k/)
  })

  test('a shorter window and a testing period give way to six hours at 50m on the next turn', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const store = alwaysOn()
    const w = world(on, [warm], { store })
    await $.session.start(session)
    await $.turn.complete(turn())
    await $.command.run(run('keepwarm', '90m every 2m'))
    expect(store.get('every:S1')).toBe(2 * MIN)
    await $.turn.complete(turn())
    expect(store.get('deadline:S1')).toBe(START + 6 * HOUR)
    expect(store.has('every:S1')).toBe(false)
    await clock.advance(49 * MIN)
    expect(w.forks.length).toBe(0)
    await clock.advance(MIN)
    expect(w.forks.length).toBe(1)
  })

  test('an expired window with a testing period rolls at 50m, not at its old period', async ($, on) => {
    let now = START
    on('clock.now', () => ({ value: now }))
    on('clock.after', () => new Promise<{ value: void }>(() => {}))
    const store = alwaysOn()
    const w = world(on, [], { store })
    await $.session.start(session)
    await $.turn.complete(turn())
    await $.command.run(run('keepwarm', '90m every 1m'))
    now += 91 * MIN
    await $.turn.complete(turn())
    expect(store.has('every:S1')).toBe(false)
    expect(store.get('deadline:S1')).toBe(now + 6 * HOUR)
    expect(w.status.at(-1)).toBe('keepwarm 6h00m left · ping in 50m · 201k tokens · 1h rewrite up to $4.01')
  })

  test('the window rolls in the conversation after /clear too', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const store = alwaysOn()
    let sid = 'S1'
    world(on, [], { store, sid: () => sid })
    await $.session.start(session)
    sid = 'S2'
    await $.classic.SessionStart({ source: 'clear' })
    await clock.advance(5 * HOUR)
    await $.turn.complete(turn())
    expect(store.get('deadline:S2')).toBe(START + 11 * HOUR)
  })

  test('without always a turn never moves the deadline', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const store = new Map<string, unknown>()
    const w = world(on, [], { store })
    await $.session.start(session)
    await $.command.run(run('keepwarm', '90m'))
    await clock.advance(80 * MIN)
    await $.turn.complete(turn())
    expect(store.get('deadline:S1')).toBe(START + 90 * MIN)
    await clock.advance(10 * MIN)
    expect((await $.command.run(run('keepwarm', 'status'))).text).toBe('keepwarm is off')
    expect(w.forks.length).toBe(0)
  })
})

describe('/keepwarm off during a rolling turn', () => {
  const settle = () => new Promise<void>(r => { (globalThis as unknown as { setTimeout(fn: () => void, ms: number): unknown }).setTimeout(r, 20) })

  test('off wins over the window a finishing turn was opening', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const store = new Map<string, unknown>([['always', true]])
    let holdEveryDelete = false
    const stopping = latch()
    let release = () => {}
    const storeGate = async (op: 'get' | 'set' | 'delete', key: string) => {
      if (op === 'delete' && key === 'always') stopping.open()
      if (holdEveryDelete && op === 'delete' && key === 'every:S1') {
        holdEveryDelete = false
        await new Promise<void>(r => { release = r })
      }
    }
    const w = world(on, [warm, warm], { store, storeGate })
    await $.session.start(session)
    await $.turn.complete(turn())
    await clock.advance(10 * MIN)
    // /keepwarm off starts while the rolling window's period write is still in flight.
    holdEveryDelete = true
    const finishing = $.turn.complete(turn())
    await settle()
    const off = $.command.run(run('keepwarm', 'off'))
    await stopping.wait
    release()
    expect((await off).text).toMatch(/^keepwarm is off/)
    await finishing
    await settle()
    expect(store.has('deadline:S1')).toBe(false)
    expect(store.has('always')).toBe(false)
    expect((await $.command.run(run('keepwarm', 'status'))).text).toBe('keepwarm is off')
    await clock.advance(2 * HOUR)
    expect(w.forks.length).toBe(0)
  })
})

describe('always, from the PR review', () => {
  const settle = () => new Promise<void>(r => { (globalThis as unknown as { setTimeout(fn: () => void, ms: number): unknown }).setTimeout(r, 20) })
  const alwaysOn = () => new Map<string, unknown>([['always', true]])

  test('a longer window is kept, with its testing period reset to 50m', async ($, on) => {
    mock.clock(on, { now: START })
    const store = alwaysOn()
    world(on, [], { store })
    await $.session.start(session)
    await $.turn.complete(turn())
    const r = await $.command.run(run('keepwarm', '48h every 2m'))
    expect(r.text).toMatch(/Always is on, so your next turn makes it at least 6h00m at one ping per 50m\.\n/)
    await $.turn.complete(turn())
    expect(store.get('deadline:S1')).toBe(START + 48 * HOUR)
    expect(store.has('every:S1')).toBe(false)
  })

  test('a 48h window without a testing period is untouched by a turn', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const store = alwaysOn()
    world(on, [], { store })
    await $.session.start(session)
    await $.command.run(run('keepwarm', '48h'))
    await clock.advance(HOUR)
    await $.turn.complete(turn())
    expect(store.get('deadline:S1')).toBe(START + 48 * HOUR)
  })

  test('a turn that failed before any response does not open a window over a cold cache', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const store = alwaysOn()
    const w = world(on, [warm], { store })
    await $.session.start(session)
    await $.turn.complete(turn())
    // Back after the six-hour window ended; the first request fails for good, with no usage.
    await clock.advance(7 * HOUR)
    const before = w.forks.length
    await $.turn.complete(turn({ usage: undefined }))
    expect(store.has('deadline:S1')).toBe(false)
    await clock.advance(50 * MIN)
    expect(w.forks.length).toBe(before)
  })

  test('the cold-write receipt prints with always on, and the guard promises six hours', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const w = world(on, [], { store: alwaysOn() })
    await $.session.start(session)
    await $.turn.complete(turn())
    await clock.advance(2 * HOUR)
    expect((await $.prompt.submit(prompt('hi'))).drop).toMatch(/keepwarm will be armed for up to 6h00m, but may stop sooner at the idle spending limit\./)
    await $.prompt.submit(prompt('hi'))
    await $.turn.complete(turn({ usage: usage({ cache_read_input_tokens: 0, cache_creation_input_tokens: 200000 }) }))
    expect(w.logs.at(-1)).toBe('cold write of 200k tokens paid ($4.00).')
  })

  test('without always the receipt still offers three hours', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const w = world(on, [])
    await $.session.start(session)
    await $.turn.complete(turn())
    await clock.advance(2 * HOUR)
    expect((await $.prompt.submit(prompt('hi'))).drop).toMatch(/keepwarm will be armed for up to 3h00m, but may stop sooner at the idle spending limit\./)
    await $.prompt.submit(prompt('hi'))
    await $.turn.complete(turn({ usage: usage({ cache_read_input_tokens: 0, cache_creation_input_tokens: 200000 }) }))
    expect(w.logs.at(-1)).toMatch(/^cold write of 200k tokens paid \(\$4\.00\)\. Keepwarm armed for up to 3h00m/)
  })

  test('/keepwarm off in another session stops this one rolling at its next turn', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const store = alwaysOn()
    world(on, [], { store })
    await $.session.start(session)
    // Another session ran /keepwarm off: the shared switch is gone from the store.
    store.delete('always')
    await clock.advance(5 * HOUR)
    await $.turn.complete(turn())
    expect(store.get('deadline:S1')).toBe(START + 6 * HOUR)
  })

  test('/keepwarm off that lands while the roll reads the clock wins', async ($, on) => {
    let now = START
    let skip = -1
    let release = () => {}
    on('clock.now', async () => {
      if (skip === 0) {
        skip = -1
        await new Promise<void>(r => { release = r })
      } else if (skip > 0) skip--
      return { value: now }
    })
    on('clock.after', () => new Promise<{ value: void }>(() => {}))
    const store = alwaysOn()
    const w = world(on, [warm], { store })
    await $.session.start(session)
    await $.turn.complete(turn())
    now += 10 * MIN
    // The finishing turn reads the clock once, then the roll reads it again: hold that second read.
    skip = 1
    const finishing = $.turn.complete(turn())
    await settle()
    expect((await $.command.run(run('keepwarm', 'off'))).text).toMatch(/^keepwarm is off/)
    release()
    await finishing
    await settle()
    expect(store.has('deadline:S1')).toBe(false)
    expect((await $.command.run(run('keepwarm', 'status'))).text).toBe('keepwarm is off')
    expect(w.forks.length).toBe(0)
  })
})

describe('the shared always switch across a turn', () => {
  const settle = () => new Promise<void>(r => { (globalThis as unknown as { setTimeout(fn: () => void, ms: number): unknown }).setTimeout(r, 20) })
  const holdOnce = (op: 'get' | 'set' | 'delete', key: string) => {
    let armed = false
    let release = () => {}
    const gate = async (o: 'get' | 'set' | 'delete', k: string) => {
      if (armed && o === op && k === key) {
        armed = false
        await new Promise<void>(r => { release = r })
      }
    }
    return { gate, arm: () => { armed = true }, release: () => release() }
  }

  test('/keepwarm off while the turn reads the switch is not undone by the old value', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const store = new Map<string, unknown>([['always', true]])
    const h = holdOnce('get', 'always')
    const w = world(on, [warm], { store, storeGate: h.gate })
    await $.session.start(session)
    await $.turn.complete(turn())
    await clock.advance(10 * MIN)
    h.arm()
    const finishing = $.turn.complete(turn())
    await settle()
    await $.command.run(run('keepwarm', 'off'))
    h.release()
    await finishing
    await settle()
    expect(store.has('deadline:S1')).toBe(false)
    expect((await $.command.run(run('keepwarm', 'status'))).text).toBe('keepwarm is off')
    await clock.advance(2 * HOUR)
    expect(w.forks.length).toBe(0)
  })

  test('/keepwarm off during a cold-writing turn also stops its three-hour auto-warm', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const store = new Map<string, unknown>([['always', true]])
    const h = holdOnce('get', 'always')
    const w = world(on, [warm], { store, storeGate: h.gate })
    await $.session.start(session)
    await $.command.run(run('cache-tax', 'guard warn'))
    await $.turn.complete(turn())
    await clock.advance(2 * HOUR)
    const before = w.forks.length
    h.arm()
    const finishing = $.turn.complete(turn({ usage: usage({ cache_read_input_tokens: 0, cache_creation_input_tokens: 200000 }) }))
    await settle()
    await $.command.run(run('keepwarm', 'off'))
    h.release()
    await finishing
    await settle()
    expect(store.has('deadline:S1')).toBe(false)
    expect(w.logs.at(-1)).toBe('cold write of 200k tokens paid ($4.00).')
    await clock.advance(2 * HOUR)
    expect(w.forks.length).toBe(before)
  })

  test('always turned back on in another session reaches a session that saw it off', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const store = new Map<string, unknown>([['always', true]])
    world(on, [], { store })
    await $.session.start(session)
    store.delete('always')
    await clock.advance(HOUR)
    await $.turn.complete(turn())
    expect((await $.command.run(run('cache-tax', ''))).text).not.toMatch(/\(always\)/)
    store.set('always', true)
    await clock.advance(HOUR)
    await $.turn.complete(turn())
    expect(store.get('deadline:S1')).toBe(START + 8 * HOUR)
  })
})

describe('/keepwarm off while a turn is running', () => {
  test('a cold write landing after the off does not reopen three hours', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const store = new Map<string, unknown>()
    const w = world(on, [warm], { store })
    await $.session.start(session)
    await $.turn.complete(turn())
    await clock.advance(2 * HOUR)
    expect((await $.prompt.submit(prompt('hi'))).drop).toMatch(/^cache-tax:/)
    await $.prompt.submit(prompt('hi'))
    // The paid resend's request is out when /keepwarm off runs, and its turn finishes after.
    for await (const c of $.turn.step({ turnId: 'comeback', index: 0, model: 'claude-fable-5-1', messageCount: 3 })) void c
    await $.command.run(run('keepwarm', 'off'))
    await $.turn.complete(turn({ usage: usage({ cache_read_input_tokens: 0, cache_creation_input_tokens: 200000 }) }))
    expect(store.has('deadline:S1')).toBe(false)
    expect(w.logs.at(-1)).toBe('cold write of 200k tokens paid ($4.00).')
    await clock.advance(2 * HOUR)
    expect(w.forks.length).toBe(0)
  })

  test('without an off the same cold write still arms three hours', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const store = new Map<string, unknown>()
    world(on, [], { store })
    await $.session.start(session)
    await $.turn.complete(turn())
    await clock.advance(2 * HOUR)
    await $.prompt.submit(prompt('hi'))
    await $.prompt.submit(prompt('hi'))
    for await (const c of $.turn.step({ turnId: 'comeback', index: 0, model: 'claude-fable-5-1', messageCount: 3 })) void c
    await $.turn.complete(turn({ usage: usage({ cache_read_input_tokens: 0, cache_creation_input_tokens: 200000 }) }))
    expect(store.get('deadline:S1')).toBe(START + 2 * HOUR + 3 * HOUR)
  })
})

describe('a managed plugin above the user tier', () => {
  // Team and Enterprise accounts seat a builtin plugin at the prepend tier whose classic.* and session.compact hooks
  // continue beneath the user tier, so the mod's own hooks on those events never run.
  const managed: Plugin = {
    name: 'managed-sec',
    tier: 'prepend',
    register(on) {
      on('classic.SessionStart', ($, e, next) => next.to(e, 'append'))
      on('session.compact', ($, e, next) => next.to(e, 'append'))
    },
  }
  const end = ($: Parameters<TestBody>[0], sessionId: string, reason: 'clear' | 'resume' = 'clear') => $.session.end({ reason, sessionId, resume: { id: sessionId } })
  const step = async ($: Parameters<TestBody>[0], turnId: string, index: number, messageCount: number) => {
    for await (const c of $.turn.step({ turnId, index, model: 'claude-fable-5-1', messageCount })) void c
  }

  test('/clear reaches the mod through session.end: keepwarm stops, the tally empties and the new id is used', { plugins: [managed] }, async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const store = new Map<string, unknown>()
    let sid = 'S1'
    let started = START
    const w = world(on, [warm], { store, sid: () => sid, startedAt: () => started })
    await $.session.start(session)
    await $.turn.complete(turn())
    await clock.advance(2 * HOUR)
    await $.prompt.submit(prompt('hi'))
    await $.prompt.submit(prompt('hi'))
    await $.turn.complete(turn({ usage: usage({ cache_read_input_tokens: 0, cache_creation_input_tokens: 200000 }) }))
    expect(store.get('deadline:S1')).toBe(START + 5 * HOUR)
    await end($, 'S1')
    sid = 'S2'
    started = clock.now()
    await $.classic.SessionStart({ source: 'clear' })
    expect(store.has('deadline:S1')).toBe(false)
    expect(w.status.at(-1)).toBe(undefined)
    await clock.advance(50 * MIN)
    expect(w.forks.length).toBe(0)
    const card = (await $.command.run(run('cache-tax', ''))).text
    expect(card).toMatch(/State: no request yet this session/)
    expect(card).toMatch(/Session: 0 cold writes paid/)
    await $.command.run(run('keepwarm', '2h'))
    expect(store.get('deadline:S2')).toBe(START + 4 * HOUR + 50 * MIN)
    expect(store.has('deadline:S1')).toBe(false)
  })

  test('always after /clear arms the new conversation under its own id', { plugins: [managed] }, async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const store = new Map<string, unknown>([['always', true]])
    let sid = 'S1'
    let started = START
    const w = world(on, [warm], { store, sid: () => sid, startedAt: () => started })
    await $.session.start(session)
    await $.turn.complete(turn())
    await end($, 'S1')
    sid = 'S2'
    started = clock.now()
    await $.classic.SessionStart({ source: 'clear' })
    expect(store.has('deadline:S1')).toBe(false)
    await $.prompt.submit(prompt('hello'))
    expect(store.get('deadline:S2')).toBe(START + 6 * HOUR)
    expect(w.status.at(-1)).toBe('keepwarm 6h00m left · waiting for the first turn')
    await $.turn.complete(turn())
    await clock.advance(50 * MIN)
    expect(w.forks.length).toBe(1)
    expect(store.has('deadline:S1')).toBe(false)
  })

  test('a /clear delivered twice, through session.end and the classic start, arms always once', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const store = new Map<string, unknown>([['always', true]])
    let sid = 'S1'
    let started = START
    let sets = 0
    const w = world(on, [warm], { store, sid: () => sid, startedAt: () => started, storeGate: async (op, key) => { if (op === 'set' && key === 'deadline:S2') sets++ } })
    await $.session.start(session)
    await $.turn.complete(turn())
    await end($, 'S1')
    sid = 'S2'
    started = clock.now()
    await $.classic.SessionStart({ source: 'clear' })
    expect(sets).toBe(1)
    expect(store.has('deadline:S1')).toBe(false)
    expect(store.get('deadline:S2')).toBe(START + 6 * HOUR)
    expect(w.status.at(-1)).toBe('keepwarm 6h00m left · waiting for the first turn')
    await $.prompt.submit(prompt('hi'))
    expect(sets).toBe(1)
    // The end of a conversation already left changes nothing.
    await end($, 'S1')
    expect(store.get('deadline:S2')).toBe(START + 6 * HOUR)
    await $.turn.complete(turn())
    await clock.advance(50 * MIN)
    expect(w.forks.length).toBe(1)
  })

  test('a resumed session whose fields never arrive warns once with the price instead of refusing', { plugins: [managed] }, async ($, on) => {
    mock.clock(on, { now: START + 3 * HOUR })
    const w = world(on, [], { live: { tokens: 200000 } })
    await $.session.start(session)
    await $.classic.SessionStart({ session_id: 'S1', source: 'resume', seconds_since_last_response: 7200, context_tokens: 200000, prompt_cache_likely_expired: true })
    expect(w.logs).toEqual([])
    expect((await $.command.run(run('cache-tax', ''))).text).toMatch(/State: unknown, resumed without the time of its last response/)
    expect((await $.prompt.submit(prompt('hi'))).drop).toBe(undefined)
    expect(w.entered).toEqual(['hi'])
    expect(w.logs).toEqual(['resumed with up to 200,000 tokens of context and no time of its last response, so the cache may be cold. If it is, this message re-writes them at $20/MTok = $4.00.'])
    await $.prompt.submit(prompt('again'))
    expect(w.logs.length).toBe(1)
    // The write it paid is still scored off the context the engine reported.
    await $.turn.complete(turn({ usage: usage({ cache_read_input_tokens: 0, cache_creation_input_tokens: 200000 }) }))
    expect(w.logs.at(-1)).toMatch(/^cold write of 200k tokens paid \(\$4\.00\)/)
  })

  test('a session first launched under an hour ago cannot be cold, so nothing is said', { plugins: [managed] }, async ($, on) => {
    mock.clock(on, { now: START + 30 * MIN })
    const w = world(on, [], { live: { tokens: 200000 } })
    await $.session.start(session)
    await $.classic.SessionStart({ session_id: 'S1', source: 'resume', seconds_since_last_response: 1800, context_tokens: 200000 })
    await $.prompt.submit(prompt('hi'))
    expect(w.logs).toEqual([])
    expect((await $.command.run(run('cache-tax', ''))).text).toMatch(/State: no request yet this session/)
  })

  test('a resumed transcript too young to be cold is warned about once it is old enough', { plugins: [managed] }, async ($, on) => {
    const clock = mock.clock(on, { now: START + 30 * MIN })
    const w = world(on, [], { live: { tokens: 200000 } })
    await $.session.start(session)
    await $.classic.SessionStart({ session_id: 'S1', source: 'resume', seconds_since_last_response: 1800, context_tokens: 200000 })
    expect((await $.command.run(run('cache-tax', ''))).text).toMatch(/State: resumed without the time of its last response, warm for up to 30m more/)
    await clock.advance(HOUR)
    expect((await $.command.run(run('cache-tax', ''))).text).toMatch(/State: unknown, resumed without the time of its last response/)
    await $.prompt.submit(prompt('hi'))
    expect(w.logs.length).toBe(1)
    expect(w.logs[0]).toMatch(/^resumed with up to 200,000 tokens/)
  })

  test('with the resume fields delivered the guard prices the cold send and nothing is said twice', async ($, on) => {
    mock.clock(on, { now: START + 3 * HOUR })
    const w = world(on, [], { live: { tokens: 200000 } })
    await $.session.start(session)
    await $.classic.SessionStart({ session_id: 'S1', source: 'resume', seconds_since_last_response: 7200, context_tokens: 200000, prompt_cache_likely_expired: true })
    expect(w.logs).toEqual([])
    expect(w.status.at(-1)).toMatch(/^the next message re-writes 200k tokens/)
    expect((await $.prompt.submit(prompt('hi'))).drop).toMatch(/went cold 1h00m ago/)
    expect(w.logs).toEqual([])
  })

  test('an in-process resume moves the guard to the new transcript and keeps the window', { plugins: [managed] }, async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const store = new Map<string, unknown>()
    let sid = 'S1'
    let started = START
    const live = { tokens: 200000 }
    const w = world(on, [], { store, sid: () => sid, startedAt: () => started, live })
    await $.session.start(session)
    await $.turn.complete(turn())
    await clock.advance(2 * HOUR)
    await $.command.run(run('keepwarm', '3h'))
    await end($, 'S1', 'resume')
    sid = 'S2'
    started = clock.now() - 30 * MIN
    live.tokens = 80000
    await $.classic.SessionStart({ session_id: 'S2', source: 'resume', seconds_since_last_response: 1800, context_tokens: 80000 })
    expect((await $.prompt.submit(prompt('hi'))).drop).toBe(undefined)
    expect(w.logs).toEqual([])
    expect(w.status.at(-1)).toBe('keepwarm 3h00m left · waiting for the first turn · 80k tokens · 1h rewrite up to $1.60')
    const card = (await $.command.run(run('cache-tax', ''))).text
    expect(card).toMatch(/Context: 80,000 tokens/)
    expect(card).toMatch(/Session: 0 cold writes paid/)
  })

  test('a restored window arms at session.start without the classic event', { plugins: [managed] }, async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const store = new Map<string, unknown>([['deadline:S1', START + 10 * MIN]])
    const w = world(on, [], { store })
    await $.session.start(session)
    await $.classic.SessionStart({ session_id: 'S1', source: 'startup' })
    expect(w.status.at(-1)).toBe('keepwarm 10m left · waiting for the first turn')
    await clock.advance(10 * MIN)
    expect(w.status.at(-1)).toBe(undefined)
    expect(store.has('deadline:S1')).toBe(false)
  })

  test('the classic start arriving after session.start leaves one timer and one ping', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const store = new Map<string, unknown>([['deadline:S1', START + 3 * HOUR]])
    const w = world(on, [warm, warm], { store })
    await $.session.start(session)
    await $.classic.SessionStart({ session_id: 'S1', source: 'startup' })
    await $.turn.complete(turn())
    await clock.advance(50 * MIN)
    expect(w.forks.length).toBe(1)
    await clock.advance(50 * MIN)
    expect(w.forks.length).toBe(2)
  })

  test('a compaction that never reaches the mod is read off the next request\'s shorter transcript', { plugins: [managed] }, async ($, on) => {
    mock.clock(on, { now: START })
    const w = world(on, [])
    await $.session.start(session)
    await step($, 'first', 0, 40)
    await $.turn.complete(turn())
    await $.session.compact({ trigger: 'auto', messages: [{ role: 'user', text: 'summary', toolUses: [] }] })
    await step($, 'after', 0, 3)
    expect((await $.command.run(run('cache-tax', ''))).text).toMatch(/State: reset by compaction/)
    await $.turn.complete(turn({ usage: usage({ cache_read_input_tokens: 0, cache_creation_input_tokens: 150000 }) }))
    expect(w.logs).toEqual([])
    expect(w.status.at(-1)).toBe(undefined)
    expect((await $.command.run(run('cache-tax', ''))).text).toMatch(/Session: 0 cold writes paid/)
  })

  test('a summary written after a warm request in the same turn is no cold write', { plugins: [managed] }, async ($, on) => {
    mock.clock(on, { now: START })
    const w = world(on, [], { steps: [usage(), usage(), usage({ cache_read_input_tokens: 0, cache_creation_input_tokens: 150000 })] })
    await $.session.start(session)
    await step($, 'first', 0, 40)
    await $.turn.complete(turn())
    await step($, 'long', 0, 42)
    await $.session.compact({ trigger: 'auto', messages: [{ role: 'user', text: 'summary', toolUses: [] }] })
    await step($, 'long', 1, 3)
    await $.turn.complete(turn({ usage: usage({ cache_read_input_tokens: 200000, cache_creation_input_tokens: 150500 }) }))
    expect(w.logs).toEqual([])
    expect(w.status.at(-1)).toBe(undefined)
    expect((await $.command.run(run('cache-tax', ''))).text).toMatch(/Session: 0 cold writes paid/)
  })

  test('a rewind of a few messages is not a compaction', async ($, on) => {
    mock.clock(on, { now: START })
    world(on, [])
    await $.session.start(session)
    await step($, 'first', 0, 40)
    await $.turn.complete(turn())
    await step($, 'rewound', 0, 38)
    expect((await $.command.run(run('cache-tax', ''))).text).toMatch(/State: warm/)
  })

  test('a cold write and a compaction in the same turn still score the write', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const w = world(on, [], { steps: [usage(), usage({ cache_read_input_tokens: 0, cache_creation_input_tokens: 200000 }), usage({ cache_read_input_tokens: 0, cache_creation_input_tokens: 10000 })] })
    await $.session.start(session)
    await step($, 'first', 0, 40)
    await $.turn.complete(turn())
    await clock.advance(2 * HOUR)
    await step($, 'comeback', 0, 42)
    await step($, 'comeback', 1, 3)
    await $.turn.complete(turn({ usage: usage({ cache_read_input_tokens: 0, cache_creation_input_tokens: 210000 }) }))
    expect(w.logs.at(-1)).toMatch(/^cold write of 200k tokens paid \(\$4\.00\)/)
  })

  test('a classic clear after a command already seated the new conversation leaves its window alone', async ($, on) => {
    mock.clock(on, { now: START })
    const store = new Map<string, unknown>([['always', true]])
    let sid = 'S1'
    const w = world(on, [], { store, sid: () => sid })
    await $.session.start(session)
    await $.turn.complete(turn())
    await end($, 'S1')
    sid = 'S2'
    await $.command.run(run('keepwarm', '2h'))
    expect(store.get('deadline:S2')).toBe(START + 2 * HOUR)
    await $.classic.SessionStart({ session_id: 'S2', source: 'clear' })
    expect(store.get('deadline:S2')).toBe(START + 2 * HOUR)
    expect(w.status.at(-1)).toBe('keepwarm 2h00m left · waiting for the first turn')
  })

  test('a model switched at an in-process resume prices the new transcript', { plugins: [managed] }, async ($, on) => {
    mock.clock(on, { now: START + 3 * HOUR })
    let sid = 'S1'
    let model = 'claude-fable-5-1'
    const w = world(on, [], { sid: () => sid, model: () => model, live: { tokens: 200000 } })
    await $.session.start(session)
    await $.turn.complete(turn())
    await end($, 'S1', 'resume')
    sid = 'S2'
    model = 'claude-haiku-5-5'
    await $.classic.SessionStart({ session_id: 'S2', source: 'resume', seconds_since_last_response: 7200, context_tokens: 200000, prompt_cache_likely_expired: true })
    await $.prompt.submit(prompt('hi'))
    expect(w.logs.at(-1)).toBe('resumed with up to 200,000 tokens of context and no time of its last response, so the cache may be cold. If it is, this message re-writes them at $1/MTok = $0.20.')
    expect((await $.command.run(run('cache-tax', ''))).text).toMatch(/^claude-haiku-5-5\n/)
  })

  test('a classic resume ahead of the old conversation\'s end keeps the seeded clock', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    let sid = 'S1'
    const w = world(on, [], { sid: () => sid, live: { tokens: 200000 } })
    await $.session.start(session)
    await $.turn.complete(turn())
    await clock.advance(3 * HOUR)
    sid = 'S2'
    await $.classic.SessionStart({ session_id: 'S2', source: 'resume', seconds_since_last_response: 7200, context_tokens: 200000, prompt_cache_likely_expired: true })
    expect(w.status.at(-1)).toMatch(/^the next message re-writes 200k tokens/)
    await end($, 'S1', 'resume')
    expect(w.status.at(-1)).toMatch(/^the next message re-writes 200k tokens/)
    expect((await $.prompt.submit(prompt('hi'))).drop).toMatch(/went cold 1h00m ago/)
    expect(w.logs).toEqual([])
  })

  test('a window carried through a resume moves to the new id, so off and the old session find the right keys', { plugins: [managed] }, async ($, on) => {
    mock.clock(on, { now: START })
    const store = new Map<string, unknown>()
    let sid = 'S1'
    world(on, [], { store, sid: () => sid })
    await $.session.start(session)
    await $.turn.complete(turn())
    await $.command.run(run('keepwarm', '3h every 2m'))
    expect(store.get('deadline:S1')).toBe(START + 3 * HOUR)
    await end($, 'S1', 'resume')
    sid = 'S2'
    await $.prompt.submit(prompt('hi'))
    expect([...store.keys()].sort()).toEqual(['deadline:S2', 'every:S2'])
    expect(store.get('deadline:S2')).toBe(START + 3 * HOUR)
    expect(store.get('every:S2')).toBe(2 * MIN)
    await $.command.run(run('keepwarm', 'off'))
    expect([...store.keys()]).toEqual([])
  })

  const settle = () => new Promise<void>(r => { (globalThis as unknown as { setTimeout(fn: () => void, ms: number): unknown }).setTimeout(r, 20) })
  // Holds every delete of one key until released, in order, so two ends of the same conversation can be interleaved.
  const holdDeletes = (key: string) => {
    const waiting: Array<() => void> = []
    return {
      gate: async (op: 'get' | 'set' | 'delete', k: string) => { if (op === 'delete' && k === key) await new Promise<void>(r => { waiting.push(r) }) },
      release: () => waiting.shift()?.(),
      held: () => waiting.length,
    }
  }

  test('a session.end that lands while the classic resume is still deleting the old keys cannot wipe the seeded clock', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    let sid = 'S1'
    const held = holdDeletes('deadline:S1')
    const w = world(on, [], { store: new Map<string, unknown>(), sid: () => sid, live: { tokens: 200000 }, storeGate: held.gate })
    await $.session.start(session)
    await $.turn.complete(turn())
    await clock.advance(3 * HOUR)
    sid = 'S2'
    const resuming = $.classic.SessionStart({ session_id: 'S2', source: 'resume', seconds_since_last_response: 7200, context_tokens: 200000, prompt_cache_likely_expired: true })
    await settle()
    expect(held.held()).toBe(1)
    const ending = end($, 'S1', 'resume')
    await settle()
    held.release()
    await resuming
    held.release()
    await ending
    expect(w.logs).toEqual([])
    expect(w.status.at(-1)).toMatch(/^the next message re-writes 200k tokens/)
    expect((await $.prompt.submit(prompt('hi'))).drop).toMatch(/went cold 1h00m ago/)
    expect(w.logs).toEqual([])
  })

  test('an end cut short in its store cleanup has already dropped the old timer and id', { plugins: [managed] }, async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const store = new Map<string, unknown>()
    let sid = 'S1'
    const held = holdDeletes('deadline:S1')
    const w = world(on, [warm], { store, sid: () => sid, storeGate: held.gate })
    await $.session.start(session)
    await $.turn.complete(turn())
    await $.command.run(run('keepwarm', '3h'))
    const ending = end($, 'S1', 'resume')
    await settle()
    expect(held.held()).toBe(1)
    sid = 'S2'
    // The old conversation's ping is due while its end is still waiting on the store; the transcript it would fork is gone.
    await clock.advance(50 * MIN)
    expect(w.forks.length).toBe(0)
    await $.prompt.submit(prompt('hi'))
    expect(store.get('deadline:S2')).toBe(START + 3 * HOUR)
    held.release()
    await ending
    expect(store.has('deadline:S1')).toBe(false)
  })

  test('a /keepwarm while the old conversation is still ending waits for the host to report the next id', { plugins: [managed] }, async ($, on) => {
    mock.clock(on, { now: START })
    const store = new Map<string, unknown>()
    let sid = 'S1'
    let model = 'claude-fable-5-1'
    const held = holdDeletes('deadline:S1')
    const w = world(on, [], { store, sid: () => sid, model: () => model, storeGate: held.gate })
    await $.session.start(session)
    await $.turn.complete(turn())
    await $.command.run(run('keepwarm', '1h'))
    const ending = end($, 'S1')
    await settle()
    expect(held.held()).toBe(1)
    // The host still answers the old id: the window waits in memory, nothing is written under that id.
    expect((await $.command.run(run('keepwarm', '2h'))).text).toMatch(/^keepwarm on for 2h00m/)
    expect(store.get('deadline:S1')).toBe(START + HOUR)
    held.release()
    await ending
    expect(store.size).toBe(0)
    sid = 'S2'
    model = 'claude-haiku-5-5'
    await $.prompt.submit(prompt('hi'))
    expect([...store.keys()]).toEqual(['deadline:S2'])
    expect(store.get('deadline:S2')).toBe(START + 2 * HOUR)
    expect(w.status.at(-1)).toBe('keepwarm 2h00m left · waiting for the first turn')
    expect((await $.command.run(run('cache-tax', ''))).text).toMatch(/^claude-haiku-5-5\n/)
  })

  test('a guarded cold send compacted before its first request pays the summary, not a cold write', { plugins: [managed] }, async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const w = world(on, [], { steps: [usage(), usage({ cache_read_input_tokens: 0, cache_creation_input_tokens: 150000 })] })
    await $.session.start(session)
    await step($, 'first', 0, 40)
    await $.turn.complete(turn())
    await clock.advance(2 * HOUR)
    expect((await $.prompt.submit(prompt('hi'))).drop).toMatch(/^cache-tax:/)
    await $.prompt.submit(prompt('hi'))
    await $.session.compact({ trigger: 'auto', messages: [{ role: 'user', text: 'summary', toolUses: [] }] })
    await step($, 'comeback', 0, 3)
    await $.turn.complete(turn({ usage: usage({ cache_read_input_tokens: 0, cache_creation_input_tokens: 150000 }) }))
    expect(w.logs).toEqual(['No cold rewrite was detected in the reported usage. No automatic warming window was opened; /keepwarm to arm one.'])
    expect(w.status.at(-1)).toBe(undefined)
    expect((await $.command.run(run('cache-tax', ''))).text).toMatch(/Session: 0 cold writes paid/)
  })

  test('a second compaction in one turn does not turn the first summary into a cold write', { plugins: [managed] }, async ($, on) => {
    mock.clock(on, { now: START })
    const summary = usage({ cache_read_input_tokens: 0, cache_creation_input_tokens: 120000 })
    const w = world(on, [], { steps: [usage(), usage(), summary, usage(), summary] })
    await $.session.start(session)
    await step($, 'first', 0, 40)
    await $.turn.complete(turn())
    await step($, 'long', 0, 42)
    await step($, 'long', 1, 3)
    await step($, 'long', 2, 15)
    await step($, 'long', 3, 3)
    await $.turn.complete(turn({ usage: usage({ cache_read_input_tokens: 200000, cache_creation_input_tokens: 241000 }) }))
    expect(w.logs).toEqual([])
    expect(w.status.at(-1)).toBe(undefined)
    expect((await $.command.run(run('cache-tax', ''))).text).toMatch(/Session: 0 cold writes paid/)
  })
})

describe('always with a window of its own', () => {
  const always24h = () => new Map<string, unknown>([['always', 24 * HOUR]])

  test('/keepwarm always 24h stores the window and arms it now', async ($, on) => {
    mock.clock(on, { now: START })
    const store = new Map<string, unknown>()
    const w = world(on, [], { store })
    await $.session.start(session)
    const r = await $.command.run(run('keepwarm', 'always 24h'))
    expect(r.text).toMatch(/^keepwarm always on: every session is armed for up to 24h00m after its last turn/)
    expect(store.get('always')).toBe(24 * HOUR)
    expect(store.get('deadline:S1')).toBe(START + 24 * HOUR)
    expect(w.status.at(-1)).toBe('keepwarm 24h00m left · waiting for the first turn')
  })

  test('a stored window arms every session start at its own length', async ($, on) => {
    mock.clock(on, { now: START })
    const store = always24h()
    world(on, [], { store })
    await $.session.start(session)
    expect(store.get('deadline:S1')).toBe(START + 24 * HOUR)
    expect((await $.command.run(run('cache-tax', ''))).text).toMatch(/Keepwarm: on, 24h00m left .*\(always\)/)
  })

  test('each turn rolls the window to at least the stored length', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const store = always24h()
    const w = world(on, [warm, warm], { store })
    await $.session.start(session)
    await clock.advance(20 * HOUR)
    await $.turn.complete(turn())
    expect(store.get('deadline:S1')).toBe(START + 44 * HOUR)
    await clock.advance(50 * MIN)
    expect(w.forks.length).toBe(1)
  })

  test('a break longer than six hours stays warm', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const store = always24h()
    const w = world(on, Array(30).fill(warm), { store })
    await $.session.start(session)
    await $.turn.complete(turn())
    await clock.advance(12 * HOUR)
    // Fourteen pings in twelve hours: a six-hour window would have stopped after seven.
    expect(w.forks.length).toBe(14)
    expect(store.get('deadline:S1')).toBe(START + 24 * HOUR)
  })

  test('/clear arms the new conversation at the stored length', async ($, on) => {
    mock.clock(on, { now: START })
    const store = always24h()
    let sid = 'S1'
    world(on, [warm], { store, sid: () => sid })
    await $.session.start(session)
    await $.turn.complete(turn())
    sid = 'S2'
    await $.classic.SessionStart({ source: 'clear' })
    expect(store.get('deadline:S2')).toBe(START + 24 * HOUR)
  })

  for (const [left, kept] of [[30, 30], [6, 24]] as const) {
    test(`a restart ${left > 24 ? 'keeps' : 'stretches'} a window with ${left}h left`, async ($, on) => {
      mock.clock(on, { now: START })
      const store = always24h().set('deadline:S1', START + left * HOUR)
      world(on, [], { store })
      await $.session.start(session)
      expect(store.get('deadline:S1')).toBe(START + kept * HOUR)
    })
  }

  test('a longer window is carried through an in-process resume, and ends with a /clear', async ($, on) => {
    mock.clock(on, { now: START })
    let sid = 'S1'
    const store = always24h()
    world(on, [], { store, sid: () => sid })
    await $.session.start(session)
    await $.turn.complete(turn())
    await $.command.run(run('keepwarm', '30h'))
    await $.session.end({ reason: 'resume', sessionId: 'S1', resume: { id: 'S1' } })
    sid = 'S2'
    await $.classic.SessionStart({ source: 'resume', session_id: 'S2' })
    expect(store.get('deadline:S2')).toBe(START + 30 * HOUR)
    await $.session.end({ reason: 'clear', sessionId: 'S2', resume: { id: 'S2' } })
    sid = 'S3'
    await $.classic.SessionStart({ source: 'clear', session_id: 'S3' })
    expect(store.get('deadline:S3')).toBe(START + 24 * HOUR)
  })

  test('bare /keepwarm always goes back to six hours', async ($, on) => {
    mock.clock(on, { now: START })
    const store = always24h()
    world(on, [], { store })
    await $.session.start(session)
    const r = await $.command.run(run('keepwarm', 'always'))
    expect(r.text).toMatch(/up to 6h00m after its last turn/)
    expect(store.get('always')).toBe(true)
  })

  test('the guard promises the stored length', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    world(on, [], { store: always24h() })
    await $.session.start(session)
    await $.turn.complete(turn())
    await clock.advance(2 * HOUR)
    expect((await $.prompt.submit(prompt('hi'))).drop).toMatch(/keepwarm will be armed for up to 24h00m, but may stop sooner at the idle spending limit\./)
  })

  test('off forgets the stored window', async ($, on) => {
    mock.clock(on, { now: START })
    const store = always24h()
    world(on, [], { store })
    await $.session.start(session)
    await $.command.run(run('keepwarm', 'off'))
    expect(store.has('always')).toBe(false)
  })

  for (const args of ['always 30m', 'always 169h', 'always banana', 'always 0h', 'always 24h every 2m', 'always 24h 6h']) {
    test(`/keepwarm ${args} is refused and changes nothing`, async ($, on) => {
      mock.clock(on, { now: START })
      const store = new Map<string, unknown>()
      world(on, [], { store })
      await $.session.start(session)
      const r = await $.command.run(run('keepwarm', args))
      expect(r.text).toBe('always takes one window from 1h to 168h, such as always 24h')
      expect(store.has('always')).toBe(false)
      expect(store.has('deadline:S1')).toBe(false)
    })
  }

  for (const value of ['24h', 0, -HOUR, 30 * MIN, 200 * HOUR, Infinity, NaN]) {
    test(`a stored always of ${String(value)} is not a window, so keepwarm stays off`, async ($, on) => {
      mock.clock(on, { now: START })
      const store = new Map<string, unknown>([['always', value]])
      world(on, [], { store })
      await $.session.start(session)
      expect(store.has('deadline:S1')).toBe(false)
    })
  }
})


// The dialog beneath the mod: answers with a label, or null to dismiss it, and records each question and its options.
function answering(on: On, answer: string | null) {
  const asked: Array<{ question: string; options: string[] }> = []
  on('tool.call', { tool: 'AskUserQuestion' }, ($, e) => {
    const q = e.questions[0]!
    asked.push({ question: q.question, options: q.options.map(o => o.label) })
    if (answer === null) return { deny: 'dismissed' }
    return { result: { questions: e.questions, answers: { [q.question]: answer } } }
  })
  return asked
}

describe('ask before a cold send', () => {
  test('Send anyway lets the same prompt through and scores the cold write', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const w = world(on, [])
    const asked = answering(on, 'Send anyway ($4.01)')
    await $.session.start(session)
    await $.turn.complete(turn())
    await clock.advance(3 * HOUR)
    const r = await $.prompt.submit(prompt('hi'))
    expect(r.drop).toBe(undefined)
    expect(w.entered).toEqual(['hi'])
    expect(asked.length).toBe(1)
    expect(asked[0]!.question).toBe(`cache-tax: Cold for 2h00m. Rewrite: up to 200,502 tokens at $20/MTok, about $4.01 (warm turn: $0.05).\nKeepwarm: if rewritten, up to 3h00m, about $0.05/ping in cache reads. Errors or the idle spending limit can stop pings; cache may go cold.\nSend anyway?`)
    expect(asked[0]!.options).toEqual(['Send anyway ($4.01)', "Don't send"])
    await $.turn.complete(turn({ usage: usage({ cache_read_input_tokens: 0, cache_creation_input_tokens: 200502 }) }))
    expect(w.logs.at(-1)).toMatch(/cold write of 201k tokens paid \(\$4\.01\)\. Keepwarm armed for up to 3h00m/)
  })

  test("Don't send drops it unpaid, and the resend asks again", async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const w = world(on, [])
    const asked = answering(on, "Don't send")
    await $.session.start(session)
    await $.turn.complete(turn())
    await clock.advance(3 * HOUR)
    const first = await $.prompt.submit(prompt('hi'))
    expect(first.drop).toBe('cache-tax: not sent, nothing paid ($4.01 saved). Send it again to be asked again, or /clear and start from a note.')
    const second = await $.prompt.submit(prompt('hi'))
    expect(second.drop).toMatch(/^cache-tax: not sent, nothing paid/)
    expect(w.entered).toEqual([])
    expect(asked.length).toBe(2)
  })

  test('a dismissed dialog refuses once, and the resend goes through without asking', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const w = world(on, [])
    const asked = answering(on, null)
    await $.session.start(session)
    await $.turn.complete(turn())
    await clock.advance(3 * HOUR)
    const first = await $.prompt.submit(prompt('hi'))
    expect(first.drop).toMatch(/Send it again to pay it/)
    const second = await $.prompt.submit(prompt('hi'))
    expect(second.drop).toBe(undefined)
    expect(w.entered).toEqual(['hi'])
    expect(asked.length).toBe(1)
  })

  test('warm sends are not asked about', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const w = world(on, [])
    const asked = answering(on, "Don't send")
    await $.session.start(session)
    await $.turn.complete(turn())
    await clock.advance(30 * MIN)
    await $.prompt.submit(prompt('warm one'))
    expect(w.entered).toEqual(['warm one'])
    expect(asked.length).toBe(0)
  })

  test('guard test asks once on a warm session, priced at its context, and scores nothing', async ($, on) => {
    mock.clock(on, { now: START })
    const w = world(on, [])
    const asked = answering(on, 'Send anyway ($4.01)')
    await $.session.start(session)
    await $.turn.complete(turn())
    const r = await $.command.run(run('cache-tax', 'guard test'))
    expect(r.text).toMatch(/next prompt you send asks as if the cache were cold/)
    await $.prompt.submit(prompt('one'))
    await $.turn.complete(turn())
    await $.prompt.submit(prompt('two'))
    expect(w.entered).toEqual(['one', 'two'])
    expect(asked.map(a => a.question)).toEqual([`cache-tax test: As if cold. Rewrite: up to 200,502 tokens at $20/MTok, about $4.01 (warm turn: $0.05).\nKeepwarm: if rewritten, up to 3h00m, about $0.05/ping in cache reads. Errors or the idle spending limit can stop pings; cache may go cold.\nSend anyway?`])
    expect(asked[0]!.options).toEqual(['Send anyway ($4.01)', "Don't send"])
    const card = await $.command.run(run('cache-tax', 'status'))
    expect(card.text).toMatch(/Session: 0 cold writes paid/)
  })

  test('an unpriced model has no savings figure or idle spending limit in its messages', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const w = world(on, [], { model: 'some-future-model' })
    const asked = answering(on, null)
    await $.session.start(session)
    await $.turn.complete(turn({ usage: usage({ model: 'some-future-model' }) }))
    await clock.advance(3 * HOUR)
    expect((await $.command.run(run('keepwarm', '1h'))).text).not.toMatch(/idle spending limit/)
    const refused = await $.prompt.submit(prompt('hi'))
    expect(refused.drop).toMatch(/keepwarm will be armed for up to 3h00m\./)
    expect(refused.drop).not.toMatch(/idle spending limit/)
    expect(asked[0]!.options).toEqual(['Send anyway', "Don't send"])
    expect(asked[0]!.question).toMatch(/Rewrite: up to 200,502 tokens; price unavailable, so no estimate\.\nKeepwarm: if rewritten, up to 3h00m\. Errors can stop pings; cache may go cold\.\nSend anyway\?$/)
    await $.prompt.submit(prompt('hi'))
    expect(w.entered).toEqual(['hi'])
    await $.turn.complete(turn({ usage: usage({ model: 'some-future-model', cache_read_input_tokens: 0, cache_creation_input_tokens: 200502 }) }))
    expect(w.logs.at(-1)).toBe('cold write of 201k tokens paid (n/a). Keepwarm armed for up to 3h00m. /keepwarm off to stop.')
    expect((await $.command.run(run('keepwarm', '1h'))).text).not.toMatch(/idle spending limit/)
    expect((await $.command.run(run('keepwarm', 'always'))).text).not.toMatch(/idle spending limit/)
  })

  test('a disabled Ping floor keeps the uncapped guard and cold-write wording', { options: { pingFloor: 0 } }, async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const w = world(on, [])
    const asked = answering(on, 'Send anyway ($4.01)')
    await $.session.start(session)
    await $.turn.complete(turn())
    await clock.advance(3 * HOUR)
    await $.prompt.submit(prompt('hi'))
    expect(asked[0]!.question).toMatch(/\nKeepwarm: if rewritten, up to 3h00m, about \$0\.05\/ping in cache reads\. Errors can stop pings; cache may go cold\.\n/)
    expect(asked[0]!.question).not.toMatch(/idle spending limit/)
    expect(asked[0]!.question).not.toMatch(/idle spending limit/)
    await $.turn.complete(turn({ usage: usage({ cache_read_input_tokens: 0, cache_creation_input_tokens: 200502 }) }))
    expect(w.logs.at(-1)).toBe('cold write of 201k tokens paid ($4.01). Keeping the cache warm for 3h00m so it is not paid again today; /keepwarm off to stop.')
  })

  test("guard test with Don't send drops the prompt", async ($, on) => {
    mock.clock(on, { now: START })
    const w = world(on, [])
    answering(on, "Don't send")
    await $.session.start(session)
    await $.command.run(run('cache-tax', 'guard test'))
    const r = await $.prompt.submit(prompt('one'))
    expect(r.drop).toBe('cache-tax test: not sent.')
    expect(w.entered).toEqual([])
  })

  for (const [floor, asks] of [[5, false], [4, true]] as const) {
    test(`with a $${floor} floor, a $4.01 cold send is ${asks ? '' : 'not '}asked about`, async ($, on) => {
      const clock = mock.clock(on, { now: START })
      const w = world(on, [])
      const asked = answering(on, "Don't send")
      await $.session.start(session)
      await $.command.run(run('cache-tax', `guard refuse ${floor}`))
      await $.turn.complete(turn())
      await clock.advance(3 * HOUR)
      const r = await $.prompt.submit(prompt('hi'))
      expect(asked.length).toBe(asks ? 1 : 0)
      expect(r.drop).toBe(asks ? 'cache-tax: not sent, nothing paid ($4.01 saved). Send it again to be asked again, or /clear and start from a note.' : undefined)
      expect(w.entered).toEqual(asks ? [] : ['hi'])
    })
  }

  test('guard test waits for a prompt a person sent, so a notification is neither asked about nor dropped', async ($, on) => {
    mock.clock(on, { now: START })
    const w = world(on, [])
    const asked = answering(on, "Don't send")
    await $.session.start(session)
    await $.turn.complete(turn())
    await $.command.run(run('cache-tax', 'guard test'))
    expect((await $.prompt.submit({ text: 'agent finished', wait: false, origin: { kind: 'task-notification' } })).drop).toBe(undefined)
    expect(asked.length).toBe(0)
    expect((await $.prompt.submit(prompt('mine'))).drop).toBe('cache-tax test: not sent.')
    expect(asked.length).toBe(1)
    expect(w.entered).toEqual(['agent finished'])
  })

  test('/clear disarms a pending guard test', async ($, on) => {
    mock.clock(on, { now: START })
    const w = world(on, [])
    const asked = answering(on, "Don't send")
    await $.session.start(session)
    await $.turn.complete(turn())
    await $.command.run(run('cache-tax', 'guard test'))
    await $.session.end({ reason: 'clear', sessionId: 'S1', resume: { id: 'S1' } })
    await $.prompt.submit(prompt('fresh'))
    expect(asked.length).toBe(0)
    expect(w.entered).toEqual(['fresh'])
  })

  test('guard test into a cache that really is cold scores the write it pays', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const w = world(on, [warm, warm, warm, warm])
    answering(on, 'Send anyway ($4.01)')
    await $.session.start(session)
    await $.turn.complete(turn())
    await clock.advance(3 * HOUR)
    await $.command.run(run('cache-tax', 'guard test'))
    expect((await $.prompt.submit(prompt('hi'))).drop).toBe(undefined)
    await $.turn.complete(turn({ usage: usage({ cache_read_input_tokens: 0, cache_creation_input_tokens: 200502 }) }))
    expect(w.logs.at(-1)).toMatch(/cold write of 201k tokens paid/)
  })

  test('guard test into a cold cache scores a partial rewrite as the cold write it is', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const w = world(on, [warm, warm, warm, warm])
    answering(on, 'Send anyway ($4.01)')
    await $.session.start(session)
    await $.turn.complete(turn())
    await clock.advance(3 * HOUR)
    await $.command.run(run('cache-tax', 'guard test'))
    expect((await $.prompt.submit(prompt('hi'))).drop).toBe(undefined)
    await $.turn.complete(turn({ usage: usage({ cache_read_input_tokens: 160000, cache_creation_input_tokens: 40000 }) }))
    expect(w.logs.at(-1)).toMatch(/cold write of 40k tokens paid/)
  })

  test('guard test answered after the cache went cold meanwhile scores the write it pays', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const w = world(on, [warm, warm, warm, warm])
    let answer = (_: string) => {}
    let opened = () => {}
    const open = new Promise<void>(r => { opened = r })
    on('tool.call', { tool: 'AskUserQuestion' }, async (_$, e) => {
      const q = e.questions[0]!
      const a = await new Promise<string>(r => { answer = r; opened() })
      return { result: { questions: e.questions, answers: { [q.question]: a } } }
    })
    await $.session.start(session)
    await $.turn.complete(turn())
    await clock.advance(59 * MIN)
    await $.command.run(run('cache-tax', 'guard test'))
    const pending = $.prompt.submit(prompt('hi'))
    await open
    await clock.advance(2 * MIN)
    answer('Send anyway ($4.01)')
    expect((await pending).drop).toBe(undefined)
    await $.turn.complete(turn({ usage: usage({ cache_read_input_tokens: 160000, cache_creation_input_tokens: 40000 }) }))
    expect(w.logs.at(-1)).toMatch(/cold write of 40k tokens paid/)
  })

  test('a /clear while guard test reads the clock after the answer sends nothing', async ($, on) => {
    let hold: Promise<void> | null = null
    let releaseClock = () => {}
    let readHeld = () => {}
    const reading = new Promise<void>(r => { readHeld = r })
    on('clock.now', async () => {
      const h = hold
      hold = null
      if (h) { readHeld(); await h }
      return { value: START }
    })
    on('clock.after', () => new Promise<{ value: void }>(() => {}))
    const w = world(on, [])
    on('tool.call', { tool: 'AskUserQuestion' }, ($, e) => {
      const q = e.questions[0]!
      // The mod's next clock read, the one after the answer, is held.
      hold = new Promise<void>(r => { releaseClock = r })
      return { result: { questions: e.questions, answers: { [q.question]: 'Send anyway ($4.01)' } } }
    })
    await $.session.start(session)
    await $.turn.complete(turn())
    await $.command.run(run('cache-tax', 'guard test'))
    const pending = $.prompt.submit(prompt('hi'))
    await reading
    await $.session.end({ reason: 'clear', sessionId: 'S1', resume: { id: 'S1' } })
    releaseClock()
    expect((await pending).drop).toMatch(/conversation changed while the question was open/)
    expect(w.entered).toEqual([])
  })

  test('a /clear while a dismissed cold send reads the clock for its refusal drops the prompt as moved', async ($, on) => {
    let now = START
    let hold: Promise<void> | null = null
    let releaseClock = () => {}
    let readHeld = () => {}
    const reading = new Promise<void>(r => { readHeld = r })
    on('clock.now', async () => {
      const h = hold
      hold = null
      if (h) { readHeld(); await h }
      return { value: now }
    })
    on('clock.after', () => new Promise<{ value: void }>(() => {}))
    const w = world(on, [])
    on('tool.call', { tool: 'AskUserQuestion' }, () => {
      // The mod's next clock read, the one for the refusal, is held.
      hold = new Promise<void>(r => { releaseClock = r })
      return { deny: 'dismissed' }
    })
    await $.session.start(session)
    await $.turn.complete(turn())
    now = START + 3 * HOUR
    const pending = $.prompt.submit(prompt('hi'))
    await reading
    await $.session.end({ reason: 'clear', sessionId: 'S1', resume: { id: 'S1' } })
    releaseClock()
    expect((await pending).drop).toMatch(/conversation changed while the question was open/)
    expect(w.entered).toEqual([])
  })

  test('a turn that ends while a dismissed cold send reads the clock earns no free resend', async ($, on) => {
    let now = START
    let hold: Promise<void> | null = null
    let releaseClock = () => {}
    let readHeld = () => {}
    const reading = new Promise<void>(r => { readHeld = r })
    on('clock.now', async () => {
      const h = hold
      hold = null
      if (h) { readHeld(); await h }
      return { value: now }
    })
    on('clock.after', () => new Promise<{ value: void }>(() => {}))
    const w = world(on, [])
    let asked = 0
    on('tool.call', { tool: 'AskUserQuestion' }, () => {
      if (!asked++) hold = new Promise<void>(r => { releaseClock = r })
      return { deny: 'dismissed' }
    })
    await $.session.start(session)
    await $.turn.complete(turn())
    now = START + 3 * HOUR
    const pending = $.prompt.submit(prompt('hi'))
    await reading
    // Another turn ends while the refusal waits on the clock: the refusal was recorded for the request before it.
    await $.turn.complete(turn())
    releaseClock()
    expect((await pending).drop).toMatch(/Send it again to pay it/)
    now = START + 6 * HOUR
    // The next cold send is about the newer turn, so it is asked about, not let through as the one resend.
    expect((await $.prompt.submit(prompt('again'))).drop).toMatch(/Send it again to pay it/)
    expect(asked).toBe(2)
    expect(w.entered).toEqual([])
  })

  test('guard test prices the send at the model selected now', async ($, on) => {
    mock.clock(on, { now: START })
    let model = 'claude-haiku-5-5'
    world(on, [], { model: () => model })
    const asked = answering(on, "Don't send")
    await $.session.start(session)
    await $.turn.complete(turn({ usage: usage({ model: 'claude-haiku-5-5' }) }))
    model = 'claude-fable-5-1'
    await $.command.run(run('cache-tax', 'guard test'))
    await $.prompt.submit(prompt('hi'))
    expect(asked[0]!.options).toEqual(['Send anyway ($4.01)', "Don't send"])
  })

  test('an answer that arrives after a resume moved the process sends, scores and stores nothing', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const store = new Map<string, unknown>()
    let sid = 'S1'
    const w = world(on, [], { store, sid: () => sid })
    let answer = (_: string | null) => {}
    let opened = () => {}
    const open = new Promise<void>(r => { opened = r })
    const asked: string[] = []
    on('tool.call', { tool: 'AskUserQuestion' }, async (_$, e) => {
      const q = e.questions[0]!
      asked.push(q.question)
      const a = await new Promise<string | null>(r => { answer = r; opened() })
      if (a === null) return { deny: 'dismissed' }
      return { result: { questions: e.questions, answers: { [q.question]: a } } }
    })
    await $.session.start(session)
    await $.turn.complete(turn())
    await clock.advance(3 * HOUR)
    const pending = $.prompt.submit(prompt('hi'))
    await open
    expect(asked.length).toBe(1)
    await $.session.end({ reason: 'resume', sessionId: 'S1', resume: { id: 'S1' } })
    sid = 'S2'
    await $.classic.SessionStart({ session_id: 'S2', source: 'resume', seconds_since_last_response: 7200, context_tokens: 200000, prompt_cache_likely_expired: true })
    answer(null)
    expect((await pending).drop).toMatch(/conversation changed while the question was open/)
    expect(w.entered).toEqual([])
    expect(store.has('acked:S2')).toBe(false)
    expect(store.has('acked:S1')).toBe(false)
  })

  test('a dismissed dialog stores the refusal, so a resend from a new process goes through', async ($, on) => {
    mock.clock(on, { now: 10 * HOUR })
    const store = new Map<string, unknown>()
    world(on, [], { store })
    answering(on, null)
    await $.session.start({ ...session, isInteractive: false })
    await $.classic.SessionStart({ session_id: 'S1', source: 'resume', seconds_since_last_response: 7200, context_tokens: 200000, prompt_cache_likely_expired: true })
    expect((await $.prompt.submit(prompt('hi'))).drop).toMatch(/Send it again to pay it/)
    expect(store.get('acked:S1')).toBe(8 * HOUR)
  })
})

describe('the Auto keepwarm option', () => {
  const off = { options: { autoWarm: 'off' } }

  test('is on unless it is off', async () => {
    expect(autoWarmFrom(undefined)).toBe(true)
    expect(autoWarmFrom({})).toBe(true)
    expect(autoWarmFrom({ autoWarm: 'on' })).toBe(true)
    expect(autoWarmFrom({ autoWarm: 'off' })).toBe(false)
  })

  test('off: a paid cold write is scored but does not arm keepwarm, and the refusal says so', off, async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const w = world(on, [warm, warm, warm, warm])
    await $.session.start(session)
    await $.turn.complete(turn())
    await clock.advance(3 * HOUR)
    expect((await $.prompt.submit(prompt('hi'))).drop).toMatch(/Send it again to pay it, and keepwarm stays off \(\/keepwarm to arm it\)\. Or \/clear/)
    await $.prompt.submit(prompt('hi'))
    await $.turn.complete(turn({ usage: usage({ cache_read_input_tokens: 0, cache_creation_input_tokens: 200502 }) }))
    expect(w.logs.at(-1)).toMatch(/cold write of 201k tokens paid \(\$4\.01\)/)
    expect(w.logs.at(-1)).not.toMatch(/Keeping the cache warm/)
    await clock.advance(2 * HOUR)
    expect(w.forks.length).toBe(0)
    expect((await $.command.run(run('cache-tax', 'status'))).text).toMatch(/Session: 1 cold write paid, \$4\.01/)
  })

  test('off: the question says keepwarm stays off after Send anyway', off, async ($, on) => {
    const clock = mock.clock(on, { now: START })
    world(on, [])
    const asked = answering(on, "Don't send")
    await $.session.start(session)
    await $.turn.complete(turn())
    await clock.advance(3 * HOUR)
    await $.prompt.submit(prompt('hi'))
    expect(asked[0]!.question).toMatch(/\nKeepwarm: stays off \(\/keepwarm to arm it\)\.\nSend anyway\?$/)
  })

  test('off: a window armed by hand is promised until its deadline, and keeps pinging after a paid cold write', off, async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const w = world(on, [warm, warm, warm, warm, warm, warm])
    const asked = answering(on, 'Send anyway ($4.01)')
    await $.session.start(session)
    await $.turn.complete(turn())
    await clock.advance(2 * HOUR)
    await $.command.run(run('keepwarm', '90m'))
    await clock.advance(20 * MIN)
    const forks = w.forks.length
    expect((await $.prompt.submit(prompt('hi'))).drop).toBe(undefined)
    expect(asked.at(-1)?.question).toMatch(/\nKeepwarm: if rewritten, up to 1h10m,/)
    await $.turn.complete(turn({ usage: usage({ cache_read_input_tokens: 0, cache_creation_input_tokens: 200502 }) }))
    expect(w.logs.at(-1)).toMatch(/cold write of 201k tokens paid/)
    expect(w.logs.at(-1)).not.toMatch(/Keeping the cache warm/)
    await clock.advance(50 * MIN)
    expect(w.forks.length).toBe(forks + 1)
  })

  test('off: always still renews for six hours after a paid cold write and keeps pinging', off, async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const w = world(on, [warm, warm, warm, warm, warm, warm, warm, warm])
    await $.session.start(session)
    await $.turn.complete(turn())
    await $.command.run(run('keepwarm', 'always'))
    await $.command.run(run('cache-tax', 'guard warn'))
    await clock.advance(7 * HOUR)
    await $.prompt.submit(prompt('hi'))
    expect(w.logs.at(-1)).toMatch(/Sending anyway; keepwarm will be armed for up to 6h00m, but may stop sooner/)
    const forks = w.forks.length
    await $.turn.complete(turn({ usage: usage({ cache_read_input_tokens: 0, cache_creation_input_tokens: 200502 }) }))
    expect(w.status.at(-1)).toMatch(/^keepwarm 6h00m left/)
    await clock.advance(50 * MIN)
    expect(w.forks.length).toBe(forks + 1)
  })
})

describe('always with a window of its own, beside the guard question', () => {
  for (const options of [{}, { autoWarm: 'off' }] as Record<string, string>[]) {
    test(`the question promises the always window (autoWarm ${JSON.stringify(options)})`, { options }, async ($, on) => {
      const clock = mock.clock(on, { now: START })
      world(on, [warm, warm, warm, warm, warm, warm, warm, warm, warm, warm, warm, warm, warm, warm, warm, warm, warm, warm, warm, warm, warm, warm, warm, warm, warm, warm, warm, warm, warm, warm])
      const asked = answering(on, "Don't send")
      await $.session.start(session)
      await $.turn.complete(turn())
      await $.command.run(run('keepwarm', 'always 24h'))
      // Pings hold the cache through the 24h window; it goes cold an hour after they stop.
      await clock.advance(25 * HOUR)
      await $.prompt.submit(prompt('hi'))
      expect(asked.at(-1)?.question).toMatch(/\nKeepwarm: if rewritten, up to 24h00m,/)
    })
  }
})

describe('always with a window of its own, against a finishing turn and a paid cold write', () => {
  test('always set during a running turn is renewed from that turn\'s end', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const w = world(on, [warm, warm, warm])
    await $.session.start(session)
    await $.turn.complete(turn())
    for await (const c of $.turn.step({ turnId: 'running', index: 0, model: 'claude-fable-5-1', messageCount: 3 })) void c
    await $.command.run(run('keepwarm', 'always 1h'))
    await clock.advance(20 * MIN)
    await $.turn.complete(turn({ turnId: 'running', durationMs: 20 * MIN }))
    expect(w.status.at(-1)).toMatch(/^keepwarm 1h00m left/)
  })

  test('shortening always while a turn reads the old setting leaves the new window', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const store = new Map<string, unknown>([['always', 168 * HOUR]])
    let hold = false
    let release = () => {}
    let readHeld = () => {}
    const held = new Promise<void>(r => { readHeld = r })
    const w = world(on, [], {
      store,
      storeGate: async (op, key) => { if (hold && op === 'get' && key === 'always') { hold = false; readHeld(); await new Promise<void>(r => { release = r }) } },
    })
    await $.session.start(session)
    await $.turn.complete(turn())
    hold = true
    const finishing = $.turn.complete(turn())
    await held
    await $.command.run(run('keepwarm', 'always 1h'))
    release()
    await finishing
    expect(store.get('always')).toBe(HOUR)
    expect(w.status.at(-1)).toMatch(/^keepwarm 1h00m left/)
    void clock
  })

  test('shortening always while a renewal waits on the clock leaves the new window, in memory and in the store', async ($, on) => {
    const now = START
    let holdNext = false
    let release = () => {}
    let readHeld = () => {}
    const held = new Promise<void>(r => { readHeld = r })
    on('clock.now', async () => {
      if (holdNext) { holdNext = false; readHeld(); await new Promise<void>(r => { release = r }) }
      return { value: now }
    })
    on('clock.after', () => new Promise<{ value: void }>(() => {}))
    const store = new Map<string, unknown>([['always', 168 * HOUR]])
    // The renewal's clock read is the one right after its read of the always setting.
    const w = world(on, [], { store, storeGate: async (op, key) => { if (op === 'get' && key === 'always' && armRead) { armRead = false; holdNext = true } } })
    let armRead = false
    await $.session.start(session)
    await $.turn.complete(turn())
    armRead = true
    const finishing = $.turn.complete(turn())
    await held
    await $.command.run(run('keepwarm', 'always 1h'))
    release()
    await finishing
    expect(store.get('always')).toBe(HOUR)
    expect(store.get('deadline:S1')).toBe(now + HOUR)
    expect(w.status.at(-1)).toMatch(/^keepwarm 1h00m left/)
  })

  test('always 1h is not stretched to three hours by a paid cold write', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const w = world(on, [warm, warm, warm, warm])
    await $.session.start(session)
    await $.turn.complete(turn())
    await $.command.run(run('keepwarm', 'always 1h'))
    await $.command.run(run('cache-tax', 'guard warn'))
    await clock.advance(3 * HOUR)
    await $.prompt.submit(prompt('hi'))
    expect(w.logs.at(-1)).toMatch(/keepwarm will be armed for up to 1h00m, but may stop sooner/)
    await $.turn.complete(turn({ usage: usage({ cache_read_input_tokens: 0, cache_creation_input_tokens: 200502 }) }))
    expect(w.logs.at(-1)).toMatch(/cold write of 201k tokens paid/)
    expect(w.logs.at(-1)).not.toMatch(/Keepwarm armed for up to 3h00m/)
    expect(w.status.at(-1)).toMatch(/^keepwarm 1h00m left/)
  })
})

// A consumer seated beside the mod: the way another plugin calls the noun. `register` closes over nothing of this file.
const peek: Plugin = {
  name: 'peek',
  register(on) {
    on('command.run', { command: 'peek' }, async $ => ({ text: JSON.stringify(await $.cacheTax.status()) }))
  },
}
const peekCmd = { command: 'peek', args: '', origin: { kind: 'composer' }, presentation: { isFullscreen: false, columns: 80 } } as unknown as CommandRunInput

describe('$.cacheTax noun', () => {
  test('status reads keepwarm off, then on with the window left', { plugins: [peek] }, async ($, on) => {
    mock.clock(on, { now: START })
    world(on, [])
    await $.session.start({ ...session, surface: 'terminal', isInteractive: true })
    const read = async () => JSON.parse(((await $.command.run(peekCmd)) as { text: string }).text)
    expect(await read()).toMatchObject({ keepwarm: 'off', leftMs: 0, cold: null, guard: 'refuse', coldWrites: 0 })
    await $.command.run(run('keepwarm', '90m'))
    await $.turn.complete(turn())
    expect(await read()).toMatchObject({ keepwarm: 'on', leftMs: 90 * MIN, cold: false })
    // The time to the next ping is not part of the contract: it would need the real schedule, not the ping period.
    expect('nextPingMs' in await read()).toBe(false)
  })

  test('status names the always window and the guard floor', { plugins: [peek] }, async ($, on) => {
    mock.clock(on, { now: START })
    world(on, [])
    await $.session.start({ ...session, surface: 'terminal', isInteractive: true })
    const read = async () => JSON.parse(((await $.command.run(peekCmd)) as { text: string }).text)
    expect(await read()).toMatchObject({ always: false, alwaysMs: null, autoWarm: true, guard: 'refuse', guardFloorUsd: null })
    await $.command.run(run('keepwarm', 'always 24h'))
    await $.command.run(run('cache-tax', 'guard refuse 5'))
    expect(await read()).toMatchObject({ always: true, alwaysMs: 24 * HOUR, guard: 'refuse', guardFloorUsd: 5 })
    await $.command.run(run('cache-tax', 'guard warn'))
    expect(await read()).toMatchObject({ guard: 'warn', guardFloorUsd: null })
  })
})

describe('limiting ping spend during an idle break', () => {
  // 20k of context re-writes for $0.40 on Fable 5.1. A ping that reads it and thinks 5,000 tokens costs $0.26, and twice
  // that is more than the rewrite; one that answers in a token costs half a cent.
  const small = { live: { tokens: 20000 } }
  const dear: ForkAnswer = { read: 20000, write: 0, out: 5000 }
  const cheap: ForkAnswer = { read: 20000, write: 0, out: 1 }
  const skipped = (logs: string[]) => logs.filter(line => /skipped a ping/.test(line))

  test('caps a long break, exposes the skip, and a main turn resets the budget', { plugins: [peek] }, async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const w = world(on, Array.from({ length: 60 }, () => warm), { model: 'claude-opus-5-5', live: { tokens: 200000 } })
    await $.session.start(session)
    await $.turn.complete(turn({ usage: usage({ model: 'claude-opus-5-5' }) }))
    await $.command.run(run('keepwarm', 'always 48h'))
    await clock.advance(24 * HOUR)
    expect(w.forks.length).toBe(19)
    const before = JSON.parse((await $.command.run(peekCmd)).text!)
    expect(before.pingSkipped).toBe(true)
    expect(Math.abs(before.idlePingUsd - 19 * 0.040028) < 1e-6).toBe(true)
    await $.turn.complete(turn({ usage: undefined, reason: 'error', isAborted: true }))
    expect(JSON.parse((await $.command.run(peekCmd)).text!).pingSkipped).toBe(true)
    await $.turn.complete(turn({ usage: usage({ model: 'claude-opus-5-5' }) }))
    const reset = JSON.parse((await $.command.run(peekCmd)).text!)
    expect(reset).toMatchObject({ pingSkipped: false, idlePingUsd: 0 })
    await clock.advance(50 * MIN)
    expect(w.forks.length).toBe(20)
  })

  test('an expensive outlier does not price every later break', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const w = world(on, [cheap, dear, cheap], small)
    await $.session.start(session)
    await $.turn.complete(turn())
    await $.command.run(run('keepwarm', '6h'))
    await clock.advance(100 * MIN)
    await $.turn.complete(turn())
    await clock.advance(50 * MIN)
    expect(w.forks.length).toBe(3)
    expect(skipped(w.logs)).toEqual([])
  })

  for (const action of ['stop', 'turn'] as const) {
    test(`a billed ping finishing after ${action} is charged only to its own break`, { plugins: [peek] }, async ($, on) => {
      const clock = mock.clock(on, { now: START })
      let calls = 0
      let release = () => {}
      let opened = () => {}
      const waiting = new Promise<void>(resolve => { opened = resolve })
      const w = world(on, [cheap, dear, cheap], { ...small, gate: async () => {
        if (++calls === 2) await new Promise<void>(resolve => { release = resolve; opened() })
      } })
      await $.session.start(session)
      await $.turn.complete(turn())
      await $.command.run(run('keepwarm', '6h'))
      await clock.advance(50 * MIN)
      const advance = clock.advance(50 * MIN)
      await waiting
      if (action === 'stop') await $.command.run(run('keepwarm', 'off'))
      else await $.turn.complete(turn())
      release()
      await advance
      const status = JSON.parse((await $.command.run(peekCmd)).text!)
      if (action === 'stop') {
        expect(status.idlePingUsd > 0.26).toBe(true)
        await $.command.run(run('keepwarm', '6h'))
        expect(JSON.parse((await $.command.run(peekCmd)).text!).idlePingUsd > 0.26).toBe(true)
        expect(w.forks.length).toBe(2)
      } else {
        expect(status.idlePingUsd).toBe(0)
        await clock.advance(50 * MIN)
        expect(w.forks.length).toBe(3)
      }
    })
  }

  test('a failed ping with reported usage still consumes the idle budget', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const failed: ForkAnswer = { isAnswered: false, reason: 'api-error', status: 429, error: 'rate_limit', usage: usage({ cache_read_input_tokens: 20000, cache_creation_input_tokens: 0, output_tokens: 5000 }) }
    const w = world(on, [cheap, failed, cheap], small)
    await $.session.start(session)
    await $.turn.complete(turn())
    await $.command.run(run('keepwarm', '6h'))
    await clock.advance(101 * MIN)
    expect(w.forks.length).toBe(2)
    expect(skipped(w.logs).length).toBe(1)
  })

  test('re-arming without a main turn cannot reset the spent budget', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const w = world(on, Array.from({ length: 60 }, () => warm), { model: 'claude-opus-5-5', live: { tokens: 200000 } })
    await $.session.start(session)
    await $.turn.complete(turn())
    await $.command.run(run('keepwarm', '48h'))
    await clock.advance(950 * MIN)
    expect(w.forks.length).toBe(19)
    await $.command.run(run('keepwarm', 'off'))
    await $.command.run(run('keepwarm', '48h'))
    await clock.advance(50 * MIN)
    expect(w.forks.length).toBe(19)
    expect(skipped(w.logs).length).toBe(1)
  })

  test('prices the next ping at the live model even without a main turn', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    let model = 'claude-fable-5-1'
    const w = world(on, [cheap, cheap], { ...small, model: () => model })
    await $.session.start(session)
    await $.turn.complete(turn())
    await $.command.run(run('keepwarm', '6h'))
    await clock.advance(50 * MIN)
    model = 'claude-haiku-5-5'
    await clock.advance(50 * MIN)
    expect(w.forks.length).toBe(1)
    expect(skipped(w.logs)[0]).toMatch(/rewrite \(\$0\.00\)/)
  })

  test('off during the new model read cancels the pending ping', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    let hold = false
    let release = () => {}
    let opened = () => {}
    const waiting = new Promise<void>(resolve => { opened = resolve })
    const w = world(on, [cheap], { ...small, modelGate: async () => {
      if (hold) await new Promise<void>(resolve => { release = resolve; opened() })
    } })
    await $.session.start(session)
    await $.turn.complete(turn())
    await $.command.run(run('keepwarm', '6h'))
    hold = true
    const advance = clock.advance(50 * MIN)
    await waiting
    await $.command.run(run('keepwarm', 'off'))
    release()
    await advance
    expect(w.forks.length).toBe(0)
    expect(w.status.at(-1)).toBe(undefined)
  })

  test('the Ping floor is a number of 0 or more, else 2', async () => {
    expect(pingFloorFrom(undefined)).toBe(2)
    expect(pingFloorFrom({})).toBe(2)
    expect(pingFloorFrom({ pingFloor: 0 })).toBe(0)
    expect(pingFloorFrom({ pingFloor: 1.5 })).toBe(1.5)
    expect(pingFloorFrom({ pingFloor: -1 })).toBe(2)
    expect(pingFloorFrom({ pingFloor: '3' })).toBe(2)
  })

  test('skips at the budget, says why, and lets the cache go cold', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const w = world(on, [dear, dear], small)
    await $.session.start(session)
    await $.turn.complete(turn())
    await $.command.run(run('keepwarm', '6h'))
    await clock.advance(50 * MIN)
    // No receipt yet: the first ping always goes out.
    expect(w.forks.length).toBe(1)
    await clock.advance(50 * MIN)
    expect(w.forks.length).toBe(1)
    expect(skipped(w.logs)).toEqual(['keepwarm skipped a ping: this break spent $0.26; the next ping is estimated at $0.26, reaching the rewrite ($0.40) divided by 2. The cache is left to go cold; your next turn starts a new budget. Ping floor 0 disables this limit.'])
    expect(w.status.at(-1)).toBe('keepwarm 4h20m left · ping skipped, idle budget $0.20 reached · last ping read 20k $0.26 · 20k tokens · 1h rewrite up to $0.40')
    // The skip waits for the cold mark, an hour after the last ping, and sends nothing on the way.
    await clock.advance(10 * MIN)
    expect(w.status.at(-1)).toMatch(/^keepwarm paused · cold now, no pings until the next turn · window ends in /)
    await clock.advance(3 * HOUR)
    expect(w.forks.length).toBe(1)
    await $.turn.complete(turn())
    await clock.advance(50 * MIN)
    expect(w.forks.length).toBe(1)
    expect(skipped(w.logs).length).toBe(2)
  })

  test('pings while spend including the next estimate stays within budget', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const w = world(on, [cheap, cheap, cheap], small)
    await $.session.start(session)
    await $.turn.complete(turn())
    await $.command.run(run('keepwarm', '6h'))
    await clock.advance(150 * MIN)
    expect(w.forks.length).toBe(3)
    expect(skipped(w.logs)).toEqual([])
  })

  test('says the reason once per idle break', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const w = world(on, [dear, dear, dear], small)
    await $.session.start(session)
    await $.turn.complete(turn())
    await $.command.run(run('keepwarm', '6h'))
    await clock.advance(100 * MIN)
    expect(skipped(w.logs).length).toBe(1)
    // Each turn starts another budget, even when its first ping is already too expensive.
    for (let i = 0; i < 2; i++) {
      await clock.advance(5 * MIN)
      await $.turn.complete(turn())
      await clock.advance(50 * MIN)
      expect(w.status.at(-1)).toMatch(/· ping skipped/)
    }
    expect(w.forks.length).toBe(1)
    expect(skipped(w.logs).length).toBe(3)
  })

  test('the Ping floor option divides the rewrite into a budget', { options: { pingFloor: 100 } }, async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const w = world(on, [cheap, cheap], small)
    await $.session.start(session)
    await $.turn.complete(turn())
    await $.command.run(run('keepwarm', '6h'))
    await clock.advance(100 * MIN)
    expect(w.forks.length).toBe(1)
    expect(skipped(w.logs)[0]).toMatch(/next ping is estimated at \$0\.01, reaching the rewrite \(\$0\.40\) divided by 100/)
  })

  test('a Ping floor of 0 never skips', { options: { pingFloor: 0 } }, async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const w = world(on, [dear, dear, dear], small)
    await $.session.start(session)
    await $.turn.complete(turn())
    await $.command.run(run('keepwarm', '6h'))
    await clock.advance(150 * MIN)
    expect(w.forks.length).toBe(3)
    expect(skipped(w.logs)).toEqual([])
  })

  // The receipt priced the context and model of its own moment: a ping now reads today's context at today's prices.
  test('after a compaction, a ping is priced at the smaller context, not at the old receipt', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const live = { tokens: 200000 }
    const opus = usage({ model: 'claude-opus-5' })
    const w = world(on, [{ read: 200000, write: 0 }, { read: 15000, write: 0 }], { live, model: 'claude-opus-5' })
    await $.session.start(session)
    await $.turn.complete(turn({ usage: opus }))
    await $.command.run(run('keepwarm', '6h'))
    await clock.advance(50 * MIN)
    expect(w.forks.length).toBe(1)
    await $.session.compact({ trigger: 'manual', messages: [{ role: 'user', text: 'summary', toolUses: [] }] })
    live.tokens = 15000
    await $.turn.complete(turn({ usage: opus }))
    await clock.advance(50 * MIN)
    expect(skipped(w.logs)).toEqual([])
    expect(w.forks.length).toBe(2)
  })

  test('after a compaction, the last ping\'s cache write is capped at what a warm ping writes against the smaller context', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const live = { tokens: 400000 }
    // Still warm: a write under a tenth of the read.
    const w = world(on, [{ read: 400000, write: 30000 }, { read: 40000, write: 0 }], { live })
    await $.session.start(session)
    await $.turn.complete(turn())
    await $.command.run(run('keepwarm', '6h'))
    await clock.advance(50 * MIN)
    expect(w.forks.length).toBe(1)
    await $.session.compact({ trigger: 'manual', messages: [{ role: 'user', text: 'summary', toolUses: [] }] })
    live.tokens = 40000
    await $.turn.complete(turn())
    await clock.advance(50 * MIN)
    expect(skipped(w.logs)).toEqual([])
    expect(w.forks.length).toBe(2)
  })

  test('after a switch to a cheaper model, a ping is priced at the new model, not at the old receipt', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const w = world(on, [{ read: 80000, write: 0 }, { read: 80000, write: 0 }], { live: { tokens: 80000 }, model: 'claude-opus-5' })
    await $.session.start(session)
    await $.turn.complete(turn({ usage: usage({ model: 'claude-opus-5' }) }))
    await $.command.run(run('keepwarm', '6h'))
    await clock.advance(50 * MIN)
    await $.turn.complete(turn({ usage: usage({ model: 'claude-haiku-5-5' }) }))
    await clock.advance(50 * MIN)
    expect(skipped(w.logs)).toEqual([])
    expect(w.forks.length).toBe(2)
  })

  test('an unknown context is no cheap rewrite: the ping goes out', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const live: { tokens?: number } = { tokens: 20000 }
    const w = world(on, [dear, dear], { live })
    await $.session.start(session)
    await $.turn.complete(turn())
    await $.command.run(run('keepwarm', '6h'))
    await clock.advance(50 * MIN)
    // A compaction zeroes the context, and a turn that reports no usage leaves it at zero.
    await $.session.compact({ trigger: 'manual', messages: [{ role: 'user', text: 'summary', toolUses: [] }] })
    live.tokens = undefined
    await $.turn.complete(turn({ usage: undefined }))
    await clock.advance(50 * MIN)
    expect(skipped(w.logs)).toEqual([])
    expect(w.forks.length).toBe(2)
  })

  test('/keepwarm off while a skip waits for the cold mark: nothing pings, and a later window says it again', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const w = world(on, [dear, dear], small)
    await $.session.start(session)
    await $.turn.complete(turn())
    await $.command.run(run('keepwarm', '6h'))
    await clock.advance(100 * MIN)
    expect(skipped(w.logs).length).toBe(1)
    await clock.advance(5 * MIN)
    await $.command.run(run('keepwarm', 'off'))
    expect(w.status.at(-1)).toBe(undefined)
    await clock.advance(HOUR)
    expect(w.forks.length).toBe(1)
    await $.turn.complete(turn())
    await $.command.run(run('keepwarm', '6h'))
    await clock.advance(50 * MIN)
    expect(w.forks.length).toBe(1)
    expect(skipped(w.logs).length).toBe(2)
  })

  test('/clear while a skip waits: the receipt priced the old conversation, so the new one\'s first ping goes out', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const store = new Map<string, unknown>([['always', true]])
    let sid = 'S1'
    const w = world(on, [dear, dear], { ...small, store, sid: () => sid })
    await $.session.start(session)
    await $.turn.complete(turn())
    await clock.advance(100 * MIN)
    expect(w.forks.length).toBe(1)
    expect(skipped(w.logs).length).toBe(1)
    await clock.advance(5 * MIN)
    await $.session.end({ reason: 'clear', sessionId: 'S1', resume: { id: 'S1' } })
    sid = 'S2'
    await $.classic.SessionStart({ source: 'clear' })
    await $.prompt.submit(prompt('hello'))
    await $.turn.complete(turn())
    await clock.advance(50 * MIN)
    expect(w.forks.length).toBe(2)
    expect(w.status.at(-1)).toMatch(/· ping in 50m · last ping read 20k \$0\.26/)
  })
})

describe('compaction with receipt accounting', () => {
  const step = async ($: Engine, index: number, messageCount = 40) => {
    for await (const chunk of $.turn.step({ turnId: 'combined', index, model: 'claude-fable-5-1', messageCount })) void chunk
  }

  test('a short window uses the ready post-compaction prefix when describing its first ping', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const w = world(on, [{ read: 30000, write: 0 }], { steps: [usage({ cache_read_input_tokens: 0, cache_creation_input_tokens: 30000 })] })
    await $.session.start(session)
    await $.turn.complete(turn())
    await $.session.compact({ trigger: 'auto', messages: [{ role: 'user', text: 'summary', toolUses: [] }] })
    await step($, 0, 3)
    await clock.advance(49 * MIN)
    expect((await $.command.run(run('keepwarm', '2m'))).text).toMatch(/^keepwarm on for 2m, a ping 50m after each idle stretch/)
    await clock.advance(MIN)
    expect(w.forks.length).toBe(1)
  })

  test('off during the first request clock read prevents completion from reopening warming', async ($, on) => {
    let hold = false
    let release = () => {}
    let opened = () => {}
    const held = new Promise<void>(resolve => { opened = resolve })
    on('clock.now', async () => {
      if (hold) {
        hold = false
        await new Promise<void>(resolve => { release = resolve; opened() })
      }
      return { value: START }
    })
    on('clock.after', () => new Promise<{ value: void }>(() => {}))
    on('clock.every', () => new Promise<{ value: void }>(() => {}))
    const w = world(on, [], { steps: [usage({ cache_read_input_tokens: 0, cache_creation_input_tokens: 200000 })] })
    await $.session.start(session)
    await $.turn.complete(turn())
    hold = true
    const pending = step($, 0)
    await held
    await $.command.run(run('keepwarm', 'off'))
    release()
    await pending
    await $.turn.complete(turn({ usage: usage({ cache_read_input_tokens: 0, cache_creation_input_tokens: 200000 }) }))
    expect((await $.command.run(run('keepwarm', 'status'))).text).toBe('keepwarm is off')
    expect(w.logs.at(-1)).toBe('cold write of 200k tokens paid ($4.00).')
  })

  test('off during a paid request preserves its rewrite receipt without arming', async ($, on) => {
    mock.clock(on, { now: START })
    let calls = 0
    let release = () => {}
    let opened = () => {}
    const held = new Promise<void>(resolve => { opened = resolve })
    const w = world(on, [], { live: { tokens: 200000 }, steps: [usage(), usage({ cache_read_input_tokens: 0, cache_creation_input_tokens: 200000 })], stepGate: async () => {
      if (++calls === 2) await new Promise<void>(resolve => { release = resolve; opened() })
    } })
    await $.session.start(session)
    await $.turn.complete(turn())
    await step($, 0)
    const pending = step($, 1)
    await held
    await $.command.run(run('keepwarm', 'off'))
    release()
    await pending
    await $.turn.complete(turn({ usage: usage({ cache_creation_input_tokens: 200500 }) }))
    expect(w.logs.at(-1)).toBe('cold write of 200k tokens paid ($4.00).')
    expect((await $.command.run(run('keepwarm', 'status'))).text).toBe('keepwarm is off')
  })

  test('a paid rewrite before compaction retains its original context after warming resumes', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const w = world(on, [{ read: 30000, write: 0 }], { steps: [usage({ cache_read_input_tokens: 0, cache_creation_input_tokens: 200000 }), usage({ cache_read_input_tokens: 0, cache_creation_input_tokens: 30000 })] })
    await $.session.start(session)
    await $.turn.complete(turn())
    await $.command.run(run('keepwarm', '3h'))
    await step($, 0)
    await $.session.compact({ trigger: 'auto', messages: [{ role: 'user', text: 'summary', toolUses: [] }] })
    await step($, 1, 3)
    await clock.advance(50 * MIN)
    expect(w.forks.length).toBe(1)
    await $.turn.complete(turn({ usage: usage({ cache_read_input_tokens: 0, cache_creation_input_tokens: 230000 }) }))
    expect(w.logs.at(-1)).toMatch(/^cold write of 200k tokens paid \(\$4\.00\)/)
    expect((await $.command.run(run('cache-tax', ''))).text).toMatch(/1 cold write paid/)
  })

  test('a full cache hit with a large write before compaction does not become a rewrite', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const w = world(on, [warm], { steps: [usage({ cache_creation_input_tokens: 200000 }), usage({ cache_read_input_tokens: 0, cache_creation_input_tokens: 30000 })] })
    await $.session.start(session)
    await $.turn.complete(turn())
    await step($, 0)
    await $.session.compact({ trigger: 'auto', messages: [{ role: 'user', text: 'summary', toolUses: [] }] })
    await step($, 1, 3)
    await $.turn.complete(turn({ usage: usage({ cache_creation_input_tokens: 230000 }) }))
    expect(w.logs).toEqual([])
    expect((await $.command.run(run('cache-tax', ''))).text).toMatch(/0 cold writes paid/)
    expect((await $.command.run(run('keepwarm', 'status'))).text).toBe('keepwarm is off')
    await clock.advance(50 * MIN)
    expect(w.forks.length).toBe(0)
  })
})

describe('display option', () => {
  const armed = async ($: Engine, surface: 'terminal' | 'desktop' = 'terminal') => {
    await $.session.start({ ...session, surface, isInteractive: true })
    await $.turn.complete(turn())
    await $.command.run(run('keepwarm', '90m'))
  }

  test('band (the default) draws the row above the prompt', async ($, on) => {
    mock.clock(on, { now: START })
    world(on, [])
    await armed($)
    const ui = await $.ui.mount({ plugin: 'cache-tax', surface: 'terminal', component: 'AbovePrompt', props: bandProps })
    expect(await ui.find({ type: 'Text', text: /^\[>\]$/ })).toBeTruthy()
  })

  for (const surface of ['terminal', 'desktop'] as const) test(`status moves the state to the ${surface} status entry and draws no row`, { options: { display: 'status' } }, async ($, on) => {
    mock.clock(on, { now: START })
    const w = world(on, [])
    await armed($, surface)
    const ui = await $.ui.mount({ plugin: 'cache-tax', surface, component: 'AbovePrompt', props: bandProps })
    expect(await ui.find({ type: 'Image' })).toBe(undefined)
    expect(await ui.find({ type: 'Svg' })).toBe(undefined)
    expect(await ui.find({ type: 'Text', text: /^\[>\]$/ })).toBe(undefined)
    expect(await ui.find({ text: 'cache-tax' })).toBe(undefined)
    expect(w.status.at(-1)).toBe('cache-tax · warm · keepwarm 1h30m left · ping in 50m · 201k tokens · 1h rewrite up to $4.01')
    await $.turn.complete(turn({ usage: usage({ model: 'unpriced-test-model' }) }))
    expect(w.status.at(-1)).toContain('201k tokens')
    expect(w.status.at(-1)).not.toContain('1h rewrite')
    await $.session.compact({ trigger: 'manual', messages: [{ role: 'user', text: 'summary', toolUses: [] }] })
    expect(w.status.at(-1)).not.toContain('tokens')
  })

  test('off is not a choice: it falls back to the band, so running pings always show', { options: { display: 'off' } }, async ($, on) => {
    mock.clock(on, { now: START })
    const w = world(on, [])
    await armed($)
    const ui = await $.ui.mount({ plugin: 'cache-tax', surface: 'terminal', component: 'AbovePrompt', props: bandProps })
    expect(await ui.find({ type: 'Text', text: /^\[>\]$/ })).toBeTruthy()
    expect(w.status.every(text => text === undefined)).toBe(true)
  })
})

// Plan windows as the engine reports them. START is 1970, so a reset four days on is still in the future.
const OPUS = 'claude-opus-5-5'
const weekly = (percentUsed: number, resetsIn = 4 * 24 * HOUR) => ({ kind: 'seven_day', percentUsed, resetsAt: new Date(START + resetsIn).toISOString() })
const fiveHour = (percentUsed: number) => ({ kind: 'five_hour', percentUsed, resetsAt: new Date(START + 4 * HOUR).toISOString() })
const opusTurn = () => turn({ usage: usage({ model: OPUS }) })

describe('guard limits', () => {
  const DAY = 24 * HOUR
  test('sets, stores, shows and restores the mode; bad arguments change nothing; another mode replaces it', { plugins: [peek] }, async ($, on) => {
    mock.clock(on, { now: START })
    const store = new Map<string, unknown>([['guard', 5]])
    world(on, [], { store, model: OPUS, rateLimits: [weekly(16)] })
    await $.session.start(session)
    for (const bad of ['limits 15', 'limits 101%', 'limits $0', 'limits 20% 20%', 'limits $5 $6', 'limits 20% $30 x', 'limits -5%', 'limits fable no-fable', 'limits no-fable no-fable']) {
      expect((await $.command.run(run('cache-tax', `guard ${bad}`))).text).toMatch(/guard limits takes an optional reserve, ceiling and no-fable/)
    }
    expect(store.get('guard')).toBe(5)
    expect((await $.command.run(run('cache-tax', 'guard limits'))).text).toMatch(/guard set to limits: .* when a reported plan window has 15% or less left or the rewrite is \$20\.00 or more; .*on the ceiling alone when there is no recent plan-limit reading\. Fable and Mythos models are judged the same way/)
    expect(store.get('guard')).toEqual({ mode: 'limits', reservePercent: 15, ceilingUsd: 20, fableAndMythos: true })
    expect((await $.command.run(run('cache-tax', 'guard limits no-fable $30'))).text).toMatch(/Fable and Mythos models always ask\. Each guard limits command sets all three, so name the ones you want to keep$/)
    expect(store.get('guard')).toEqual({ mode: 'limits', reservePercent: 15, ceilingUsd: 30, fableAndMythos: false })
    expect((await $.command.run(run('cache-tax', ''))).text).toMatch(/Guard: limits: ask when a plan window has 15% or less left or the rewrite is \$30\.00 or more, and on Fable and Mythos models; /)
    expect(JSON.parse((await $.command.run(peekCmd)).text ?? '{}')).toMatchObject({ guardLimits: { reservePercent: 15, ceilingUsd: 30, fableAndMythos: false } })
    await $.command.run(run('cache-tax', 'guard limits 40% $1'))
    expect(store.get('guard')).toEqual({ mode: 'limits', reservePercent: 40, ceilingUsd: 1, fableAndMythos: true })
    expect((await $.command.run(run('cache-tax', 'guard limits no-fable'))).text).toMatch(/has 15% or less left or the rewrite is \$20\.00 or more; /)
    expect(store.get('guard')).toEqual({ mode: 'limits', reservePercent: 15, ceilingUsd: 20, fableAndMythos: false })
    await $.command.run(run('cache-tax', 'guard limits 20% $30 fable'))
    expect(store.get('guard')).toEqual({ mode: 'limits', reservePercent: 20, ceilingUsd: 30, fableAndMythos: true })
    expect((await $.command.run(run('cache-tax', ''))).text).toMatch(/Guard: limits: ask when a plan window has 20% or less left or the rewrite is \$30\.00 or more; no plan-limit reading yet, so the ceiling alone decides/)
    await $.turn.complete(opusTurn())
    expect((await $.command.run(run('cache-tax', ''))).text).toMatch(/Guard: limits: .*; weekly 16% used, resets in 4d 0h/)
    const status = JSON.parse((await $.command.run(peekCmd)).text ?? '{}')
    expect(status).toMatchObject({ guard: 'refuse', guardFloorUsd: null, guardLimits: { reservePercent: 20, ceilingUsd: 30, fableAndMythos: true } })
    await $.command.run(run('cache-tax', 'guard warn'))
    expect(store.get('guard')).toBe('warn')
    expect(JSON.parse((await $.command.run(peekCmd)).text ?? '{}')).toMatchObject({ guard: 'warn', guardLimits: null })
  })

  test('a stored limits record is restored on start', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const store = new Map<string, unknown>([['guard', { mode: 'limits', reservePercent: 15, ceilingUsd: 20 }]])
    const w = world(on, [], { store, model: OPUS, rateLimits: [weekly(30)] })
    await $.session.start(session)
    await $.turn.complete(opusTurn())
    await clock.advance(70 * MIN)
    expect((await $.prompt.submit(prompt('hi'))).drop).toBe(undefined)
    expect(w.logs.at(-1)).toMatch(/Sending anyway, since your plan limits have room \(weekly 30% used/)
  })

  for (const [used, sends] of [[84, true], [85, false], [86, false]] as const) {
    test(`weekly ${used}% used after a 70-minute break ${sends ? 'sends and is scored' : 'asks'}`, async ($, on) => {
      const clock = mock.clock(on, { now: START })
      const w = world(on, [], { model: OPUS, rateLimits: [weekly(used)] })
      await $.session.start(session)
      await $.command.run(run('cache-tax', 'guard limits'))
      await $.turn.complete(opusTurn())
      await clock.advance(70 * MIN)
      const r = await $.prompt.submit(prompt('hi'))
      if (sends) {
        expect(r.drop).toBe(undefined)
        expect(w.entered).toEqual(['hi'])
        expect(w.logs.at(-1)).toMatch(/= \$1\.60.* Sending anyway, since your plan limits have room \(weekly 84% used, resets in 3d 22h\)/)
        await $.turn.complete(turn({ usage: usage({ model: OPUS, cache_read_input_tokens: 0, cache_creation_input_tokens: 2000 }) }))
        expect(w.logs.at(-1)).toMatch(/cold write of 2k tokens paid/)
      } else {
        expect(r.drop).toMatch(new RegExp(`Asking because the weekly limit is ${used}% used\\.`))
        expect(w.entered).toEqual([])
      }
    })
  }

  test('the overage spend limit is ignored beside a weekly window with room', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const w = world(on, [], { model: OPUS, rateLimits: [{ kind: 'spend_limit', percentUsed: 99, resetsAt: new Date(START + HOUR).toISOString() }, weekly(20)] })
    await $.session.start(session)
    await $.command.run(run('cache-tax', 'guard limits'))
    await $.turn.complete(opusTurn())
    await clock.advance(70 * MIN)
    expect((await $.prompt.submit(prompt('hi'))).drop).toBe(undefined)
    expect(w.entered).toEqual(['hi'])
  })

  test('a five-hour figure over 30 minutes old no longer shows room, so the ceiling alone decides', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const w = world(on, [], { model: OPUS, rateLimits: [fiveHour(10), weekly(20)] })
    await $.session.start(session)
    await $.command.run(run('cache-tax', 'guard limits'))
    await $.turn.complete(opusTurn())
    await clock.advance(70 * MIN)
    expect((await $.prompt.submit(prompt('hi'))).drop).toBe(undefined)
    expect(w.logs.at(-1)).toMatch(/Sending anyway, since it is under your \$20\.00 ceiling and the 5h reading is 1h10m old;/)
    expect(w.entered).toEqual(['hi'])
  })

  for (const [name, limits, wait, why] of [
    ['five-hour', [fiveHour(90), weekly(20)], 70 * MIN, /Asking because the 5h limit is 90% used\./],
    ['weekly', [weekly(90)], 7 * HOUR, /Asking because the weekly limit is 90% used\./],
  ] as const) {
    test(`a ${name} window that was close is still close when its figure is old, so it asks`, async ($, on) => {
      const clock = mock.clock(on, { now: START })
      const w = world(on, [], { model: OPUS, rateLimits: [...limits] })
      await $.session.start(session)
      await $.command.run(run('cache-tax', 'guard limits'))
      await $.turn.complete(opusTurn())
      await clock.advance(wait)
      expect((await $.prompt.submit(prompt('hi'))).drop).toMatch(why)
      expect(w.entered).toEqual([])
    })
  }

  for (const [ceiling, sends] of [['$1.6', false], ['$1.61', true]] as const) {
    test(`a $1.60 rewrite against a ${ceiling} ceiling ${sends ? 'sends' : 'asks, as equality does'}`, async ($, on) => {
      const clock = mock.clock(on, { now: START })
      const w = world(on, [], { model: OPUS, live: { tokens: 200000 }, rateLimits: [weekly(10)] })
      await $.session.start(session)
      await $.command.run(run('cache-tax', `guard limits ${ceiling}`))
      await $.turn.complete(opusTurn())
      await clock.advance(70 * MIN)
      const r = await $.prompt.submit(prompt('hi'))
      if (sends) expect(r.drop).toBe(undefined)
      else expect(r.drop).toMatch(/Asking because the rewrite reaches your \$1\.60 ceiling\./)
    })
  }

  test('a usage lookup that fails at the send leaves the close window this process last read standing', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    let failing = false
    const w = world(on, [], { model: OPUS, rateLimits: [weekly(95)], usageGate: async () => { if (failing) throw new Error('usage down') } })
    await $.session.start(session)
    await $.command.run(run('cache-tax', 'guard limits'))
    await $.turn.complete(opusTurn())
    await clock.advance(70 * MIN)
    failing = true
    expect((await $.prompt.submit(prompt('hi'))).drop).toMatch(/Asking because the weekly limit is 95% used\./)
    expect(w.entered).toEqual([])
  })

  for (const [name, limits, why] of [
    ['a weekly window beside a five-hour entry with no reset time', [{ kind: 'five_hour', percentUsed: 10 }, weekly(95)], /Asking because the weekly limit is 95% used\./],
    ['a five-hour window with no weekly entry', [fiveHour(95)], /Asking because the 5h limit is 95% used\./],
  ] as const) {
    test(`${name} still counts when it is close, though the reading as a whole cannot show room`, async ($, on) => {
      const clock = mock.clock(on, { now: START })
      const w = world(on, [], { model: OPUS, rateLimits: [...limits] as SessionRateLimit[] })
      await $.session.start(session)
      await $.command.run(run('cache-tax', 'guard limits'))
      await $.turn.complete(opusTurn())
      await clock.advance(70 * MIN)
      expect((await $.prompt.submit(prompt('hi'))).drop).toMatch(why)
      expect(w.entered).toEqual([])
    })
  }

  test('a Fable send that the ceiling alone decides still names the share it cannot see', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    let current = OPUS
    const w = world(on, [], { model: () => current, rateLimits: [weekly(10)] })
    await $.session.start(session)
    await $.command.run(run('cache-tax', 'guard limits'))
    await $.turn.complete(opusTurn())
    current = 'claude-fable-5-2'
    await clock.advance(7 * HOUR)
    expect((await $.prompt.submit(prompt('hi'))).drop).toBe(undefined)
    expect(w.logs.at(-1)).toMatch(/under your \$20\.00 ceiling and the weekly reading is 7h00m old; the Fable share of the weekly limit is not reported to mods;/)
  })

  for (const [model, note] of [['claude-fable-5-2', /Sending anyway, since the reported plan limits have room \(weekly 10% used, resets in [^)]+\); the Fable share of the weekly limit is not reported to mods;/], ['us.anthropic.claude-mythos-5-2-v1:0', /Sending anyway, since the reported plan limits have room \(weekly 10% used, resets in [^)]+\); which share of the weekly limit Mythos draws on is not documented;/]] as const) {
    test(`with room in the limits, ${model} selected just before the send goes through and names what the figure leaves out`, async ($, on) => {
      const clock = mock.clock(on, { now: START })
      let current = OPUS
      const w = world(on, [], { model: () => current, rateLimits: [weekly(10)] })
      await $.session.start(session)
      await $.command.run(run('cache-tax', 'guard limits'))
      await $.turn.complete(opusTurn())
      current = model
      await clock.advance(70 * MIN)
      expect((await $.prompt.submit(prompt('hi'))).drop).toBe(undefined)
      // The Mythos id is a regional Bedrock one, 10% over the $3.21 its list row gives.
      expect(w.logs.at(-1)).toMatch(model.startsWith('us.') ? /= \$3\.53 / : /= \$3\.21 /)
      expect(w.logs.at(-1)).toMatch(note)
      expect(w.entered).toEqual(['hi'])
    })
  }

  for (const model of ['claude-fable-5-2', 'us.anthropic.claude-mythos-5-2-v1:0']) {
    test(`guard limits no-fable asks on ${model} and still judges other models`, async ($, on) => {
      const clock = mock.clock(on, { now: START })
      let current = OPUS
      const w = world(on, [], { model: () => current, rateLimits: [weekly(10)] })
      await $.session.start(session)
      await $.command.run(run('cache-tax', 'guard limits no-fable'))
      await $.turn.complete(opusTurn())
      current = model
      await clock.advance(70 * MIN)
      expect((await $.prompt.submit(prompt('hi'))).drop).toMatch(/Asking because guard limits is set to ask on Fable and Mythos models\./)
      expect(w.entered).toEqual([])
      current = OPUS
      await $.prompt.submit(prompt('hi'))
      await $.turn.complete(opusTurn())
      await clock.advance(70 * MIN)
      expect((await $.prompt.submit(prompt('later'))).drop).toBe(undefined)
      expect(w.logs.at(-1)).toMatch(/since your plan limits have room/)
    })
  }

  test('a Fable model is held to the reserve like any other', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    let current = OPUS
    const w = world(on, [], { model: () => current, rateLimits: [weekly(85)] })
    await $.session.start(session)
    await $.command.run(run('cache-tax', 'guard limits'))
    await $.turn.complete(opusTurn())
    current = 'claude-fable-5-2'
    await clock.advance(70 * MIN)
    expect((await $.prompt.submit(prompt('hi'))).drop).toMatch(/Asking because the weekly limit is 85% used\./)
    expect(w.entered).toEqual([])
  })

  for (const [model, why] of [['some-new-model', /the rewrite has no price/]] as const) {
    test(`with room in the limits, ${model} selected just before the send asks`, async ($, on) => {
      const clock = mock.clock(on, { now: START })
      let current = OPUS
      const w = world(on, [], { model: () => current, rateLimits: [weekly(10)] })
      await $.session.start(session)
      await $.command.run(run('cache-tax', 'guard limits'))
      await $.turn.complete(opusTurn())
      current = model
      await clock.advance(70 * MIN)
      expect((await $.prompt.submit(prompt('hi'))).drop).toMatch(why)
      expect(w.entered).toEqual([])
      current = OPUS
      await $.prompt.submit(prompt('hi'))
      await clock.advance(70 * MIN)
      expect((await $.prompt.submit(prompt('later'))).drop).toBe(undefined)
    })
  }

  test('no reading and a reading over six hours old leave the ceiling to decide; a newer empty read takes no figure away', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    let limits: SessionRateLimit[] = []
    const w = world(on, [], { model: OPUS, rateLimits: () => limits })
    await $.session.start(session)
    await $.command.run(run('cache-tax', 'guard limits'))
    await $.turn.complete(opusTurn())
    await clock.advance(70 * MIN)
    expect((await $.prompt.submit(prompt('a'))).drop).toBe(undefined)
    expect(w.logs.at(-1)).toMatch(/= \$1\.60.* Sending anyway, since it is under your \$20\.00 ceiling and this process has no plan-limit reading yet;/)
    limits = [weekly(10)]
    await $.turn.complete(opusTurn())
    await clock.advance(6 * HOUR)
    expect((await $.prompt.submit(prompt('b'))).drop).toBe(undefined)
    expect(w.logs.at(-1)).toMatch(/under your \$20\.00 ceiling and the weekly reading is 6h00m old;/)
    limits = [weekly(10)]
    await $.turn.complete(opusTurn())
    limits = []
    await $.turn.complete(opusTurn())
    await clock.advance(70 * MIN)
    expect((await $.prompt.submit(prompt('c'))).drop).toBe(undefined)
    expect(w.logs.at(-1)).toMatch(/since your plan limits have room \(weekly 10% used, /)
    expect(w.entered).toEqual(['a', 'b', 'c'])
  })

  test('/clear keeps the plan figures, which are the account\'s and not the conversation\'s', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    let sid = 'S1'
    const w = world(on, [], { model: OPUS, sid: () => sid, rateLimits: [weekly(10)] })
    await $.session.start(session)
    await $.command.run(run('cache-tax', 'guard limits'))
    await $.turn.complete(opusTurn())
    await $.session.end({ sessionId: 'S1', reason: 'clear' } as never)
    sid = 'S2'
    await $.session.start(session)
    expect((await $.command.run(run('cache-tax', ''))).text).toMatch(/Guard: limits: .*; weekly 10% used, /)
    await $.turn.complete(opusTurn())
    await clock.advance(70 * MIN)
    expect((await $.prompt.submit(prompt('hi'))).drop).toBe(undefined)
    expect(w.logs.at(-1)).toMatch(/since your plan limits have room/)
    expect(w.entered).toEqual(['hi'])
  })

  test('an unattended prompt still goes through, and Don\'t send asks again', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const w = world(on, [], { model: OPUS, rateLimits: [weekly(90)] })
    const asked = answering(on, "Don't send")
    await $.session.start(session)
    await $.command.run(run('cache-tax', 'guard limits'))
    await $.turn.complete(opusTurn())
    await clock.advance(70 * MIN)
    expect((await $.prompt.submit({ text: 'agent finished', wait: false, origin: { kind: 'task-notification' } })).drop).toBe(undefined)
    expect((await $.prompt.submit(prompt('hi'))).drop).toMatch(/not sent, nothing paid/)
    expect((await $.prompt.submit(prompt('hi'))).drop).toMatch(/not sent, nothing paid/)
    expect(asked.length).toBe(2)
    expect(asked[0]?.question).toMatch(/Asking because the weekly limit is 90% used\./)
    expect(w.entered).toEqual(['agent finished'])
  })

  test('explicit limits overrides Headless prompts: send for a non-interactive SDK prompt', { options: { headless: 'send' } }, async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const w = world(on, [], { model: OPUS, store: new Map([['guard', { mode: 'limits', reservePercent: 15, ceilingUsd: 20 }]]), rateLimits: [weekly(90)] })
    await $.session.start({ ...session, isInteractive: false })
    await $.turn.complete(opusTurn())
    await clock.advance(70 * MIN)
    expect((await $.prompt.submit({ ...prompt('hi'), origin: { kind: 'sdk' } })).drop).toMatch(/Asking because the weekly limit is 90% used\..*Headless prompts: send is overridden by guard limits/)
    expect(w.entered).toEqual([])
  })

  test('a stored limits record that does not parse asks, even with Headless prompts: send', { options: { headless: 'send' } }, async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const w = world(on, [], { model: OPUS, store: new Map([['guard', { mode: 'limits', reservePercent: 'lots', ceilingUsd: 20 }]]), rateLimits: [weekly(10)] })
    await $.session.start({ ...session, isInteractive: false })
    await $.turn.complete(opusTurn())
    await clock.advance(70 * MIN)
    expect((await $.prompt.submit({ ...prompt('hi'), origin: { kind: 'sdk' } })).drop).toMatch(/^cache-tax:/)
    expect(w.entered).toEqual([])
  })

  test('figures Claude Code holds at the send win over the reading from the last turn', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    let limits = [weekly(20)]
    const w = world(on, [], { model: OPUS, rateLimits: () => limits })
    await $.session.start(session)
    await $.command.run(run('cache-tax', 'guard limits'))
    await $.turn.complete(opusTurn())
    await clock.advance(70 * MIN)
    limits = [weekly(91)]
    expect((await $.prompt.submit(prompt('a'))).drop).toMatch(/Asking because the weekly limit is 91% used\./)
    expect((await $.prompt.submit(prompt('a'))).drop).toBe(undefined)
    await $.turn.complete(opusTurn())
    limits = [weekly(20)]
    await $.turn.complete(opusTurn())
    await clock.advance(70 * MIN)
    limits = []
    expect((await $.prompt.submit(prompt('b'))).drop).toBe(undefined)
    expect(w.logs.at(-1)).toMatch(/since your plan limits have room \(weekly 20% used, /)
    expect(w.entered).toEqual(['a', 'b'])
  })

  test('a reading is as old as the request behind it, not the end of a long turn', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const w = world(on, [], { model: OPUS, rateLimits: [weekly(20)] })
    await $.session.start(session)
    await $.command.run(run('cache-tax', 'guard limits'))
    await clock.advance(5 * HOUR)
    await $.turn.complete(turn({ durationMs: 5 * HOUR, usage: usage({ model: OPUS }) }))
    await clock.advance(70 * MIN)
    expect((await $.prompt.submit(prompt('hi'))).drop).toBe(undefined)
    expect(w.logs.at(-1)).toMatch(/under your \$20\.00 ceiling and the weekly reading is 6h10m old;/)
    expect(w.entered).toEqual(['hi'])
  })

  test('a usage read that finishes after a newer one cannot replace it', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    let limits: SessionRateLimit[] = [weekly(20)]
    let hold = false
    let release = () => {}
    let opened = () => {}
    const waiting = new Promise<void>(resolve => { opened = resolve })
    const w = world(on, [], { model: OPUS, rateLimits: () => limits, usageGate: async () => {
      if (!hold) return
      hold = false
      await new Promise<void>(resolve => { release = resolve; opened() })
    } })
    await $.session.start(session)
    await $.command.run(run('cache-tax', 'guard limits'))
    hold = true
    const older = $.turn.complete(opusTurn())
    await waiting
    await $.turn.complete(opusTurn())
    limits = []
    release()
    await older
    limits = [weekly(20)]
    await clock.advance(70 * MIN)
    expect((await $.prompt.submit(prompt('hi'))).drop).toBe(undefined)
    expect(w.entered).toEqual(['hi'])
  })

  test('a prompt whose conversation changes while the model is read is not sent into the new one', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    let sid = 'S1'
    let hold = false
    let release = () => {}
    let opened = () => {}
    const waiting = new Promise<void>(resolve => { opened = resolve })
    const w = world(on, [], { model: OPUS, sid: () => sid, rateLimits: [weekly(20)], modelGate: async () => {
      if (!hold) return
      hold = false
      await new Promise<void>(resolve => { release = resolve; opened() })
    } })
    await $.session.start(session)
    await $.command.run(run('cache-tax', 'guard limits'))
    await $.turn.complete(opusTurn())
    await clock.advance(70 * MIN)
    hold = true
    const pending = $.prompt.submit(prompt('old'))
    await waiting
    await $.session.end({ sessionId: 'S1', reason: 'clear' } as never)
    sid = 'S2'
    await $.session.start(session)
    await $.turn.complete(opusTurn())
    release()
    expect((await pending).drop).toMatch(/conversation changed while the question was open/)
    expect(w.entered).toEqual([])
  })

  test('a dismissal grants one resend, even when the limits would let it through anyway', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    let model = OPUS
    const w = world(on, [], { model: () => model, rateLimits: [weekly(20)] })
    const asked = answering(on, null)
    await $.session.start(session)
    await $.command.run(run('cache-tax', 'guard limits'))
    await $.turn.complete(opusTurn())
    await clock.advance(70 * MIN)
    model = 'some-new-model'
    expect((await $.prompt.submit(prompt('hi'))).drop).toMatch(/Send it again to pay it/)
    model = OPUS
    expect((await $.prompt.submit(prompt('hi'))).drop).toBe(undefined)
    // The resend's request fails before any response, so nothing replaces the refused response's time.
    await $.turn.complete(turn({ reason: 'error', isAborted: false, durationMs: 1000, usage: undefined }))
    await clock.advance(70 * MIN)
    model = 'some-new-model'
    expect((await $.prompt.submit(prompt('later'))).drop).toMatch(/Asking because the rewrite has no price/)
    expect(asked.length).toBe(2)
    expect(w.entered).toEqual(['hi'])
  })

  // Holds the first store read of a refusal key until released; later reads pass.
  const ackHold = () => {
    let armed = false
    let release = () => {}
    let opened = () => {}
    const waiting = new Promise<void>(resolve => { opened = resolve })
    const gate = async (op: 'get' | 'set' | 'delete', key: string) => {
      if (!(armed && op === 'get' && key.startsWith('acked'))) return
      armed = false
      await new Promise<void>(resolve => { release = resolve; opened() })
    }
    return { gate, arm: () => { armed = true }, waiting, release: () => release() }
  }

  test('a resend waits until its refusal is deleted, and is not sent if the conversation changed meanwhile', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    let sid = 'S1'
    let armed = false
    let release = () => {}
    let opened = () => {}
    const waiting = new Promise<void>(resolve => { opened = resolve })
    const w = world(on, [], { model: OPUS, sid: () => sid, rateLimits: [weekly(91)], store: new Map(), storeGate: async (op, key) => {
      if (!(armed && op === 'delete' && key.startsWith('acked'))) return
      armed = false
      await new Promise<void>(resolve => { release = resolve; opened() })
    } })
    answering(on, null)
    await $.session.start(session)
    await $.command.run(run('cache-tax', 'guard limits'))
    await $.turn.complete(opusTurn())
    await clock.advance(70 * MIN)
    expect((await $.prompt.submit(prompt('hi'))).drop).toMatch(/Send it again to pay it/)
    armed = true
    const pending = $.prompt.submit(prompt('hi'))
    await waiting
    expect(w.entered).toEqual([])
    await $.session.end({ sessionId: 'S1', reason: 'clear' } as never)
    sid = 'S2'
    await $.session.start(session)
    release()
    expect((await pending).drop).toMatch(/conversation changed/)
    expect(w.entered).toEqual([])
  })

  test('a model lookup that fails leaves the model unknown, so limits asks', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    let failing = false
    const w = world(on, [], { model: OPUS, rateLimits: [weekly(20)], modelGate: async () => { if (failing) throw new Error('lookup failed') } })
    await $.session.start(session)
    await $.command.run(run('cache-tax', 'guard limits'))
    await $.turn.complete(opusTurn())
    await clock.advance(70 * MIN)
    failing = true
    expect((await $.prompt.submit(prompt('hi'))).drop).toMatch(/Asking because the model is not known\./)
    expect(w.entered).toEqual([])
  })

  for (const change of ['usage', 'model'] as const) {
    test(`a ${change} change during the refusal read decides the send`, async ($, on) => {
      const clock = mock.clock(on, { now: START })
      let limits = [weekly(20)]
      let model = OPUS
      const hold = ackHold()
      const w = world(on, [], { model: () => model, rateLimits: () => limits, store: new Map(), storeGate: hold.gate })
      await $.session.start(session)
      await $.command.run(run('cache-tax', 'guard limits'))
      await $.turn.complete(opusTurn())
      await clock.advance(70 * MIN)
      hold.arm()
      const pending = $.prompt.submit(prompt('hi'))
      await hold.waiting
      if (change === 'usage') limits = [weekly(91)]
      else model = 'some-new-model'
      hold.release()
      expect((await pending).drop).toMatch(change === 'usage' ? /Asking because the weekly limit is 91% used/ : /Asking because the rewrite has no price/)
      expect(w.entered).toEqual([])
    })
  }

  test('two prompts in flight cannot both pass on one refusal', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    let releaseAll = () => {}
    let holding = false
    let held = 0
    let bothHeld = () => {}
    const both = new Promise<void>(resolve => { bothHeld = resolve })
    const gateOpen = new Promise<void>(resolve => { releaseAll = resolve })
    const w = world(on, [], { model: OPUS, rateLimits: [weekly(91)], store: new Map(), storeGate: async (op, key) => {
      if (!(holding && op === 'get' && key.startsWith('acked'))) return
      if (++held === 2) bothHeld()
      await gateOpen
    } })
    answering(on, null)
    await $.session.start(session)
    await $.command.run(run('cache-tax', 'guard limits'))
    await $.turn.complete(opusTurn())
    await clock.advance(70 * MIN)
    expect((await $.prompt.submit(prompt('hi'))).drop).toMatch(/Send it again to pay it/)
    holding = true
    const first = $.prompt.submit(prompt('one'))
    const second = $.prompt.submit(prompt('two'))
    await both
    holding = false
    releaseAll()
    const results = await Promise.all([first, second])
    expect(results.filter(r => r.drop === undefined).length).toBe(1)
    expect(w.entered.length).toBe(1)
  })

  test('a refusal read that fails guards the prompt instead of letting it through', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    let failing = false
    const w = world(on, [], { model: OPUS, rateLimits: [weekly(91)], store: new Map(), storeGate: async (op, key) => {
      if (failing && op === 'get' && key.startsWith('acked')) throw new Error('store unavailable')
    } })
    await $.session.start(session)
    await $.command.run(run('cache-tax', 'guard limits'))
    await $.turn.complete(opusTurn())
    await clock.advance(70 * MIN)
    failing = true
    expect((await $.prompt.submit(prompt('hi'))).drop).toMatch(/Asking because the weekly limit is 91% used/)
    expect(w.entered).toEqual([])
  })

  test('a turn that finishes late cannot replace the reading of the turn after it', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    let armed = false
    let release = () => {}
    let opened = () => {}
    const waiting = new Promise<void>(resolve => { opened = resolve })
    const w = world(on, [], { model: OPUS, rateLimits: [weekly(20)], store: new Map(), storeGate: async (op, key) => {
      if (!(armed && op === 'get' && key === 'always')) return
      armed = false
      await new Promise<void>(resolve => { release = resolve; opened() })
    } })
    await $.session.start(session)
    await $.command.run(run('cache-tax', 'guard limits'))
    await clock.advance(5 * HOUR)
    armed = true
    const older = $.turn.complete(turn({ durationMs: 5 * HOUR, usage: usage({ model: OPUS }) }))
    await waiting
    await $.turn.complete(opusTurn())
    release()
    await older
    await clock.advance(70 * MIN)
    expect((await $.prompt.submit(prompt('hi'))).drop).toBe(undefined)
    expect(w.entered).toEqual(['hi'])
  })

  test('with a dollar floor, a model switched while the clock is read is the one priced', async ($, on) => {
    let now = START
    let holdClock = false
    let release = () => {}
    let opened = () => {}
    const held = new Promise<void>(resolve => { opened = resolve })
    on('clock.now', async () => {
      if (holdClock) {
        holdClock = false
        await new Promise<void>(resolve => { release = resolve; opened() })
      }
      return { value: now }
    })
    on('clock.after', () => new Promise<{ value: void }>(() => {}))
    on('clock.every', () => new Promise<{ value: void }>(() => {}))
    let model = 'claude-haiku-5-5'
    const w = world(on, [], { model: () => model, store: new Map(), storeGate: async (op, key) => {
      if (op === 'get' && key.startsWith('acked')) holdClock = true
    } })
    await $.session.start(session)
    await $.command.run(run('cache-tax', 'guard refuse 1'))
    await $.turn.complete(turn({ usage: usage({ model: 'claude-haiku-5-5' }) }))
    now += 70 * MIN
    const pending = $.prompt.submit(prompt('hi'))
    await held
    model = 'claude-fable-5-2'
    release()
    expect((await pending).drop).toMatch(/^cache-tax:/)
    expect(w.entered).toEqual([])
  })

  test('after a failed model lookup the question and its button carry no price', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    let failing = false
    world(on, [], { model: OPUS, rateLimits: [weekly(20)], modelGate: async () => { if (failing) throw new Error('lookup failed') } })
    const asked = answering(on, "Don't send")
    await $.session.start(session)
    await $.command.run(run('cache-tax', 'guard limits'))
    await $.turn.complete(opusTurn())
    await clock.advance(70 * MIN)
    failing = true
    await $.prompt.submit(prompt('hi'))
    expect(asked[0]?.question).toMatch(/Asking because the model is not known\./)
    expect(asked[0]?.question).not.toMatch(/\$1\.60/)
    expect(asked[0]?.options[0]).toBe('Send anyway')
  })

  test('a lookup that names no model counts as unknown under limits, price included', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    let model = OPUS
    world(on, [], { model: () => model, rateLimits: [weekly(20)] })
    const asked = answering(on, "Don't send")
    await $.session.start(session)
    await $.command.run(run('cache-tax', 'guard limits'))
    await $.turn.complete(opusTurn())
    await clock.advance(70 * MIN)
    model = ''
    await $.prompt.submit(prompt('hi'))
    expect(asked[0]?.question).toMatch(/Asking because the model is not known\./)
    expect(asked[0]?.options[0]).toBe('Send anyway')
  })

  test('a close window that resets while the model is read still asks, as it stood when the send was checked', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    let slow = false
    const w = world(on, [], { model: OPUS, rateLimits: [weekly(95, 70 * MIN + 1000)], modelGate: async () => {
      if (!slow) return
      slow = false
      await clock.advance(2000)
    } })
    await $.session.start(session)
    await $.command.run(run('cache-tax', 'guard limits'))
    await $.turn.complete(opusTurn())
    await clock.advance(70 * MIN)
    slow = true
    expect((await $.prompt.submit(prompt('hi'))).drop).toMatch(/Asking because the weekly limit is 95% used\./)
    expect(w.entered).toEqual([])
  })

  for (const [name, later, failing] of [
    ['a later read that reports only a low five-hour figure', [fiveHour(5)], false],
    ['a later read that reports nothing', [], false],
    ['a later lookup that fails', [weekly(95)], true],
  ] as const) {
    test(`a weekly window seen at 95% stays held until it resets, through ${name}`, async ($, on) => {
      const clock = mock.clock(on, { now: START })
      let limits: SessionRateLimit[] = [weekly(95)]
      let down = false
      const w = world(on, [], { model: OPUS, rateLimits: () => limits, usageGate: async () => { if (down) throw new Error('usage down') } })
      await $.session.start(session)
      await $.command.run(run('cache-tax', 'guard limits'))
      await $.turn.complete(opusTurn())
      limits = [...later] as SessionRateLimit[]
      await $.turn.complete(opusTurn())
      down = failing
      await clock.advance(70 * MIN)
      expect((await $.prompt.submit(prompt('hi'))).drop).toMatch(/Asking because the weekly limit is 95% used\./)
      expect(w.entered).toEqual([])
    })
  }

  test('a valid 95% weekly window read beside a malformed entry is held when the next lookup fails', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    let down = false
    const w = world(on, [], { model: OPUS, rateLimits: [{ kind: 'five_hour', percentUsed: 10 }, weekly(95)] as SessionRateLimit[], usageGate: async () => { if (down) throw new Error('usage down') } })
    await $.session.start(session)
    await $.command.run(run('cache-tax', 'guard limits'))
    await $.turn.complete(opusTurn())
    down = true
    await clock.advance(70 * MIN)
    expect((await $.prompt.submit(prompt('hi'))).drop).toMatch(/Asking because the weekly limit is 95% used\./)
    expect(w.entered).toEqual([])
  })

  test('a close figure seen at a send that was declined is kept, on the card and when the next lookup fails', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    let limits: SessionRateLimit[] = [weekly(20)]
    let down = false
    const w = world(on, [], { model: OPUS, rateLimits: () => limits, usageGate: async () => { if (down) throw new Error('usage down') } })
    const asked = answering(on, "Don't send")
    await $.session.start(session)
    await $.command.run(run('cache-tax', 'guard limits'))
    await $.turn.complete(opusTurn())
    await clock.advance(70 * MIN)
    limits = [weekly(95)]
    expect((await $.prompt.submit(prompt('hi'))).drop).toMatch(/not sent, nothing paid/)
    expect((await $.command.run(run('cache-tax', ''))).text).toMatch(/Guard: limits: .*; weekly 95% used, /)
    down = true
    expect((await $.prompt.submit(prompt('hi'))).drop).toMatch(/not sent, nothing paid/)
    expect(asked.map(a => a.question)).toEqual([expect.stringMatching(/the weekly limit is 95% used\./), expect.stringMatching(/the weekly limit is 95% used\./)])
    expect(w.entered).toEqual([])
  })

  for (const [name, olderRead, newerRead, why] of [
    ['a window the newer read left out', [weekly(95)], [fiveHour(10)], /Asking because the weekly limit is 95% used\./],
    ['no newer figure for the same window', [weekly(20), fiveHour(10)], [weekly(95)], /Asking because the weekly limit is 95% used\./],
  ] as const) {
    test(`a usage read that finishes after a newer one adds ${name}`, async ($, on) => {
      const clock = mock.clock(on, { now: START })
      let limits: SessionRateLimit[] = []
      // What the held read returns: the figures of its own, older moment, whatever Claude Code holds by then.
      let late: SessionRateLimit[] | null = null
      let hold = false
      let release = () => {}
      let opened = () => {}
      const waiting = new Promise<void>(resolve => { opened = resolve })
      const w = world(on, [], { model: OPUS, rateLimits: () => { const read = late ?? limits; late = null; return read }, usageGate: async () => {
        if (!hold) return
        hold = false
        await new Promise<void>(resolve => { release = resolve; opened() })
        late = [...olderRead] as SessionRateLimit[]
      } })
      await $.session.start(session)
      await $.command.run(run('cache-tax', 'guard limits'))
      hold = true
      const older = $.turn.complete(opusTurn())
      await waiting
      limits = [...newerRead] as SessionRateLimit[]
      await $.turn.complete(opusTurn())
      release()
      await older
      await clock.advance(70 * MIN)
      expect((await $.prompt.submit(prompt('hi'))).drop).toMatch(why)
      expect(w.entered).toEqual([])
    })
  }

  test('a close figure one prompt read is there for another prompt whose own lookup fails, before the first has its model', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    let limits: SessionRateLimit[] = [weekly(20)]
    let down = false
    let hold = false
    let release = () => {}
    let opened = () => {}
    const waiting = new Promise<void>(resolve => { opened = resolve })
    const w = world(on, [], { model: OPUS, rateLimits: () => limits, usageGate: async () => { if (down) throw new Error('usage down') }, modelGate: async () => {
      if (!hold) return
      hold = false
      await new Promise<void>(resolve => { release = resolve; opened() })
    } })
    const asked = answering(on, "Don't send")
    await $.session.start(session)
    await $.command.run(run('cache-tax', 'guard limits'))
    await $.turn.complete(opusTurn())
    await clock.advance(70 * MIN)
    limits = [weekly(95)]
    hold = true
    const first = $.prompt.submit(prompt('a'))
    await waiting
    down = true
    expect((await $.prompt.submit(prompt('b'))).drop).toMatch(/not sent, nothing paid/)
    release()
    expect((await first).drop).toMatch(/not sent, nothing paid/)
    expect(asked.map(a => a.question)).toEqual([expect.stringMatching(/the weekly limit is 95% used\./), expect.stringMatching(/the weekly limit is 95% used\./)])
    expect(w.entered).toEqual([])
  })

  test('the turn whose usage read begins last decides, though it arrived first', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    let limits: SessionRateLimit[] = [weekly(84)]
    let hold = false
    let release = () => {}
    let opened = () => {}
    const waiting = new Promise<void>(resolve => { opened = resolve })
    const w = world(on, [], { model: OPUS, store: new Map(), rateLimits: () => limits, storeGate: async (op, key) => {
      if (!hold || op !== 'get' || key !== 'always') return
      hold = false
      await new Promise<void>(resolve => { release = resolve; opened() })
    } })
    await $.session.start(session)
    await $.command.run(run('cache-tax', 'guard limits'))
    hold = true
    const earlier = $.turn.complete(opusTurn())
    await waiting
    await $.turn.complete(opusTurn())
    limits = [weekly(85)]
    release()
    await earlier
    limits = []
    await clock.advance(70 * MIN)
    expect((await $.prompt.submit(prompt('hi'))).drop).toMatch(/Asking because the weekly limit is 85% used\./)
    expect(w.entered).toEqual([])
  })

  test('/clear during a turn\'s usage read does not lose the figure it returns', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    let limits: SessionRateLimit[] = [weekly(20)]
    let sid = 'S1'
    let hold = false
    let release = () => {}
    let opened = () => {}
    const waiting = new Promise<void>(resolve => { opened = resolve })
    const w = world(on, [], { model: OPUS, sid: () => sid, rateLimits: () => limits, usageGate: async () => {
      if (!hold) return
      hold = false
      await new Promise<void>(resolve => { release = resolve; opened() })
    } })
    await $.session.start(session)
    await $.command.run(run('cache-tax', 'guard limits'))
    await $.turn.complete(opusTurn())
    hold = true
    const late = $.turn.complete(opusTurn())
    await waiting
    await $.session.end({ sessionId: 'S1', reason: 'clear' } as never)
    sid = 'S2'
    await $.session.start(session)
    limits = [weekly(95)]
    release()
    await late
    limits = []
    await $.turn.complete(opusTurn())
    await clock.advance(70 * MIN)
    expect((await $.prompt.submit(prompt('hi'))).drop).toMatch(/Asking because the weekly limit is 95% used\./)
    expect(w.entered).toEqual([])
  })

  for (const [name, first, second] of [
    ['in the same read', [weekly(100, -HOUR), weekly(85)], null],
    ['in the next read', [weekly(85)], [weekly(100, -HOUR)]],
  ] as const) {
    test(`an entry whose window has already reset does not stand in for a running one at 85%, ${name}`, async ($, on) => {
      const clock = mock.clock(on, { now: START })
      let limits = [...first] as SessionRateLimit[]
      const w = world(on, [], { model: OPUS, rateLimits: () => limits })
      await $.session.start(session)
      await $.command.run(run('cache-tax', 'guard limits'))
      await $.turn.complete(opusTurn())
      if (second) {
        limits = [...second] as SessionRateLimit[]
        await $.turn.complete(opusTurn())
      }
      await clock.advance(70 * MIN)
      expect((await $.prompt.submit(prompt('hi'))).drop).toMatch(second ? /Asking because the latest weekly reading, 100% used, was for a window that has since reset, but an earlier weekly reading of 85% still counts until its window resets\./ : /Asking because the weekly limit is 85% used\./)
      expect(w.entered).toEqual([])
    })
  }

  test('a reset that passes while a finished turn waits on the store does not let the ended window stand in', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    let limits: SessionRateLimit[] = []
    let hold = false
    let release = () => {}
    let opened = () => {}
    const waiting = new Promise<void>(resolve => { opened = resolve })
    const w = world(on, [], { model: OPUS, store: new Map(), rateLimits: () => limits, storeGate: async (op, key) => {
      if (!hold || op !== 'get' || key !== 'always') return
      hold = false
      await new Promise<void>(resolve => { release = resolve; opened() })
    } })
    await $.session.start(session)
    await $.command.run(run('cache-tax', 'guard limits'))
    hold = true
    const turnDone = $.turn.complete(opusTurn())
    await waiting
    await clock.advance(2 * MIN)
    limits = [weekly(100, MIN), weekly(85)]
    release()
    await turnDone
    limits = []
    await clock.advance(70 * MIN)
    expect((await $.prompt.submit(prompt('hi'))).drop).toMatch(/Asking because the weekly limit is 85% used\./)
    expect(w.entered).toEqual([])
  })

  test('a newer figure for the same window counts though its reset time is reported a second earlier', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    let limits: SessionRateLimit[] = [weekly(20)]
    const w = world(on, [], { model: OPUS, rateLimits: () => limits })
    await $.session.start(session)
    await $.command.run(run('cache-tax', 'guard limits'))
    await $.turn.complete(opusTurn())
    limits = [weekly(90, 4 * 24 * HOUR - 1000)]
    await $.turn.complete(opusTurn())
    limits = []
    await clock.advance(70 * MIN)
    expect((await $.prompt.submit(prompt('hi'))).drop).toMatch(/Asking because the weekly limit is 90% used\./)
    expect(w.entered).toEqual([])
  })

  test('a slow usage read at the end of a turn does not move the time the cache was last used', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    let slow = false
    const w = world(on, [], { model: OPUS, rateLimits: [weekly(10)], usageGate: async () => {
      if (!slow) return
      slow = false
      await clock.advance(40 * MIN)
    } })
    await $.session.start(session)
    await $.command.run(run('cache-tax', 'guard refuse'))
    slow = true
    await $.turn.complete(opusTurn())
    await clock.advance(21 * MIN)
    expect((await $.prompt.submit(prompt('hi'))).drop).toMatch(/^cache-tax:/)
    expect(w.entered).toEqual([])
  })

  test('a close figure counts though its reset time is reported six minutes before the one held', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    let limits: SessionRateLimit[] = [weekly(20)]
    const w = world(on, [], { model: OPUS, rateLimits: () => limits })
    await $.session.start(session)
    await $.command.run(run('cache-tax', 'guard limits'))
    await $.turn.complete(opusTurn())
    await clock.advance(70 * MIN)
    limits = [weekly(90, 4 * 24 * HOUR - 6 * MIN)]
    expect((await $.prompt.submit(prompt('hi'))).drop).toMatch(/Asking because the weekly limit is 90% used\./)
    expect(w.entered).toEqual([])
  })

  for (const [name, entries] of [
    ['one ended a second ago and one running for a second more', [weekly(85, 70 * MIN - 1000), weekly(85, 70 * MIN + 1000)]],
    ['three with resets four minutes apart', [weekly(10, DAY), weekly(85, DAY + 4 * MIN), weekly(20, DAY + 8 * MIN)]],
  ] as const) {
    for (const turns of [0, 1, 2]) {
      test(`the order of a response's entries does not change the answer: ${name}, rotated ${turns}`, async ($, on) => {
        const clock = mock.clock(on, { now: START })
        let limits: SessionRateLimit[] = [weekly(20)]
        const w = world(on, [], { model: OPUS, rateLimits: () => limits })
        await $.session.start(session)
        await $.command.run(run('cache-tax', 'guard limits'))
        await $.turn.complete(opusTurn())
        await clock.advance(70 * MIN)
        const k = turns % entries.length
        limits = [...entries.slice(k), ...entries.slice(0, k)] as SessionRateLimit[]
        expect((await $.prompt.submit(prompt('hi'))).drop).toMatch(/Asking because the weekly limit is 85% used\./)
        expect(w.entered).toEqual([])
      })
    }
  }

  for (const [earlierBy, asks] of [[1000, true], [0, false]] as const) {
    test(`a later 20% reading whose reset is reported ${earlierBy ? 'a second earlier leaves the 95% one counting, and the card and the question both say so' : 'the same replaces the 95% one'}`, async ($, on) => {
      const clock = mock.clock(on, { now: START })
      let limits: SessionRateLimit[] = [weekly(95)]
      const w = world(on, [], { model: OPUS, rateLimits: () => limits })
      await $.session.start(session)
      await $.command.run(run('cache-tax', 'guard limits'))
      await $.turn.complete(opusTurn())
      limits = [weekly(20, 4 * DAY - earlierBy)]
      await $.turn.complete(opusTurn())
      const card = (await $.command.run(run('cache-tax', ''))).text
      await clock.advance(70 * MIN)
      const sent = await $.prompt.submit(prompt('hi'))
      if (asks) {
        expect(card).toMatch(/weekly 20% used, resets in [^;]+; an earlier weekly reading of 95% still counts until its window resets/)
        expect(sent.drop).toMatch(/Asking because the latest weekly reading is 20% used, but an earlier weekly reading of 95% still counts until its window resets\./)
      } else {
        expect(card).toMatch(/weekly 20% used, resets in [^;]+$/m)
        expect(sent.drop).toBe(undefined)
      }
      expect(w.entered).toEqual(asks ? [] : ['hi'])
    })
  }

  test('when the latest reading is for a window that has reset, the card and the question say so and name the older figure that asks', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    let limits: SessionRateLimit[] = [weekly(95)]
    const w = world(on, [], { model: OPUS, rateLimits: () => limits })
    await $.session.start(session)
    await $.command.run(run('cache-tax', 'guard limits'))
    await $.turn.complete(opusTurn())
    limits = [weekly(60, 3 * DAY)]
    await $.turn.complete(opusTurn())
    limits = [weekly(20, 80 * MIN)]
    await $.turn.complete(opusTurn())
    await clock.advance(90 * MIN)
    expect((await $.command.run(run('cache-tax', ''))).text).toMatch(/Guard: limits: .*; weekly 20% used, reset since; an earlier weekly reading of 95% still counts until its window resets/)
    expect((await $.prompt.submit(prompt('hi'))).drop).toMatch(/Asking because the latest weekly reading, 20% used, was for a window that has since reset, but an earlier weekly reading of 95% still counts until its window resets\./)
    expect(w.entered).toEqual([])
  })

  test('a window used past its limit counts as close', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const w = world(on, [], { model: OPUS, rateLimits: [weekly(104)] })
    await $.session.start(session)
    await $.command.run(run('cache-tax', 'guard limits'))
    await $.turn.complete(opusTurn())
    await clock.advance(70 * MIN)
    expect((await $.prompt.submit(prompt('hi'))).drop).toMatch(/Asking because the weekly limit is 104% used\./)
    expect(w.entered).toEqual([])
  })

  test('a held weekly window stops counting once it has reset', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    let limits: SessionRateLimit[] = [weekly(95, 2 * HOUR)]
    const w = world(on, [], { model: OPUS, rateLimits: () => limits })
    await $.session.start(session)
    await $.command.run(run('cache-tax', 'guard limits'))
    await $.turn.complete(opusTurn())
    limits = []
    await clock.advance(3 * HOUR)
    expect((await $.prompt.submit(prompt('hi'))).drop).toBe(undefined)
    expect(w.logs.at(-1)).toMatch(/under your \$20\.00 ceiling and the weekly window has reset since the last reading;/)
    expect(w.entered).toEqual(['hi'])
  })

  test('a stored guard read that resolves after a newer command cannot undo it', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    let release = () => {}
    let opened = () => {}
    let held = false
    const waiting = new Promise<void>(resolve => { opened = resolve })
    const store = new Map<string, unknown>([['guard', 'refuse']])
    const w = world(on, [], { model: OPUS, store, rateLimits: [weekly(10)], storeGate: async (op, key) => {
      if (op !== 'get' || key !== 'guard' || held) return
      held = true
      await new Promise<void>(resolve => { release = resolve; opened() })
    } })
    const starting = $.session.start(session)
    await waiting
    await $.command.run(run('cache-tax', 'guard limits'))
    release()
    await starting
    await $.turn.complete(opusTurn())
    await clock.advance(70 * MIN)
    expect((await $.prompt.submit(prompt('hi'))).drop).toBe(undefined)
    expect(w.entered).toEqual(['hi'])
  })
})

describe('one guard setting for every pane', () => {
  test('a mode another pane stored is used at the next cold send and shown on the card, with no restart', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const store = new Map<string, unknown>()
    const w = world(on, [], { model: OPUS, store, rateLimits: [weekly(10)] })
    await $.session.start(session)
    await $.turn.complete(opusTurn())
    store.set('guard', { mode: 'limits', reservePercent: 15, ceilingUsd: 20 })
    expect((await $.command.run(run('cache-tax', ''))).text).toMatch(/Guard: limits: ask when a plan window has 15% or less left/)
    await clock.advance(70 * MIN)
    expect((await $.prompt.submit(prompt('a'))).drop).toBe(undefined)
    expect(w.logs.at(-1)).toMatch(/Sending anyway, since your plan limits have room/)
    await $.turn.complete(opusTurn())
    store.set('guard', 'refuse')
    await clock.advance(70 * MIN)
    expect((await $.prompt.submit(prompt('b'))).drop).toMatch(/^cache-tax:/)
    store.delete('guard')
    expect((await $.command.run(run('cache-tax', ''))).text).toMatch(/Guard: ask first \(/)
    expect(w.entered).toEqual(['a'])
  })

  test('a guard command here wins over a stored mode still being read for the send', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const store = new Map<string, unknown>()
    let armed = false
    let release = () => {}
    let opened = () => {}
    const waiting = new Promise<void>(resolve => { opened = resolve })
    const w = world(on, [], { model: OPUS, store, storeGate: async (op, key) => {
      if (op !== 'get' || key !== 'guard' || !armed) return
      armed = false
      await new Promise<void>(resolve => { release = resolve; opened() })
    } })
    await $.session.start(session)
    await $.turn.complete(opusTurn())
    store.set('guard', 'warn')
    await clock.advance(70 * MIN)
    armed = true
    const pending = $.prompt.submit(prompt('hi'))
    await waiting
    await $.command.run(run('cache-tax', 'guard refuse'))
    release()
    expect((await pending).drop).toMatch(/^cache-tax:/)
    expect(store.get('guard')).toBe('refuse')
    expect(w.entered).toEqual([])
  })

  test('a stored mode that cannot be read leaves this pane on the mode it has', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const store = new Map<string, unknown>()
    let failing = false
    const w = world(on, [], { model: OPUS, store, storeGate: async (op, key) => {
      if (failing && op === 'get' && key === 'guard') throw new Error('store down')
    } })
    await $.session.start(session)
    await $.command.run(run('cache-tax', 'guard warn'))
    await $.turn.complete(opusTurn())
    store.set('guard', 'refuse')
    failing = true
    await clock.advance(70 * MIN)
    expect((await $.prompt.submit(prompt('a'))).drop).toBe(undefined)
    await $.turn.complete(opusTurn())
    failing = false
    await clock.advance(70 * MIN)
    expect((await $.prompt.submit(prompt('b'))).drop).toMatch(/^cache-tax:/)
    expect(w.entered).toEqual(['a'])
  })

  test('a startup read that finishes after the read at a send cannot bring back the older mode', { plugins: [peek] }, async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const store = new Map<string, unknown>([['guard', 'refuse']])
    let release = () => {}
    let opened = () => {}
    let held = false
    const waiting = new Promise<void>(resolve => { opened = resolve })
    const w = world(on, [], { model: OPUS, store, storeGate: async (op, key) => {
      if (op !== 'get' || key !== 'guard' || held) return
      held = true
      await new Promise<void>(resolve => { release = resolve; opened() })
    } })
    const starting = $.session.start(session)
    await waiting
    await $.turn.complete(opusTurn())
    store.set('guard', 'warn')
    await clock.advance(70 * MIN)
    expect((await $.prompt.submit(prompt('a'))).drop).toBe(undefined)
    release()
    await starting
    expect(JSON.parse((await $.command.run(peekCmd)).text ?? '{}')).toMatchObject({ guard: 'warn' })
    expect(w.entered).toEqual(['a'])
  })

  // Each read of the stored mode is held until its own release, in the order the reads started.
  const guardReads = () => {
    const releases: (() => void)[] = []
    const opened: (() => void)[] = []
    const started = [0, 1].map(i => new Promise<void>(resolve => { opened[i] = resolve }))
    let armed = false
    let n = 0
    return {
      releases, started, arm: () => { armed = true },
      gate: async (op: 'get' | 'set' | 'delete', key: string) => {
        if (!armed || op !== 'get' || key !== 'guard' || n > 1) return
        const i = n++
        await new Promise<void>(resolve => { releases[i] = resolve; opened[i]?.() })
      },
    }
  }

  for (const first of ['older', 'newer'] as const) {
    test(`of two reads in flight the one that started later decides, when the ${first} one resolves first`, { plugins: [peek] }, async ($, on) => {
      const clock = mock.clock(on, { now: START })
      const store = new Map<string, unknown>([['guard', 'warn']])
      const reads = guardReads()
      const w = world(on, [], { model: OPUS, store, storeGate: reads.gate })
      await $.session.start(session)
      await $.turn.complete(opusTurn())
      await clock.advance(70 * MIN)
      reads.arm()
      const card = $.command.run(run('cache-tax', ''))
      await reads.started[0]
      store.set('guard', 'refuse')
      const pending = $.prompt.submit(prompt('hi'))
      await reads.started[1]
      if (first === 'older') {
        reads.releases[0]?.()
        await card
        reads.releases[1]?.()
      } else {
        reads.releases[1]?.()
        expect((await pending).drop).toMatch(/^cache-tax:/)
        reads.releases[0]?.()
        await card
      }
      expect((await pending).drop).toMatch(/^cache-tax:/)
      expect(JSON.parse((await $.command.run(peekCmd)).text ?? '{}')).toMatchObject({ guard: 'refuse' })
      expect(w.entered).toEqual([])
    })
  }

  test('a read that began while a guard command here was still storing cannot bring back the mode before it', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const store = new Map<string, unknown>([['guard', 'warn']])
    let armed = false
    let releaseWrite = () => {}
    let releaseRead = () => {}
    let writeOpened = () => {}
    let readOpened = () => {}
    const writing = new Promise<void>(resolve => { writeOpened = resolve })
    const reading = new Promise<void>(resolve => { readOpened = resolve })
    const w = world(on, [], { model: OPUS, store, storeGate: async (op, key) => {
      if (!armed || key !== 'guard') return
      if (op === 'set') await new Promise<void>(resolve => { releaseWrite = resolve; writeOpened() })
      if (op === 'get') await new Promise<void>(resolve => { releaseRead = resolve; readOpened() })
    } })
    await $.session.start(session)
    await $.turn.complete(opusTurn())
    await clock.advance(70 * MIN)
    armed = true
    const command = $.command.run(run('cache-tax', 'guard refuse'))
    await writing
    const pending = $.prompt.submit(prompt('hi'))
    await reading
    armed = false
    releaseWrite()
    await command
    releaseRead()
    expect((await pending).drop).toMatch(/^cache-tax:/)
    expect(w.entered).toEqual([])
  })

  for (const [from, during] of [['warn', ['guard limits']], ['limits', ['guard warn', 'guard limits']]] as const) {
    test(`from ${from}, ${during.join(' then ')} while the model is read decides on plan figures read whatever the mode`, async ($, on) => {
      const clock = mock.clock(on, { now: START })
      let hold = false
      let release = () => {}
      let opened = () => {}
      const waiting = new Promise<void>(resolve => { opened = resolve })
      const w = world(on, [], { model: OPUS, store: new Map(), rateLimits: [weekly(95)], modelGate: async () => {
        if (!hold) return
        hold = false
        await new Promise<void>(resolve => { release = resolve; opened() })
      } })
      await $.session.start(session)
      await $.command.run(run('cache-tax', `guard ${from}`))
      await $.turn.complete(opusTurn())
      await clock.advance(70 * MIN)
      hold = true
      const pending = $.prompt.submit(prompt('hi'))
      await waiting
      for (const command of during) await $.command.run(run('cache-tax', command))
      release()
      expect((await pending).drop).toMatch(/Asking because the weekly limit is 95% used\./)
      expect(w.entered).toEqual([])
    })
  }

  test('a guard limits command sets the whole setting, so it does not depend on what another pane stored', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const store = new Map<string, unknown>()
    let failing = false
    const w = world(on, [], { model: OPUS, store, rateLimits: [weekly(10)], storeGate: async (op, key) => {
      if (failing && op === 'get' && key === 'guard') throw new Error('store down')
    } })
    await $.session.start(session)
    await $.turn.complete(opusTurn())
    store.set('guard', { mode: 'limits', reservePercent: 40, ceilingUsd: 1, fableAndMythos: true })
    failing = true
    expect((await $.command.run(run('cache-tax', 'guard limits $2 no-fable'))).text).toMatch(/has 15% or less left or the rewrite is \$2\.00 or more; .*Fable and Mythos models always ask\./)
    expect(store.get('guard')).toEqual({ mode: 'limits', reservePercent: 15, ceilingUsd: 2, fableAndMythos: false })
    failing = false
    await clock.advance(70 * MIN)
    expect((await $.prompt.submit(prompt('hi'))).drop).toBe(undefined)
    expect(w.entered).toEqual(['hi'])
  })
})

describe('the cache lifetime Claude Code reports', () => {
  const fiveMin = (expiresAt: number): PromptCacheFixture => ({ isWarm: true, ttl: '5m', expiresAt, recacheTokens: 200000 })
  const hour = (expiresAt: number): PromptCacheFixture => ({ isWarm: true, ttl: '1h', expiresAt, recacheTokens: 200000 })
  const card = async ($: Engine) => (await $.command.run(run('cache-tax', ''))).text ?? ''
  const big = { live: { tokens: 200000 } }

  test('a five-minute cache asks at minute six, at the five-minute price, and promises no pings', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const w = world(on, [], { ...big, promptCache: fiveMin(START + 5 * MIN) })
    await $.session.start(session)
    await $.turn.complete(turn())
    await clock.advance(2 * MIN)
    expect(await card($)).toMatch(/^State: warm, 3m left \(5m cache\)$/m)
    expect(await card($)).toMatch(/^Cold cost: \$2\.50 to re-write it/m)
    await clock.advance(4 * MIN)
    const blocked = await $.prompt.submit(prompt('hi'))
    expect(blocked.drop).toMatch(/went cold 1m ago\. Sending this re-writes up to 200,000 tokens at \$12\.5\/MTok = \$2\.50/)
    expect(blocked.drop).toMatch(/keepwarm sends no pings: this cache lasts 5m, and a ping every 50m cannot hold it/)
    expect(w.entered).toEqual([])
  })

  test('the reported expiry decides, to the second, while it describes the last request', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    // The engine counts from the end of the response, a minute after the request this mod timed.
    const w = world(on, [], { ...big, promptCache: hour(START + 61 * MIN) })
    await $.session.start(session)
    await $.turn.complete(turn())
    await clock.advance(61 * MIN - 1000)
    expect((await $.prompt.submit(prompt('before'))).drop).toBe(undefined)
    await clock.advance(1000)
    expect((await $.prompt.submit(prompt('at'))).drop).toMatch(/went cold 0m ago/)
    expect(w.entered).toEqual(['before'])
  })

  test('an expiry reported earlier than the hour is cold from that moment', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const w = world(on, [], { ...big, promptCache: hour(START + 40 * MIN) })
    await $.session.start(session)
    await $.turn.complete(turn())
    await clock.advance(40 * MIN - 1000)
    expect((await $.prompt.submit(prompt('before'))).drop).toBe(undefined)
    await clock.advance(1000)
    expect((await $.prompt.submit(prompt('at'))).drop).toMatch(/went cold 0m ago/)
    expect(w.entered).toEqual(['before'])
  })

  test('a ping at a period inside five minutes holds the cache, and counts its five minutes from the ping', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const store = new Map<string, unknown>()
    const w = world(on, [warm, warm], { ...big, store, promptCache: fiveMin(START + 5 * MIN) })
    await $.session.start(session)
    await $.turn.complete(turn())
    expect((await $.command.run(run('keepwarm', '1h every 4m'))).text).toMatch(/^keepwarm on for 1h00m, a ping 4m after each idle stretch/)
    await clock.advance(4 * MIN)
    expect(w.forks.length).toBe(1)
    expect(store.get('warm:S1')).toEqual({ at: START + 4 * MIN, responseAt: START, model: 'claude-fable-5-1', build: '1.2.3@test-build', ttlMs: 5 * MIN })
    // Minute six is past the expiry the turn's report named and inside the five minutes the ping bought.
    await clock.advance(2 * MIN)
    expect(await card($)).toMatch(/^State: warm, 3m left \(5m cache\)$/m)
    await clock.advance(2 * MIN)
    expect(w.forks.length).toBe(2)
  })

  test('at the default period a five-minute cache gets no ping, and every line says why', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const w = world(on, [warm], { ...big, promptCache: fiveMin(START + 5 * MIN) })
    await $.session.start(session)
    await $.turn.complete(turn())
    expect((await $.command.run(run('keepwarm', ''))).text).toBe('keepwarm on for 6h00m, but no ping will go out: this cache lasts 5m, and a ping every 50m cannot hold it. A period under 5m does, such as /keepwarm 30m every 4m')
    expect(w.status.at(-1)).toBe('keepwarm 6h00m left · no pings: this cache lasts 5m, and a ping every 50m cannot hold it · 200k tokens · 5m rewrite up to $2.50')
    expect(await card($)).toMatch(/^Break-even: up to 50 pings at the read rate cost one cold write; none go out, since this cache lasts 5m, and a ping every 50m cannot hold it$/m)
    await clock.advance(50 * MIN)
    expect(w.forks.length).toBe(0)
    expect(w.status.at(-1)).toMatch(/^keepwarm 5h10m left · no pings: this cache lasts 5m, and a ping every 50m cannot hold it/)
    expect((await $.command.run(run('keepwarm', 'always'))).text).toBe('keepwarm always on: every session is armed for up to 6h00m after its last turn; /keepwarm off turns it off for good. No ping goes out here: this cache lasts 5m, and a ping every 50m cannot hold it')
  })

  test('a report naming five minutes while a ping timer waits cancels that ping', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    let current: PromptCacheFixture = hour(START + HOUR)
    const w = world(on, [warm], { ...big, promptCache: () => current })
    await $.session.start(session)
    await $.turn.complete(turn())
    await $.command.run(run('keepwarm', '6h'))
    await clock.advance(10 * MIN)
    current = fiveMin(START + 15 * MIN)
    await $.turn.complete(turn())
    expect(w.status.at(-1)).toMatch(/^keepwarm 5h50m left · no pings: this cache lasts 5m/)
    await clock.advance(50 * MIN)
    expect(w.forks.length).toBe(0)
  })

  test('a paid cold write on a five-minute cache is priced at that rate and does not arm keepwarm', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const w = world(on, [warm], { ...big, promptCache: fiveMin(START + 5 * MIN) })
    await $.session.start(session)
    await $.turn.complete(turn())
    await clock.advance(6 * MIN)
    await $.prompt.submit(prompt('hi'))
    await $.prompt.submit(prompt('hi'))
    await $.turn.complete(turn({ usage: usage({ cache_read_input_tokens: 0, cache_creation_input_tokens: 200000 }) }))
    expect(w.logs.at(-1)).toBe('cold write of 200k tokens paid ($2.50). Claude Code named no cause for its latest miss. Keepwarm was not armed: this cache lasts 5m, and a ping every 50m cannot hold it.')
    expect((await $.command.run(run('keepwarm', 'status'))).text).toBe('keepwarm is off')
    await clock.advance(50 * MIN)
    expect(w.forks.length).toBe(0)
  })

  for (const [parts, paid] of [[{ ephemeral_5m_input_tokens: 200000, ephemeral_1h_input_tokens: 0 }, '$2.50'], [{ ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: 200000 }, '$4.00'], [{ ephemeral_5m_input_tokens: 100000, ephemeral_1h_input_tokens: 100000 }, '$3.25']] as const) {
    test(`a cold write whose usage names its lifetimes is priced by them: ${paid}`, async ($, on) => {
      const clock = mock.clock(on, { now: START })
      // No report here: the parts the response names are all that says which rate it paid.
      const w = world(on, [warm], big)
      await $.session.start(session)
      await $.turn.complete(turn())
      await clock.advance(3 * HOUR)
      await $.prompt.submit(prompt('hi'))
      await $.prompt.submit(prompt('hi'))
      await $.turn.complete(turn({ usage: usage({ cache_read_input_tokens: 0, cache_creation_input_tokens: 200000, ...parts }) }))
      expect(w.logs.at(-1)).toMatch(new RegExp(`^cold write of 200k tokens paid \\(${paid.replace('$', '\\$')}\\)`))
    })
  }

  test('a turn that reports the hour after one that reported five minutes is judged on the hour', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    let current = fiveMin(START + 5 * MIN)
    world(on, [], { ...big, promptCache: () => current })
    await $.session.start(session)
    await $.turn.complete(turn())
    await clock.advance(6 * MIN)
    expect(await card($)).toMatch(/^State: COLD/m)
    current = hour(START + 6 * MIN + HOUR)
    await $.turn.complete(turn())
    await clock.advance(10 * MIN)
    expect(await card($)).toMatch(/^State: warm, 50m left \(1h cache\)$/m)
  })

  test('a turn that reports five minutes after one that reported the hour is cold five minutes on', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    let current = hour(START + HOUR)
    const w = world(on, [], { ...big, promptCache: () => current })
    await $.session.start(session)
    await $.turn.complete(turn())
    await clock.advance(10 * MIN)
    current = fiveMin(START + 15 * MIN)
    await $.turn.complete(turn())
    await clock.advance(5 * MIN - 1000)
    expect((await $.prompt.submit(prompt('before'))).drop).toBe(undefined)
    await clock.advance(1000)
    expect((await $.prompt.submit(prompt('at'))).drop).toMatch(/went cold 0m ago/)
    expect(w.entered).toEqual(['before'])
  })

  test('of two reports in flight the one read later stands, though the older lands last', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    let current = hour(START + HOUR)
    // What the held read returns: the report of its own, older moment, whatever Claude Code holds by then.
    let late: PromptCacheFixture | null = null
    let hold = false
    let release = () => {}
    let opened = () => {}
    const waiting = new Promise<void>(resolve => { opened = resolve })
    const w = world(on, [], { ...big, promptCache: () => { const read = late ?? current; late = null; return read }, usageGate: async () => {
      if (!hold) return
      hold = false
      await new Promise<void>(resolve => { release = resolve; opened() })
      late = hour(START + HOUR)
    } })
    await $.session.start(session)
    hold = true
    const older = $.turn.complete(turn())
    await waiting
    current = fiveMin(START + 5 * MIN)
    await $.turn.complete(turn())
    release()
    await older
    await clock.advance(6 * MIN)
    expect((await $.prompt.submit(prompt('hi'))).drop).toMatch(/went cold 1m ago/)
    expect(w.entered).toEqual([])
  })

  for (const [name, bad] of [['an unknown lifetime', { ttl: '30m', expiresAt: START + 5 * MIN }], ['an expiry that is no number', { ttl: '5m', expiresAt: Number.NaN }], ['an expiry in words', { ttl: '5m', expiresAt: 'soon' }], ['no lifetime', { expiresAt: START + 5 * MIN }]] as const) {
    test(`a report with ${name} is dropped whole, so the one-hour clock stands`, async ($, on) => {
      const clock = mock.clock(on, { now: START })
      world(on, [], { ...big, promptCache: bad as unknown as PromptCacheFixture })
      await $.session.start(session)
      await $.turn.complete(turn())
      await clock.advance(10 * MIN)
      expect(await card($)).toMatch(/^State: warm, 50m left$/m)
      await clock.advance(50 * MIN)
      expect(await card($)).toMatch(/^State: COLD/m)
    })
  }

  test('a report that cannot be read leaves the last readable lifetime standing', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    let current: PromptCacheFixture = fiveMin(START + 5 * MIN)
    world(on, [], { ...big, promptCache: () => current })
    await $.session.start(session)
    await $.turn.complete(turn())
    await clock.advance(2 * MIN)
    current = { ttl: '5m', expiresAt: Number.NaN }
    await $.turn.complete(turn())
    // Five minutes from this turn's request, since its own report named no usable expiry.
    await clock.advance(4 * MIN)
    expect(await card($)).toMatch(/^State: warm, 1m left \(5m cache\)$/m)
    await clock.advance(MIN)
    expect(await card($)).toMatch(/^State: COLD/m)
  })

  test('a report that says nothing is cached is cold from that request: the guard asks and no ping goes out', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const w = world(on, [warm], { ...big, promptCache: { isWarm: false, ttl: '5m' } })
    await $.session.start(session)
    await $.turn.complete(turn())
    await $.command.run(run('keepwarm', '1h every 4m'))
    await clock.advance(MIN)
    expect(await card($)).toMatch(/^State: nothing cached, as Claude Code reports for the last request, 1m ago$/m)
    expect((await $.prompt.submit(prompt('hi'))).drop).toMatch(/^cache-tax: Claude Code reports nothing cached after the last request\./)
    await clock.advance(4 * MIN)
    expect(w.forks.length).toBe(0)
    expect(w.entered).toEqual([])
  })

  test('an older read landing late does not bring back the smaller context it saw, so the guard still asks', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const live = { tokens: 200000 }
    let current = hour(START + HOUR)
    let late: PromptCacheFixture | null = null
    let hold = false
    let release = () => {}
    let opened = () => {}
    const waiting = new Promise<void>(resolve => { opened = resolve })
    const w = world(on, [], { live, promptCache: () => { const read = late ?? current; late = null; return read }, usageGate: async () => {
      if (!hold) return
      hold = false
      await new Promise<void>(resolve => { release = resolve; opened() })
      // The held read returns what it saw: an hour's cache over a context under the guard's 50,000 tokens.
      late = hour(START + HOUR)
      live.tokens = 30000
    } })
    await $.session.start(session)
    hold = true
    const older = $.turn.complete(turn())
    await waiting
    current = fiveMin(START + 5 * MIN)
    await $.turn.complete(turn())
    release()
    await older
    live.tokens = 200000
    await clock.advance(6 * MIN)
    expect(await card($)).toMatch(/^Context: 200,000 tokens$/m)
    expect((await $.prompt.submit(prompt('hi'))).drop).toMatch(/went cold 1m ago/)
    expect(w.entered).toEqual([])
  })

  test('the startup read landing after a turn\'s does not bring back the smaller context it saw', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const live = { tokens: 200000 }
    let current = fiveMin(START + 5 * MIN)
    let late: PromptCacheFixture | null = null
    let hold = true
    let release = () => {}
    let opened = () => {}
    const waiting = new Promise<void>(resolve => { opened = resolve })
    const w = world(on, [], { live, promptCache: () => { const read = late ?? current; late = null; return read }, usageGate: async () => {
      if (!hold) return
      hold = false
      await new Promise<void>(resolve => { release = resolve; opened() })
      late = hour(START + HOUR)
      live.tokens = 30000
    } })
    const starting = $.session.start(session)
    await waiting
    await $.turn.complete(turn())
    release()
    await starting
    live.tokens = 200000
    await clock.advance(6 * MIN)
    expect(await card($)).toMatch(/^Context: 200,000 tokens$/m)
    expect((await $.prompt.submit(prompt('hi'))).drop).toMatch(/went cold 1m ago/)
    expect(w.entered).toEqual([])
  })

  test('a cold send while a turn\'s read is out does not keep that turn\'s context size from landing', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    let hold = false
    let release = () => {}
    let opened = () => {}
    const waiting = new Promise<void>(resolve => { opened = resolve })
    // No live figure here: the send's own read brings no context size, and the turn supplies its usage as the fallback.
    const w = world(on, [], { usageGate: async () => {
      if (!hold) return
      hold = false
      await new Promise<void>(resolve => { release = resolve; opened() })
    } })
    await $.session.start(session)
    await $.turn.complete(turn({ usage: usage({ cache_read_input_tokens: 60000 }) }))
    expect(await card($)).toMatch(/^Context: 60,502 tokens$/m)
    await clock.advance(70 * MIN)
    hold = true
    // A turn longer than the gap since the last request leaves the cache clock where it was, so the send below is cold.
    const pending = $.turn.complete(turn({ durationMs: 2 * HOUR, usage: usage({ cache_read_input_tokens: 0, cache_creation_input_tokens: 200000 }) }))
    await waiting
    expect((await $.prompt.submit(prompt('hi'))).drop).toMatch(/^cache-tax:/)
    release()
    await pending
    expect(await card($)).toMatch(/^Context: 200,002 tokens$/m)
    expect(w.entered).toEqual([])
  })

  for (const perRequest of [false, true]) {
    test(`${perRequest ? 'per-request' : 'aggregate'}: a rewrite whose turn lands after the next one is scored once, at its own lifetime, and opens no window`, async ($, on) => {
      const clock = mock.clock(on, { now: START })
      let current = hour(START + HOUR)
      let late: PromptCacheFixture | null = null
      let hold = false
      let release = () => {}
      let opened = () => {}
      const waiting = new Promise<void>(resolve => { opened = resolve })
      const rewrite = usage({ cache_read_input_tokens: 0, cache_creation_input_tokens: 200000 })
      const step = async (turnId: string) => { for await (const c of $.turn.step({ turnId, index: 0, model: 'claude-fable-5-1', messageCount: 4 })) void c }
      world(on, [], { ...big, steps: perRequest ? [rewrite, usage()] : [], promptCache: () => { const read = late ?? current; late = null; return read }, usageGate: async () => {
        if (!hold) return
        hold = false
        await new Promise<void>(resolve => { release = resolve; opened() })
        // The rewrite's own turn ended on the five-minute cache.
        late = fiveMin(START + 3 * HOUR + 5 * MIN)
      } })
      await $.session.start(session)
      await $.turn.complete(turn())
      await clock.advance(3 * HOUR)
      await $.prompt.submit(prompt('hi'))
      await $.prompt.submit(prompt('hi'))
      if (perRequest) await step('rewrite')
      hold = true
      const rewriting = $.turn.complete(turn({ usage: rewrite }))
      await waiting
      // The next turn reads the cache the rewrite left and ends on the hour.
      if (perRequest) await step('hit')
      await $.turn.complete(turn())
      release()
      await rewriting
      expect(await card($)).toMatch(/^Session: 1 cold write paid, \$2\.50$/m)
      expect((await $.command.run(run('keepwarm', 'status'))).text).toBe('keepwarm is off')
    })
  }

  for (const perRequest of [false, true]) {
    test(`${perRequest ? 'per-request' : 'aggregate'}: a write on the turn that moves from the hour to five minutes is priced at five minutes`, async ($, on) => {
      const clock = mock.clock(on, { now: START })
      let current = hour(START + HOUR)
      const rewrite = usage({ cache_read_input_tokens: 0, cache_creation_input_tokens: 200000 })
      const w = world(on, [], { ...big, promptCache: () => current, steps: perRequest ? [rewrite] : [] })
      await $.session.start(session)
      await $.turn.complete(turn())
      await clock.advance(3 * HOUR)
      await $.prompt.submit(prompt('hi'))
      await $.prompt.submit(prompt('hi'))
      // The usage names no lifetimes, so the report the turn ends on says which rate this write paid.
      if (perRequest) for await (const c of $.turn.step({ turnId: 'moved', index: 0, model: 'claude-fable-5-1', messageCount: 4 })) void c
      current = fiveMin(START + 3 * HOUR + 5 * MIN)
      await $.turn.complete(turn({ usage: rewrite }))
      expect(w.logs.at(-1)).toMatch(/^cold write of 200k tokens paid \(\$2\.50\)/)
    })
  }

  test('the turn after a paid cold send is an ordinary one again', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const w = world(on, [warm], big)
    await $.session.start(session)
    await $.turn.complete(turn())
    await clock.advance(3 * HOUR)
    await $.prompt.submit(prompt('hi'))
    await $.prompt.submit(prompt('hi'))
    await $.turn.complete(turn({ usage: usage({ cache_read_input_tokens: 0, cache_creation_input_tokens: 200000 }) }))
    expect(await card($)).toMatch(/^Session: 1 cold write paid, \$4\.00$/m)
    const said = w.logs.length
    // The cold send is spent by its own turn: the warm turn after it is neither scored nor reported as a cold send that found the cache.
    await $.turn.complete(turn())
    expect(await card($)).toMatch(/^Session: 1 cold write paid, \$4\.00$/m)
    expect(w.logs.slice(said).filter(line => /cold rewrite|cold write/.test(line))).toEqual([])
  })

  test('the band names no ping when the reported expiry comes before one is due', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const w = world(on, [warm], { ...big, promptCache: hour(START + 40 * MIN) })
    await $.session.start(session)
    await $.turn.complete(turn())
    expect((await $.command.run(run('keepwarm', '6h'))).text).toBe('keepwarm on for 6h00m. The cache lapses in 40m, before a ping is due, so the first ping comes 50m after the next turn; pings may stop sooner at the idle spending limit')
    expect(w.status.at(-1)).toBe('keepwarm 6h00m left · the cache lapses in 40m, before a ping is due · 200k tokens · 1h rewrite up to $4.00')
    await clock.advance(50 * MIN)
    expect(w.forks.length).toBe(0)
  })

  test('a report read for a conversation that ended meanwhile does not reach the next one', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    let sid = 'S1'
    let current: PromptCacheFixture | undefined = fiveMin(START + 5 * MIN)
    let late: PromptCacheFixture | null = null
    let hold = false
    let release = () => {}
    let opened = () => {}
    const waiting = new Promise<void>(resolve => { opened = resolve })
    world(on, [], { ...big, sid: () => sid, promptCache: () => { const read = late ?? current; late = null; return read }, usageGate: async () => {
      if (!hold) return
      hold = false
      await new Promise<void>(resolve => { release = resolve; opened() })
      late = fiveMin(START + 5 * MIN)
    } })
    await $.session.start(session)
    hold = true
    const finishing = $.turn.complete(turn())
    await waiting
    sid = 'S2'
    current = undefined
    await $.session.end({ reason: 'clear', sessionId: 'S1', resume: { id: 'S1' } })
    release()
    await finishing
    // The next conversation's engine reports nothing, so it runs on the one-hour clock, not on S1's five minutes.
    await $.turn.complete(turn())
    await clock.advance(10 * MIN)
    expect(await card($)).toMatch(/^State: warm, 50m left$/m)
  })

  test('a cold send is judged on what the last turn reported, not on a report read at the send', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    let current: PromptCacheFixture | undefined
    const w = world(on, [], { ...big, promptCache: () => current })
    await $.session.start(session)
    await $.turn.complete(turn())
    await clock.advance(70 * MIN)
    // Something this mod never timed, another mod's fork or another model's turn, holds a cache until minute 100.
    current = hour(START + 100 * MIN)
    expect((await $.prompt.submit(prompt('hi'))).drop).toMatch(/went cold 10m ago/)
    expect(w.entered).toEqual([])
  })

  describe('on resume, before any report', () => {
    const resumed = (seconds: number, expired: boolean, usd?: number) => ({ session_id: 'S1', source: 'resume' as const, seconds_since_last_response: seconds, context_tokens: 200000, prompt_cache_likely_expired: expired, ...(usd === undefined ? {} : { estimated_cache_write_usd: usd }) })

    test('a cache the engine calls expired six minutes on is cold, at the five-minute price', async ($, on) => {
      mock.clock(on, { now: START })
      const w = world(on, [])
      await $.session.start(session)
      await $.classic.SessionStart(resumed(362, true, 2.5))
      const blocked = await $.prompt.submit(prompt('hi'))
      expect(blocked.drop).toMatch(/went cold 1m ago\. Sending this re-writes up to 200,000 tokens at \$12\.5\/MTok = \$2\.50/)
      expect(w.entered).toEqual([])
    })

    test('an estimate at the five-minute share of the price names no lifetime: a managed price can sit anywhere', async ($, on) => {
      const clock = mock.clock(on, { now: START })
      const w = world(on, [])
      await $.session.start(session)
      await $.classic.SessionStart(resumed(20, false, 2.5))
      await clock.advance(10 * MIN)
      expect((await $.prompt.submit(prompt('hi'))).drop).toBe(undefined)
      expect(await card($)).toMatch(/^State: warm, 50m left$/m)
      expect(await card($)).toMatch(/^Cold cost: \$4\.00 to re-write it/m)
      expect(w.entered).toEqual(['hi'])
    })

    test('an estimate at the one-hour price leaves the one-hour clock', async ($, on) => {
      const clock = mock.clock(on, { now: START })
      const w = world(on, [])
      await $.session.start(session)
      await $.classic.SessionStart(resumed(20, false, 4))
      await clock.advance(10 * MIN)
      expect((await $.prompt.submit(prompt('hi'))).drop).toBe(undefined)
      expect(await card($)).toMatch(/^State: warm, 50m left$/m)
      expect(w.entered).toEqual(['hi'])
    })

    test('a cache the engine calls live six minutes on is the one-hour one, whatever the estimate looks like', async ($, on) => {
      const clock = mock.clock(on, { now: START })
      const w = world(on, [])
      await $.session.start(session)
      // A managed price can put the estimate at the five-minute share of the list price.
      await $.classic.SessionStart(resumed(360, false, 2.5))
      expect((await $.prompt.submit(prompt('hi'))).drop).toBe(undefined)
      expect(await card($)).toMatch(/^State: warm, 54m left$/m)
      await clock.advance(53 * MIN)
      expect((await $.prompt.submit(prompt('still'))).drop).toBe(undefined)
      expect(w.entered).toEqual(['hi', 'still'])
    })

    for (const usd of [2.5, 2.6, 4, undefined]) {
      test(`two hours on, the rewrite is quoted at the one-hour row whatever the engine's estimate: ${usd ?? 'none'}`, async ($, on) => {
        mock.clock(on, { now: START + 3 * HOUR })
        const w = world(on, [])
        await $.session.start(session)
        // A floor between the two prices: a rewrite taken for a five-minute one would go out under it.
        await $.command.run(run('cache-tax', 'guard refuse 3'))
        await $.classic.SessionStart(resumed(2 * 60 * 60, true, usd))
        expect((await $.prompt.submit(prompt('hi'))).drop).toMatch(/at \$20\/MTok = \$4\.00/)
        expect(w.entered).toEqual([])
      })
    }

    test('a five-minute ping receipt is good for five minutes after a restart, not an hour', async ($, on) => {
      const clock = mock.clock(on, { now: START + 5 * MIN })
      const record = { at: START + 4 * MIN, responseAt: START, model: 'claude-fable-5-1', build: '1.2.3@test-build', ttlMs: 5 * MIN }
      const store = new Map<string, unknown>([['warm:S1', record], ['deadline:S1', START + 3 * HOUR], ['every:S1', 4 * MIN]])
      world(on, [], { store })
      await $.session.start(session)
      await $.classic.SessionStart(resumed(5 * 60, false))
      expect(await card($)).toMatch(/^State: warm, 4m left \(5m cache\) \(estimated from the last warm ping before restart\)$/m)
      await clock.advance(4 * MIN)
      expect(await card($)).toMatch(/^State: COLD/m)
    })

    for (const order of ['session start, then the resume', 'the resume, then session start']) {
      test(`a restart keeps a lifetime only a ping timer had named unconfirmed: ${order}`, async ($, on) => {
      const clock = mock.clock(on, { now: START + 5 * MIN })
      const record = { at: START + 4 * MIN, responseAt: START, model: 'claude-fable-5-1', build: '1.2.3@test-build', ttlMs: 5 * MIN, byTimer: true }
      const store = new Map<string, unknown>([['warm:S1', record], ['deadline:S1', START + 3 * HOUR], ['every:S1', 4 * MIN], ['guard', 3]])
      const w = world(on, [], { store })
      if (order.startsWith('session')) await $.session.start(session)
      await $.classic.SessionStart(resumed(5 * 60, false))
      if (!order.startsWith('session')) await $.session.start(session)
      await clock.advance(4 * MIN)
      const drop = (await $.prompt.submit(prompt('hi'))).drop ?? ''
      expect(drop).toMatch(/= \$2\.5\d/)
      expect(drop).toMatch(/judged at the one-hour price, \$4\.0\d\./)
      expect(w.entered).toEqual([])
      })
    }
  })

  test('status() names the lifetime its cold figure rests on', { plugins: [peek] }, async ($, on) => {
    const clock = mock.clock(on, { now: START })
    let current: PromptCacheFixture | undefined
    world(on, [], { ...big, promptCache: () => current })
    await $.session.start(session)
    await $.turn.complete(turn())
    expect(JSON.parse((await $.command.run(peekCmd)).text ?? '{}')).toMatchObject({ cold: false, cacheTtlMs: null })
    current = fiveMin(START + 5 * MIN)
    await $.turn.complete(turn())
    await clock.advance(6 * MIN)
    expect(JSON.parse((await $.command.run(peekCmd)).text ?? '{}')).toMatchObject({ cold: true, cacheTtlMs: 5 * MIN })
  })

  test('an engine that reports the hour keeps the 50-minute ping', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const w = world(on, [warm], { ...big, promptCache: hour(START + HOUR) })
    await $.session.start(session)
    await $.turn.complete(turn())
    await $.command.run(run('keepwarm', '6h'))
    await clock.advance(49 * MIN)
    expect(w.forks.length).toBe(0)
    await clock.advance(1 * MIN)
    expect(w.forks.length).toBe(1)
  })

  test('a newer read whose report cannot be read does not silence the older read that lands after it', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    let current: PromptCacheFixture | undefined
    let late: PromptCacheFixture | null = null
    let hold = false
    let release = () => {}
    let opened = () => {}
    const waiting = new Promise<void>(resolve => { opened = resolve })
    const w = world(on, [], { ...big, promptCache: () => { const read = late ?? current; late = null; return read }, usageGate: async () => {
      if (!hold) return
      hold = false
      await new Promise<void>(resolve => { release = resolve; opened() })
      late = fiveMin(START + 5 * MIN)
    } })
    await $.session.start(session)
    hold = true
    const older = $.turn.complete(turn())
    await waiting
    // The newer read brings a context size and a lifetime this mod does not know: it names no cache report at all.
    current = { ttl: '30m', expiresAt: START + 30 * MIN }
    await $.turn.complete(turn())
    release()
    await older
    await clock.advance(6 * MIN)
    expect((await $.prompt.submit(prompt('hi'))).drop).toMatch(/went cold 1m ago/)
    expect(w.entered).toEqual([])
  })

  for (const back of [false, true]) {
    test(`a startup read that lands after a resume moved the process on says nothing about the conversation it finds${back ? ', its own id come back to included' : ''}`, async ($, on) => {
      mock.clock(on, { now: START })
      let sid = 'S1'
      let late: PromptCacheFixture | null = null
      let hold = true
      let release = () => {}
      let opened = () => {}
      const waiting = new Promise<void>(resolve => { opened = resolve })
      // The resumed conversation's own engine reports nothing yet: a process has no report before its first response.
      const w = world(on, [], { ...big, sid: () => sid, promptCache: () => { const read = late ?? undefined; late = null; return read }, usageGate: async () => {
        if (!hold) return
        hold = false
        await new Promise<void>(resolve => { release = resolve; opened() })
        // What the held read saw: an hour's cache.
        late = hour(START + HOUR)
      } })
      const starting = $.session.start(session)
      await waiting
      const cold = { source: 'resume' as const, seconds_since_last_response: 6 * 60, context_tokens: 200000, prompt_cache_likely_expired: true }
      sid = 'S2'
      await $.classic.SessionStart({ ...cold, session_id: 'S2' })
      if (back) {
        sid = 'S1'
        await $.classic.SessionStart({ ...cold, session_id: 'S1' })
      }
      release()
      await starting
      expect(await card($)).toMatch(/^State: COLD/m)
      expect((await $.prompt.submit(prompt('hi'))).drop).toMatch(/went cold 1m ago/)
      expect(w.entered).toEqual([])
    })
  }

  test('a conversation left and come back to during a turn\'s read keeps that read out', async ($, on) => {
    mock.clock(on, { now: START })
    let sid = 'S1'
    let late: PromptCacheFixture | null = null
    let hold = false
    let release = () => {}
    let opened = () => {}
    const waiting = new Promise<void>(resolve => { opened = resolve })
    const w = world(on, [], { ...big, sid: () => sid, promptCache: () => { const read = late ?? undefined; late = null; return read }, usageGate: async () => {
      if (!hold) return
      hold = false
      await new Promise<void>(resolve => { release = resolve; opened() })
      late = hour(START + HOUR)
    } })
    await $.session.start(session)
    hold = true
    const finishing = $.turn.complete(turn())
    await waiting
    const cold = { source: 'resume' as const, seconds_since_last_response: 6 * 60, context_tokens: 200000, prompt_cache_likely_expired: true }
    sid = 'S2'
    await $.classic.SessionStart({ ...cold, session_id: 'S2' })
    sid = 'S1'
    await $.classic.SessionStart({ ...cold, session_id: 'S1' })
    release()
    await finishing
    expect(await card($)).toMatch(/^State: COLD/m)
    expect((await $.prompt.submit(prompt('hi'))).drop).toMatch(/went cold 1m ago/)
    expect(w.entered).toEqual([])
  })

  describe('read again as a ping timer fires', () => {
    const step = async ($: Engine, turnId: string) => {
      for await (const c of $.turn.step({ turnId, index: 0, model: 'claude-fable-5-1', messageCount: 3 })) void c
    }
    // Holds the first usage read made while `hold` is set, and reports through `opened` that it is held.
    const held = () => {
      const gate = { hold: false, release: () => {}, opened: () => {}, waiting: Promise.resolve() }
      gate.waiting = new Promise<void>(resolve => { gate.opened = resolve })
      const usageGate = async () => {
        if (!gate.hold) return
        gate.hold = false
        await new Promise<void>(resolve => { gate.release = resolve; gate.opened() })
      }
      return { gate, usageGate }
    }

    test('a response written for five minutes gets no ping from the hour\'s timer while its tool runs on', async ($, on) => {
      const clock = mock.clock(on, { now: START })
      let current = hour(START + HOUR)
      const w = world(on, [warm], { ...big, steps: [usage()], promptCache: () => current })
      await $.session.start(session)
      await $.turn.complete(turn())
      await $.command.run(run('keepwarm', '3h'))
      await clock.advance(10 * MIN)
      // The plan ran out: this request is written for five minutes, and its tool then runs for an hour.
      current = fiveMin(START + 15 * MIN)
      await step($, 'long')
      await clock.advance(51 * MIN)
      expect(w.forks.length).toBe(0)
      expect(await card($)).toMatch(/^State: COLD, last request 51m ago$/m)
      expect(w.status.at(-1)).toContain('no pings: this cache lasts 5m, and a ping every 50m cannot hold it')
    })

    test('a longer lifetime read as the timer fires is not taken, so the guard is no quieter', async ($, on) => {
      const clock = mock.clock(on, { now: START })
      let current = fiveMin(START + 5 * MIN)
      // The engine has nothing to fork, so this ping holds nothing and the window stops.
      const w = world(on, [null], { ...big, promptCache: () => current })
      await $.session.start(session)
      await $.turn.complete(turn())
      await $.command.run(run('keepwarm', '1h every 4m'))
      // Something this mod never timed, a turn on another model, is reported with an hour's cache.
      current = hour(START + HOUR)
      await clock.advance(4 * MIN)
      expect(w.forks.length).toBe(1)
      await clock.advance(2 * MIN)
      expect((await $.prompt.submit(prompt('hi'))).drop).toMatch(/went cold 1m ago/)
      expect(w.entered).toEqual([])
    })

    test('/keepwarm off while the timer reads the report sends no ping', async ($, on) => {
      const clock = mock.clock(on, { now: START })
      const { gate, usageGate } = held()
      const w = world(on, [warm], { ...big, promptCache: hour(START + HOUR), usageGate })
      await $.session.start(session)
      await $.turn.complete(turn())
      await $.command.run(run('keepwarm', '3h'))
      gate.hold = true
      const advance = clock.advance(50 * MIN)
      await gate.waiting
      await $.command.run(run('keepwarm', 'off'))
      gate.release()
      await advance
      expect(w.forks.length).toBe(0)
      expect(w.status.at(-1)).toBe(undefined)
    })

    test('/clear while the timer reads the report sends no ping, and the report does not reach the next conversation', async ($, on) => {
      const clock = mock.clock(on, { now: START })
      let sid = 'S1'
      let current: PromptCacheFixture | undefined = hour(START + HOUR)
      const { gate, usageGate } = held()
      const w = world(on, [warm], { ...big, sid: () => sid, promptCache: () => current, usageGate })
      await $.session.start(session)
      await $.turn.complete(turn())
      await $.command.run(run('keepwarm', '3h'))
      gate.hold = true
      const advance = clock.advance(50 * MIN)
      await gate.waiting
      // The held read comes back naming five minutes, for the conversation that is about to end.
      current = fiveMin(START + 55 * MIN)
      sid = 'S2'
      await $.session.end({ reason: 'clear', sessionId: 'S1', resume: { id: 'S1' } })
      gate.release()
      await advance
      expect(w.forks.length).toBe(0)
      // The next conversation's engine reports nothing, so it runs on the one-hour clock.
      current = undefined
      await $.turn.complete(turn())
      await clock.advance(10 * MIN)
      expect(await card($)).toMatch(/^State: warm, 50m left$/m)
    })

    test('a turn that ends while the timer reads the report owns the lifetime: the timer\'s older read brings nothing', async ($, on) => {
      const clock = mock.clock(on, { now: START })
      let current = hour(START + HOUR)
      const { gate, usageGate } = held()
      const w = world(on, [warm], { ...big, promptCache: () => current, usageGate })
      await $.session.start(session)
      await $.turn.complete(turn())
      await $.command.run(run('keepwarm', '3h'))
      gate.hold = true
      const advance = clock.advance(50 * MIN)
      await gate.waiting
      current = hour(START + 110 * MIN)
      await $.turn.complete(turn())
      // The held read comes back naming five minutes, older news than the hour the turn just read.
      current = fiveMin(START + 55 * MIN)
      gate.release()
      await advance
      current = hour(START + 110 * MIN)
      expect(w.forks.length).toBe(0)
      await clock.advance(10 * MIN)
      expect(await card($)).toMatch(/^State: warm, 50m left \(1h cache\)$/m)
    })

    test('a read that fails leaves the ping to the last report', async ($, on) => {
      const clock = mock.clock(on, { now: START })
      let down = false
      const w = world(on, [warm], { ...big, promptCache: hour(START + HOUR), usageGate: async () => { if (down) throw new Error('usage down') } })
      await $.session.start(session)
      await $.turn.complete(turn())
      await $.command.run(run('keepwarm', '3h'))
      down = true
      await clock.advance(50 * MIN)
      expect(w.forks.length).toBe(1)
    })

    test('the card says which price the guard decides on while only a ping timer has read five minutes', async ($, on) => {
      const clock = mock.clock(on, { now: START })
      let current = hour(START + HOUR)
      world(on, [warm], { ...big, steps: [usage()], promptCache: () => current })
      await $.session.start(session)
      await $.command.run(run('cache-tax', 'guard refuse 3'))
      await $.turn.complete(turn())
      expect(await card($)).toMatch(/^Guard: ask first at \$3\.00 or more, warn below \(\/cache-tax guard refuse to ask at any price\)$/m)
      await $.command.run(run('keepwarm', '3h'))
      await clock.advance(10 * MIN)
      current = fiveMin(START + 15 * MIN)
      await step($, 'long')
      await clock.advance(51 * MIN)
      const unconfirmed = await card($)
      expect(unconfirmed).toMatch(/^Cold cost: \$2\.50 /m)
      expect(unconfirmed).toMatch(/^Guard: ask first at \$3\.00 or more, warn below \(\/cache-tax guard refuse to ask at any price\); this rewrite is judged at the one-hour price, \$4\.00, until a turn confirms the five-minute lifetime a ping timer read$/m)
      // Warn mode decides nothing, so it names no second price.
      await $.command.run(run('cache-tax', 'guard warn'))
      expect(await card($)).not.toMatch(/judged at the one-hour price/)
      await $.command.run(run('cache-tax', 'guard refuse 3'))
      // The turn's own report then names five minutes: confirmed, so one price is left.
      await $.turn.complete(turn())
      expect(await card($)).not.toMatch(/judged at the one-hour price/)
    })

    test('a five-minute lifetime read as the timer fires does not lower the price the guard decides on', async ($, on) => {
      const clock = mock.clock(on, { now: START })
      let current = hour(START + HOUR)
      const w = world(on, [warm], { ...big, steps: [usage()], promptCache: () => current })
      await $.session.start(session)
      await $.command.run(run('cache-tax', 'guard refuse 3'))
      await $.turn.complete(turn())
      await $.command.run(run('keepwarm', '3h'))
      await clock.advance(10 * MIN)
      current = fiveMin(START + 15 * MIN)
      await step($, 'long')
      await clock.advance(51 * MIN)
      expect(w.forks.length).toBe(0)
      // The clock and the price shown follow the shorter lifetime; the $3 floor is judged at the hour's rate.
      expect(await card($)).toMatch(/^State: COLD, last request 51m ago$/m)
      const drop = (await $.prompt.submit(prompt('hi'))).drop ?? ''
      expect(drop).toMatch(/re-writes up to 200,000 tokens at \$12\.5\/MTok = \$2\.50/)
      expect(drop).toMatch('The five-minute lifetime was read by a ping timer and no turn has confirmed it, so this was judged at the one-hour price, $4.00.')
      expect(w.entered).toEqual([])
      // The turn's own report then names five minutes: confirmed, so the $3 floor is judged at $2.50.
      await $.turn.complete(turn())
      await clock.advance(6 * MIN)
      expect(await card($)).toMatch(/^Cold cost: \$2\.50 to re-write it/m)
      await $.prompt.submit(prompt('confirmed'))
      expect(w.entered).toEqual(['confirmed'])
      expect(w.logs.at(-1)).toMatch(/Sending anyway, since it is under your \$3\.00 floor/)
      expect(w.logs.at(-1)).not.toMatch(/judged at/)
    })

    test('a floor over both prices lets the send through while only a timer has named five minutes', async ($, on) => {
      const clock = mock.clock(on, { now: START })
      let current = hour(START + HOUR)
      const w = world(on, [warm], { ...big, steps: [usage()], promptCache: () => current })
      await $.session.start(session)
      await $.command.run(run('cache-tax', 'guard refuse 5'))
      await $.turn.complete(turn())
      await $.command.run(run('keepwarm', '3h'))
      await clock.advance(10 * MIN)
      current = fiveMin(START + 15 * MIN)
      await step($, 'long')
      await clock.advance(51 * MIN)
      await $.prompt.submit(prompt('hi'))
      expect(w.entered).toEqual(['hi'])
      expect(w.logs.at(-1)).toMatch(/= \$2\.50 .* Sending anyway, since it is under your \$5\.00 floor/)
      expect(w.logs.at(-1)).not.toMatch(/judged at/)
    })

    test('the limits ceiling is judged at the hour\'s rate too while only a timer has named five minutes', async ($, on) => {
      const clock = mock.clock(on, { now: START })
      let current = hour(START + HOUR)
      const w = world(on, [warm], { ...big, steps: [usage()], promptCache: () => current })
      await $.session.start(session)
      await $.command.run(run('cache-tax', 'guard limits $3'))
      await $.turn.complete(turn())
      await $.command.run(run('keepwarm', '3h'))
      await clock.advance(10 * MIN)
      current = fiveMin(START + 15 * MIN)
      await step($, 'long')
      await clock.advance(51 * MIN)
      const drop = (await $.prompt.submit(prompt('hi'))).drop ?? ''
      expect(drop).toMatch('Asking because the rewrite reaches your $3.00 ceiling. The five-minute lifetime was read by a ping timer')
      expect(w.entered).toEqual([])
    })

    test('compaction keeps a lifetime only the timer named unconfirmed until a turn reports one', async ($, on) => {
      const clock = mock.clock(on, { now: START })
      let current: PromptCacheFixture | undefined = hour(START + HOUR)
      const w = world(on, [warm], { ...big, steps: [usage()], promptCache: () => current })
      await $.session.start(session)
      await $.command.run(run('cache-tax', 'guard refuse 3'))
      await $.turn.complete(turn())
      await $.command.run(run('keepwarm', '3h'))
      await clock.advance(10 * MIN)
      current = fiveMin(START + 15 * MIN)
      await step($, 'long')
      await clock.advance(51 * MIN)
      await $.session.compact({ trigger: 'manual', messages: [{ role: 'user', text: 'summary', toolUses: [] }] })
      // The turn after the summary brings no report this mod can read, so the timer's lifetime still stands.
      current = undefined
      await $.turn.complete(turn())
      await clock.advance(6 * MIN)
      const drop = (await $.prompt.submit(prompt('hi'))).drop ?? ''
      expect(drop).toMatch(/judged at the one-hour price, \$4\.00\./)
      expect(w.entered).toEqual([])
    })

    test('a ping receipt written on a lifetime only the timer named says so', async ($, on) => {
      const clock = mock.clock(on, { now: START })
      let current = hour(START + HOUR)
      const store = new Map<string, unknown>()
      const w = world(on, [warm], { ...big, store, steps: [usage()], promptCache: () => current })
      await $.session.start(session)
      await $.turn.complete(turn())
      await $.command.run(run('keepwarm', '1h every 4m'))
      await clock.advance(MIN)
      current = fiveMin(START + 6 * MIN)
      await step($, 'long')
      await clock.advance(4 * MIN)
      expect(w.forks.length).toBe(1)
      expect(store.get('warm:S1')).toMatchObject({ ttlMs: 5 * MIN, byTimer: true })
    })

  })

  test('a cold write whose turn waited on the store while the next turn ended opens no window, and keeps its price and the later model', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    let current = fiveMin(START + 5 * MIN)
    let hold = false
    let release = () => {}
    let opened = () => {}
    const waiting = new Promise<void>(resolve => { opened = resolve })
    const w = world(on, [], { ...big, store: new Map<string, unknown>(), promptCache: () => current, storeGate: async (op, key) => {
      if (!hold || op !== 'get' || key !== 'always') return
      hold = false
      await new Promise<void>(resolve => { release = resolve; opened() })
    } })
    await $.session.start(session)
    await $.turn.complete(turn())
    await clock.advance(10 * MIN)
    await $.prompt.submit(prompt('hi'))
    await $.prompt.submit(prompt('hi'))
    expect(w.entered).toEqual(['hi'])
    hold = true
    const rewriting = $.turn.complete(turn({ usage: usage({ cache_read_input_tokens: 0, cache_creation_input_tokens: 200000 }) }))
    await waiting
    // The next turn, on another model, ends on the one-hour cache while the rewrite's turn still waits on the store.
    current = hour(START + 70 * MIN)
    await $.turn.complete(turn({ usage: usage({ model: 'claude-opus-5-5' }) }))
    release()
    await rewriting
    const text = await card($)
    expect(text).toMatch(/^Session: 1 cold write paid, \$2\.50$/m)
    expect(text).toMatch(/^Keepwarm: off /m)
    expect(text.split('\n')[0]).toBe('claude-opus-5-5')
    expect(w.logs.join('\n')).not.toMatch(/Keepwarm armed|Keeping the cache warm/)
    await clock.advance(50 * MIN)
    expect(w.forks.length).toBe(0)
  })

  test('a turn that waited on the store while a turn with no usage ended still names its model, and the floor is judged on it', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    let model = 'claude-sonnet-5-5'
    let hold = false
    let release = () => {}
    let opened = () => {}
    const waiting = new Promise<void>(resolve => { opened = resolve })
    const w = world(on, [], { ...big, model: () => model, store: new Map<string, unknown>(), storeGate: async (op, key) => {
      if (!hold || op !== 'get' || key !== 'always') return
      hold = false
      await new Promise<void>(resolve => { release = resolve; opened() })
    } })
    const asked = answering(on, "Don't send")
    await $.session.start(session)
    await $.command.run(run('cache-tax', 'guard refuse 3'))
    await $.turn.complete(turn({ usage: usage({ model: 'claude-sonnet-5-5' }) }))
    hold = true
    const ending = $.turn.complete(turn({ usage: usage({ model: 'claude-fable-5-1' }) }))
    await waiting
    // An aborted turn ends with no usage and names no model, so the turn still waiting holds the newest word on it.
    await $.turn.complete(turn({ isAborted: true, usage: undefined }))
    release()
    await ending
    expect((await card($)).split('\n')[0]).toBe('claude-fable-5-1')
    await clock.advance(70 * MIN)
    // The lookup before the send names no model, so the guard prices the rewrite on the one last recorded.
    model = ''
    await $.prompt.submit(prompt('hi'))
    expect(asked[0]?.options[0]).toBe('Send anyway ($4.00)')
    expect(w.entered).toEqual([])
  })

  for (const order of ['the older returns first', 'the newer returns first', 'the older returns and the newer read fails'] as const) {
    test(`of two turns that wait on the store, the later one names the model from its end on: ${order}`, async ($, on) => {
      const clock = mock.clock(on, { now: START })
      let model = 'claude-fable-5-1'
      let hold = false
      const reads: Array<{ release: () => void; fail: () => void }> = []
      const opened: Array<() => void> = []
      const held = [new Promise<void>(resolve => { opened.push(resolve) }), new Promise<void>(resolve => { opened.push(resolve) })]
      const w = world(on, [], { ...big, model: () => model, store: new Map<string, unknown>(), storeGate: async (op, key) => {
        if (!hold || op !== 'get' || key !== 'always') return
        const n = reads.length
        await new Promise<void>((resolve, reject) => { reads.push({ release: resolve, fail: () => reject(new Error('store down')) }); opened[n]?.() })
      } })
      const asked = answering(on, "Don't send")
      await $.session.start(session)
      await $.command.run(run('cache-tax', 'guard refuse 3'))
      hold = true
      const older = $.turn.complete(turn({ usage: usage({ model: 'claude-sonnet-5-5' }) }))
      await held[0]
      const newer = $.turn.complete(turn({ usage: usage({ model: 'claude-fable-5-1' }) }))
      await held[1]
      hold = false
      expect((await card($)).split('\n')[0]).toBe('claude-fable-5-1')
      if (order === 'the newer returns first') {
        reads[1]!.release()
        await newer
        reads[0]!.release()
        await older
      } else {
        reads[0]!.release()
        await older
        // The newer turn's read is still out: its model is already the one on the card.
        expect((await card($)).split('\n')[0]).toBe('claude-fable-5-1')
        if (order === 'the older returns first') reads[1]!.release()
        else reads[1]!.fail()
        await newer.catch(() => {})
      }
      expect((await card($)).split('\n')[0]).toBe('claude-fable-5-1')
      await clock.advance(70 * MIN)
      model = ''
      await $.prompt.submit(prompt('hi'))
      expect(asked[0]?.options[0]).toBe('Send anyway ($4.00)')
      expect(w.entered).toEqual([])
    })
  }

  test('a ping whose model lookup began before a turn ended does not silence that turn\'s model', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    let model = 'claude-sonnet-5-5'
    let holdUsage = false
    let releaseUsage = () => {}
    let usageHeld = () => {}
    const usageWaiting = new Promise<void>(resolve => { usageHeld = resolve })
    let holdStore = false
    let releaseStore = () => {}
    let storeHeld = () => {}
    const storeWaiting = new Promise<void>(resolve => { storeHeld = resolve })
    world(on, [warm], { ...big, model: () => model, store: new Map<string, unknown>(),
      usageGate: async () => {
        if (!holdUsage) return
        holdUsage = false
        await new Promise<void>(resolve => { releaseUsage = resolve; usageHeld() })
      },
      storeGate: async (op, key) => {
        if (!holdStore || op !== 'get' || key !== 'always') return
        holdStore = false
        await new Promise<void>(resolve => { releaseStore = resolve; storeHeld() })
      } })
    await $.session.start(session)
    await $.turn.complete(turn({ usage: usage({ model: 'claude-sonnet-5-5' }) }))
    await $.command.run(run('keepwarm', '1h every 4m'))
    // The ping timer looks the model up, then waits on its usage read.
    holdUsage = true
    const firing = clock.advance(4 * MIN)
    await usageWaiting
    // A turn on another model ends meanwhile and waits on the store.
    model = 'claude-fable-5-1'
    holdStore = true
    const ending = $.turn.complete(turn({ usage: usage({ model: 'claude-fable-5-1' }) }))
    await storeWaiting
    releaseUsage()
    await firing
    releaseStore()
    await ending
    expect((await card($)).split('\n')[0]).toBe('claude-fable-5-1')
    await $.command.run(run('keepwarm', 'off'))
  })

  test('a turn that waited on the store still brings the live context size its late read sees', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const live = { tokens: 49000 }
    let hold = false
    let release = () => {}
    let opened = () => {}
    const waiting = new Promise<void>(resolve => { opened = resolve })
    const w = world(on, [], { live, store: new Map<string, unknown>(), storeGate: async (op, key) => {
      if (!hold || op !== 'get' || key !== 'always') return
      hold = false
      await new Promise<void>(resolve => { release = resolve; opened() })
    } })
    await $.session.start(session)
    await $.turn.complete(turn())
    hold = true
    const first = $.turn.complete(turn())
    await waiting
    await $.turn.complete(turn())
    // Another response has grown the context past the guard's 50,000 tokens by the time the first turn reads.
    live.tokens = 55000
    release()
    await first
    expect(await card($)).toMatch(/^Context: 55,000 tokens$/m)
    await clock.advance(61 * MIN)
    expect((await $.prompt.submit(prompt('hi'))).drop).toMatch(/went cold/)
    expect(w.entered).toEqual([])
  })

  test('a turn that waited on the store does not give its own summed usage as the context size', async ($, on) => {
    mock.clock(on, { now: START })
    const live: { tokens?: number } = { tokens: 60000 }
    let hold = false
    let release = () => {}
    let opened = () => {}
    const waiting = new Promise<void>(resolve => { opened = resolve })
    world(on, [], { live, store: new Map<string, unknown>(), storeGate: async (op, key) => {
      if (!hold || op !== 'get' || key !== 'always') return
      hold = false
      await new Promise<void>(resolve => { release = resolve; opened() })
    } })
    await $.session.start(session)
    await $.turn.complete(turn())
    hold = true
    const first = $.turn.complete(turn({ usage: usage({ cache_read_input_tokens: 1000, cache_creation_input_tokens: 0 }) }))
    await waiting
    await $.turn.complete(turn())
    // The host stops reporting a live size: the overtaken turn's own small counts are not the context now.
    live.tokens = undefined
    release()
    await first
    expect(await card($)).toMatch(/^Context: 60,000 tokens$/m)
  })

  test('a turn that waited on the store and reads first does not take the window from the cold write that overtook it', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const gates = { store: false, usage: false }
    let releaseStore = () => {}
    let releaseUsage = () => {}
    let storeHeld = () => {}
    let usageHeld = () => {}
    const atStore = new Promise<void>(resolve => { storeHeld = resolve })
    const atUsage = new Promise<void>(resolve => { usageHeld = resolve })
    const w = world(on, [warm], { ...big, store: new Map<string, unknown>(), promptCache: hour(START + 4 * HOUR),
      storeGate: async (op, key) => {
        if (!gates.store || op !== 'get' || key !== 'always') return
        gates.store = false
        await new Promise<void>(resolve => { releaseStore = resolve; storeHeld() })
      },
      usageGate: async () => {
        if (!gates.usage) return
        gates.usage = false
        await new Promise<void>(resolve => { releaseUsage = resolve; usageHeld() })
      } })
    await $.session.start(session)
    await $.turn.complete(turn())
    await clock.advance(3 * HOUR)
    await $.prompt.submit(prompt('hi'))
    await $.prompt.submit(prompt('hi'))
    gates.store = true
    const first = $.turn.complete(turn())
    await atStore
    // The next turn pays the rewrite, and its own usage read is held.
    gates.usage = true
    const second = $.turn.complete(turn({ usage: usage({ cache_read_input_tokens: 0, cache_creation_input_tokens: 200000 }) }))
    await atUsage
    // The first turn now reads, after the second began to, and lands first.
    releaseStore()
    await first
    releaseUsage()
    await second
    expect(await card($)).toMatch(/^Keepwarm: on, 3h00m left/m)
    await clock.advance(50 * MIN)
    expect(w.forks.length).toBe(1)
  })

  for (const ended of ['one hour', 'five minutes'] as const) {
    test(`a cold write overtaken at the store whose read lands first opens its window only if its own lifetime could be held: ${ended}`, async ($, on) => {
      const clock = mock.clock(on, { now: START })
      let current = ended === 'one hour' ? hour(START + HOUR) : fiveMin(START + 5 * MIN)
      const gates = { store: false, usage: false }
      let releaseStore = () => {}
      let releaseUsage = () => {}
      let storeHeld = () => {}
      let usageHeld = () => {}
      const atStore = new Promise<void>(resolve => { storeHeld = resolve })
      const atUsage = new Promise<void>(resolve => { usageHeld = resolve })
      const w = world(on, [warm], { ...big, store: new Map<string, unknown>(), promptCache: () => current,
        storeGate: async (op, key) => {
          if (!gates.store || op !== 'get' || key !== 'always') return
          gates.store = false
          await new Promise<void>(resolve => { releaseStore = resolve; storeHeld() })
        },
        usageGate: async () => {
          if (!gates.usage) return
          gates.usage = false
          await new Promise<void>(resolve => { releaseUsage = resolve; usageHeld() })
        } })
      await $.session.start(session)
      await $.turn.complete(turn())
      await clock.advance(3 * HOUR)
      await $.prompt.submit(prompt('hi'))
      await $.prompt.submit(prompt('hi'))
      gates.store = true
      const rewriting = $.turn.complete(turn({ usage: usage({ cache_read_input_tokens: 0, cache_creation_input_tokens: 200000 }) }))
      await atStore
      // The next turn ends on the one-hour cache and its read is held; the rewrite's turn then reads, and lands first.
      current = hour(START + 4 * HOUR)
      gates.usage = true
      const next = $.turn.complete(turn())
      await atUsage
      releaseStore()
      await rewriting
      releaseUsage()
      await next
      await clock.advance(50 * MIN)
      expect(w.forks.length).toBe(ended === 'one hour' ? 1 : 0)
      expect(w.logs.join('\n')).not.toMatch(/Keepwarm was not armed/)
    })
  }

  test('a /keepwarm typed while a cold write\'s usage read is out keeps its window', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    let hold = false
    let release = () => {}
    let opened = () => {}
    const waiting = new Promise<void>(resolve => { opened = resolve })
    const w = world(on, [warm, warm, warm, warm], { ...big, promptCache: hour(START + 4 * HOUR), usageGate: async () => {
      if (!hold) return
      hold = false
      await new Promise<void>(resolve => { release = resolve; opened() })
    } })
    await $.session.start(session)
    await $.turn.complete(turn())
    await clock.advance(3 * HOUR)
    await $.prompt.submit(prompt('hi'))
    await $.prompt.submit(prompt('hi'))
    hold = true
    const rewriting = $.turn.complete(turn({ usage: usage({ cache_read_input_tokens: 0, cache_creation_input_tokens: 200000 }) }))
    await waiting
    await $.command.run(run('keepwarm', '10m every 4m'))
    release()
    await rewriting
    expect(await card($)).toMatch(/^Keepwarm: on, 10m left/m)
    expect(w.logs.join('\n')).not.toMatch(/Keepwarm armed for up to 3h/)
    await clock.advance(50 * MIN)
    expect(w.forks.length).toBe(2)
  })

  test('with two cold writes overlapping, the second to land does not replace a /keepwarm typed since the first armed', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const gates = { store: false, usage: false }
    let releaseStore = () => {}
    let releaseUsage = () => {}
    let storeHeld = () => {}
    let usageHeld = () => {}
    const atStore = new Promise<void>(resolve => { storeHeld = resolve })
    const atUsage = new Promise<void>(resolve => { usageHeld = resolve })
    const w = world(on, [warm, warm, warm, warm], { ...big, store: new Map<string, unknown>(), promptCache: hour(START + 4 * HOUR),
      storeGate: async (op, key) => {
        if (!gates.store || op !== 'get' || key !== 'always') return
        gates.store = false
        await new Promise<void>(resolve => { releaseStore = resolve; storeHeld() })
      },
      usageGate: async () => {
        if (!gates.usage) return
        gates.usage = false
        await new Promise<void>(resolve => { releaseUsage = resolve; usageHeld() })
      } })
    const rewrite = usage({ cache_read_input_tokens: 0, cache_creation_input_tokens: 200000 })
    await $.session.start(session)
    await $.turn.complete(turn())
    await clock.advance(3 * HOUR)
    await $.prompt.submit(prompt('hi'))
    await $.prompt.submit(prompt('hi'))
    gates.store = true
    const first = $.turn.complete(turn({ usage: rewrite }))
    await atStore
    gates.usage = true
    const second = $.turn.complete(turn({ usage: rewrite }))
    await atUsage
    releaseStore()
    await first
    expect(await card($)).toMatch(/^Keepwarm: on, 3h00m left/m)
    await $.command.run(run('keepwarm', '10m every 4m'))
    releaseUsage()
    await second
    expect(await card($)).toMatch(/^Keepwarm: on, 10m left/m)
    await clock.advance(50 * MIN)
    expect(w.forks.length).toBe(2)
  })

  test('a cold write whose read comes back before the next turn\'s read still opens its window', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    let holding = false
    const releases: Array<() => void> = []
    const arrivals: Array<() => void> = []
    const arrived = [0, 1].map(() => new Promise<void>(resolve => { arrivals.push(resolve) }))
    const w = world(on, [warm], { ...big, promptCache: hour(START + 4 * HOUR), usageGate: async () => {
      if (!holding) return
      await new Promise<void>(resolve => { releases.push(resolve); arrivals[releases.length - 1]?.() })
    } })
    await $.session.start(session)
    await $.turn.complete(turn())
    await clock.advance(3 * HOUR)
    await $.prompt.submit(prompt('hi'))
    await $.prompt.submit(prompt('hi'))
    holding = true
    const rewriting = $.turn.complete(turn({ usage: usage({ cache_read_input_tokens: 0, cache_creation_input_tokens: 200000 }) }))
    await arrived[0]
    // The next turn ends and begins its own read before the rewrite's read is back; the reads then return in order.
    const next = $.turn.complete(turn())
    await arrived[1]
    holding = false
    releases[0]!()
    await rewriting
    releases[1]!()
    await next
    expect(await card($)).toMatch(/^Keepwarm: on, 3h00m left/m)
    await clock.advance(50 * MIN)
    expect(w.forks.length).toBe(1)
  })

  test('a turn that waited on the store does not bring back an always switch a later turn read as off', async ($, on) => {
    mock.clock(on, { now: START })
    const store = new Map<string, unknown>([['always', 168 * HOUR]])
    let hold = false
    let release = () => {}
    let opened = () => {}
    const waiting = new Promise<void>(resolve => { opened = resolve })
    world(on, [warm, warm], { ...big, store, storeGate: async (op, key) => {
      if (!hold || op !== 'get' || key !== 'always') return
      hold = false
      await new Promise<void>(resolve => { release = resolve; opened() })
    } })
    await $.session.start(session)
    await $.turn.complete(turn())
    expect(await card($)).toMatch(/^Keepwarm: on, .* \(always\)$/m)
    hold = true
    const first = $.turn.complete(turn())
    await waiting
    // Another session turns always off, and the next turn here reads that.
    store.delete('always')
    await $.turn.complete(turn())
    const after = await card($)
    expect(after).not.toMatch(/\(always\)/)
    release()
    await first
    expect(await card($)).toBe(after)
  })

  test('a turn whose read of the always switch was not the latest does not renew over a window set since', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const store = new Map<string, unknown>()
    let hold = false
    let release = () => {}
    let opened = () => {}
    const waiting = new Promise<void>(resolve => { opened = resolve })
    const w = world(on, [warm, warm], { ...big, store, storeGate: async (op, key) => {
      if (!hold || op !== 'get' || key !== 'always') return
      hold = false
      await new Promise<void>(resolve => { release = resolve; opened() })
    } })
    await $.session.start(session)
    await $.turn.complete(turn())
    hold = true
    const first = $.turn.complete(turn())
    await waiting
    // Another session turns always on; the next turn here reads that, and then a ten-minute window is set by hand.
    store.set('always', true)
    await $.turn.complete(turn())
    expect(await card($)).toMatch(/\(always\)$/m)
    await $.command.run(run('keepwarm', '10m'))
    const after = await card($)
    release()
    await first
    expect(await card($)).toBe(after)
    await clock.advance(50 * MIN)
    expect(w.forks.length).toBe(0)
  })

  test('a session resumed with no time of its last response quotes the five-minute rate beside the five-minute price', async ($, on) => {
    mock.clock(on, { now: START + 3 * HOUR })
    const w = world(on, [], { ...big, promptCache: fiveMin(START + 5 * MIN) })
    await $.session.start(session)
    expect((await $.prompt.submit(prompt('hi'))).drop).toBe(undefined)
    expect(w.logs).toEqual(['resumed with up to 200,000 tokens of context and no time of its last response, so the cache may be cold. If it is, this message re-writes them at $12.5/MTok = $2.50.'])
  })
})

describe('the Prices option', () => {
  const big = { live: { tokens: 200000 } }
  const card = async ($: Engine) => (await $.command.run(run('cache-tax', ''))).text ?? ''
  const ignored = (logs: string[]) => logs.filter(line => line.includes('the Prices option was ignored'))
  const own = (prices: string) => ({ options: { prices } })

  test('reads JSON of model to three positive numbers, by the table\'s name or the full id', async () => {
    expect(pricesFrom(undefined)).toEqual({ prices: {}, error: null })
    expect(pricesFrom({})).toEqual({ prices: {}, error: null })
    expect(pricesFrom({ prices: '' })).toEqual({ prices: {}, error: null })
    expect(pricesFrom({ prices: '  ' })).toEqual({ prices: {}, error: null })
    expect(pricesFrom({ prices: '{}' })).toEqual({ prices: {}, error: null })
    expect(pricesFrom({ prices: '{"fable-5-3": [0.2, 16, 40]}' })).toEqual({ prices: { 'fable-5-3': [0.2, 16, 40] }, error: null })
    expect(pricesFrom({ prices: '{"claude-fable-5-3[1m]": [0.2, 16, 40], "us.anthropic.claude-opus-5-5-v1:0": [1, 2, 3]}' }))
      .toEqual({ prices: { 'fable-5-3': [0.2, 16, 40], 'opus-5-5': [1, 2, 3] }, error: null })
    // A row under a Bedrock region prefix is the model's own row. Under any other prefix it is another id's, and sits beside it.
    expect(pricesFrom({ prices: '{"jp.anthropic.claude-haiku-4-5-20251001-v1:0": [1, 2, 3]}' })).toEqual({ prices: { 'haiku-4-5': [1, 2, 3] }, error: null })
    expect(pricesFrom({ prices: '{"proxy.anthropic.claude-opus-5-5": [1, 2, 3], "claude-opus-5-5": [4, 5, 6]}' }))
      .toEqual({ prices: { 'proxy-anthropic-claude-opus-5-5': [1, 2, 3], 'opus-5-5': [4, 5, 6] }, error: null })
    // One spelling typed twice is JSON's to settle before this mod sees it: the last one stands, as the README says.
    expect(pricesFrom({ prices: '{"fable-5-3": [0.2, -16, 40], "fable-5-3": [0.2, 16, 40]}' })).toEqual({ prices: { 'fable-5-3': [0.2, 16, 40] }, error: null })
  })

  test('a row for a listed model replaces its price in the card and the guard, and the card says the price is yours', own('{"fable-5-1": [0.1, 12.5, 20]}'), async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const w = world(on, [], big)
    await $.session.start(session)
    await $.turn.complete(turn())
    const text = await card($)
    expect(text).toMatch('Cold cost: $2.50 to re-write it (warm turn $0.02)')
    expect(text).toMatch(/^Prices: yours for this model, from the Prices option, not list price$/m)
    // A negotiated rate is not for a screenshot: the card names no figure of the row.
    expect(text).not.toMatch(/12\.5/)
    await clock.advance(61 * MIN)
    expect((await $.prompt.submit(prompt('hi'))).drop).toMatch(/Sending this re-writes up to 200,000 tokens at \$12\.5\/MTok = \$2\.50/)
    expect(ignored(w.logs)).toEqual([])
  })

  test('a row for a regional Bedrock id is the rate as typed, with nothing added for the endpoint', own('{"jp.anthropic.claude-opus-5-5": [0.4, 10, 20]}'), async ($, on) => {
    mock.clock(on, { now: START })
    const w = world(on, [], big)
    await $.session.start(session)
    await $.turn.complete(turn({ usage: usage({ model: 'jp.anthropic.claude-opus-5-5' }) }))
    const text = await card($)
    expect(text).toMatch('Cold cost: $2.00 to re-write it (warm turn $0.08)')
    expect(text).toMatch(/^Prices: yours for this model, from the Prices option, not list price$/m)
    expect(ignored(w.logs)).toEqual([])
  })

  test('a row for a model the table does not list prices it, with no missing-row notice', own('{"claude-fable-5-3": [0.2, 16, 40]}'), async ($, on) => {
    mock.clock(on, { now: START })
    const w = world(on, [], big)
    await $.session.start(session)
    await $.turn.complete(turn({ usage: usage({ model: 'claude-fable-5-3' }) }))
    const text = await card($)
    expect(text).toMatch('Cold cost: $3.20 to re-write it (warm turn $0.04)')
    expect(text).toMatch(/^Prices: yours for this model, from the Prices option, not list price$/m)
    expect(w.logs).toEqual([])
  })

  test('a model the option does not name keeps its built-in row, and its card says which models are yours', own('{"fable-5-3": [0.2, 16, 40], "claude-opus-5-5": [0.4, 8, 20]}'), async ($, on) => {
    mock.clock(on, { now: START })
    world(on, [], big)
    await $.session.start(session)
    await $.turn.complete(turn())
    const text = await card($)
    expect(text).toMatch('Cold cost: $4.00 to re-write it (warm turn $0.05)')
    // The session's totals price each write by the model that made it, so a card on a list-price model still says so.
    expect(text).toMatch(/^Prices: list price for this model; the Prices option sets fable-5-3, opus-5-5, and this session's totals use it for those$/m)
  })

  test('a cold write paid at your row stays marked in the totals after a switch to a list-price model', own('{"claude-fable-5-3": [0.2, 16, 40]}'), async ($, on) => {
    const clock = mock.clock(on, { now: START })
    world(on, [], big)
    await $.session.start(session)
    await $.turn.complete(turn({ usage: usage({ model: 'claude-fable-5-3' }) }))
    await clock.advance(61 * MIN)
    await $.turn.complete(turn({ usage: usage({ model: 'claude-fable-5-3', cache_read_input_tokens: 0, cache_creation_input_tokens: 200000 }) }))
    await $.turn.complete(turn())
    const text = await card($)
    expect(text).toMatch(/1 cold write paid.*\$3\.20/)
    expect(text).toMatch(/^Prices: list price for this model; the Prices option sets fable-5-3, and this session's totals use it for those$/m)
  })

  for (const [setting, asks] of [['guard refuse 0.82', /= \$0\.82/], ['guard limits $0.82', /Asking because the rewrite reaches your \$0\.82 ceiling\./]] as const) {
    test(`a rate that is no exact binary number still meets ${setting}, set at the price on screen`, own('{"fable-5-1": [0.1, 4.1, 20]}'), async ($, on) => {
      const clock = mock.clock(on, { now: START })
      const w = world(on, [], { ...big, rateLimits: [weekly(10)] })
      await $.session.start(session)
      await $.turn.complete(turn())
      // 200,000 tokens at $4.1 is $0.82 on paper and 0.8199999999999998 in binary.
      expect(await card($)).toMatch('Cold cost: $0.82 to re-write it')
      expect(await card($)).toMatch('Break-even: up to 41 pings')
      await $.command.run(run('cache-tax', setting))
      await clock.advance(61 * MIN)
      expect((await $.prompt.submit(prompt('hi'))).drop).toMatch(asks)
      expect(w.entered).toEqual([])
    })
  }

  test('a floor typed to the last digit of the estimate is still met: nothing is rounded before the comparison', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const haiku = 'claude-haiku-5-5'
    const w = world(on, [], { live: { tokens: 200002 }, model: haiku, promptCache: { isWarm: true, ttl: '5m', expiresAt: START + 5 * MIN, recacheTokens: 200002 } })
    await $.session.start(session)
    await $.turn.complete(turn({ usage: usage({ model: haiku }) }))
    // 200,002 tokens at the long-prompt five-minute rate, $0.625 per million.
    await $.command.run(run('cache-tax', 'guard refuse 0.12500125'))
    await clock.advance(6 * MIN)
    expect((await $.prompt.submit(prompt('hi'))).drop).toMatch(/= \$0\.13/)
    expect(w.entered).toEqual([])
  })

  test('a model with no row of either kind says so beside the models that are yours', own('{"fable-5-3": [0.2, 16, 40]}'), async ($, on) => {
    mock.clock(on, { now: START })
    world(on, [], big)
    await $.session.start(session)
    await $.turn.complete(turn({ usage: usage({ model: 'claude-opus-9' }) }))
    const text = await card($)
    expect(text).toMatch('Cold cost: n/a to re-write it (warm turn n/a)')
    expect(text).toMatch(/^Prices: none for this model; the Prices option sets fable-5-3, and this session's totals use it for those$/m)
  })

  test('a resumed session is quoted at your row, not at Claude Code\'s list-price estimate', own('{"fable-5-1": [0.1, 12.5, 20]}'), async ($, on) => {
    mock.clock(on, { now: START + 3 * HOUR })
    const w = world(on, [], big)
    await $.session.start(session)
    await $.classic.SessionStart({ session_id: 'S1', source: 'resume', seconds_since_last_response: 7200, context_tokens: 200000, prompt_cache_likely_expired: true, estimated_cache_write_usd: 4 })
    expect(w.status.at(-1)).toBe('the next message re-writes 200k tokens, about $2.50 · /clear starts without them')
    expect(w.logs).toEqual([])
  })

  test('a row stands at every prompt length: the built-in long-prompt tier is not mixed in', own('{"haiku-5-5": [0.02, 0.4, 1]}'), async ($, on) => {
    mock.clock(on, { now: START })
    world(on, [], { ...big, model: 'claude-haiku-5-5' })
    await $.session.start(session)
    await $.turn.complete(turn({ usage: usage({ model: 'claude-haiku-5-5' }) }))
    // 200,000 tokens is past the 100k tier, where the built-in row would quote $0.20.
    expect(await card($)).toMatch('Cold cost: $0.08 to re-write it (warm turn $0.00)')
  })

  test('on a five-minute cache the rewrite is quoted at 0.625 of your one-hour row', own('{"fable-5-1": [0.1, 16, 20]}'), async ($, on) => {
    mock.clock(on, { now: START })
    world(on, [], { ...big, promptCache: { isWarm: true, ttl: '5m', expiresAt: START + 5 * MIN, recacheTokens: 200000 } })
    await $.session.start(session)
    await $.turn.complete(turn())
    expect(await card($)).toMatch('Cold cost: $2.00 to re-write it (warm turn $0.02)')
  })

  test('a rewrite whose turn ends after a later turn on another model is priced at its own model\'s row', own('{"fable-5-1": [0.1, 16, 20]}'), async ($, on) => {
    const clock = mock.clock(on, { now: START })
    let hold = false
    let release = () => {}
    let opened = () => {}
    const waiting = new Promise<void>(resolve => { opened = resolve })
    world(on, [], { ...big, usageGate: async () => {
      if (!hold) return
      hold = false
      await new Promise<void>(resolve => { release = resolve; opened() })
    } })
    await $.session.start(session)
    await $.turn.complete(turn())
    await clock.advance(3 * HOUR)
    await $.prompt.submit(prompt('hi'))
    await $.prompt.submit(prompt('hi'))
    hold = true
    const rewriting = $.turn.complete(turn({ usage: usage({ cache_read_input_tokens: 0, cache_creation_input_tokens: 200000 }) }))
    await waiting
    // A turn on a list-price model ends while the rewrite's own usage read is still out.
    await $.turn.complete(turn({ usage: usage({ model: 'claude-opus-5-5' }) }))
    release()
    await rewriting
    // 200,000 tokens at your $16, not at the $8 of the model that answered last, which still prices what comes next.
    const text = await card($)
    expect(text).toMatch(/^Session: 1 cold write paid, \$3\.20/m)
    expect(text).toMatch('Cold cost: $1.60 to re-write it')
  })

  test('the idle budget is met at the figure on screen: five pings of $0.09 do not slip under $0.45', { options: { prices: '{"fable-5-1": [0.9, 4.5, 20]}', pingFloor: 1 } }, async ($, on) => {
    const clock = mock.clock(on, { now: START })
    // Nothing but the read is billed, so each ping is $0.09 to the last digit.
    const answer: ForkAnswer = { read: 100000, write: 0, out: 0, input: 0 }
    const w = world(on, [answer, answer, answer, answer, answer], { live: { tokens: 100000 } })
    await $.session.start(session)
    await $.turn.complete(turn({ usage: usage({ cache_read_input_tokens: 100000, cache_creation_input_tokens: 0 }) }))
    await $.command.run(run('keepwarm', '6h'))
    await clock.advance(4 * 50 * MIN)
    expect(w.forks.length).toBe(4)
    // Four pings spent $0.36. A fifth makes $0.45 on paper and 0.44999999999999996 in the sum, which is the budget.
    await clock.advance(50 * MIN)
    expect(w.forks.length).toBe(4)
    expect(w.status.at(-1)).toMatch(/· ping skipped, idle budget \$0\.45 reached/)
  })

  const malformed: Array<[string, string, RegExp]> = [
    ['JSON that does not parse', '{"fable-5-1": [0.1, 12.5, 20]', /it is not valid JSON/],
    ['a negative number', '{"fable-5-1": [0.1, -12.5, 20]}', /the entry for fable-5-1 is not three positive numbers/],
    ['a zero', '{"fable-5-1": [0, 12.5, 20]}', /the entry for fable-5-1 is not three positive numbers/],
    ['a missing element', '{"fable-5-1": [0.1, 12.5]}', /the entry for fable-5-1 is not three positive numbers/],
    ['a fourth element', '{"fable-5-1": [0.1, 12.5, 20, 30]}', /the entry for fable-5-1 is not three positive numbers/],
    ['a row that is no array', '{"fable-5-1": 12.5}', /the entry for fable-5-1 is not three positive numbers/],
    ['a number in quotes', '{"fable-5-1": [0.1, "12.5", 20]}', /the entry for fable-5-1 is not three positive numbers/],
    ['an array where the object belongs', '[["fable-5-1", [0.1, 12.5, 20]]]', /it is not a JSON object/],
    ['a bare number', '12.5', /it is not a JSON object/],
    ['one model named twice', '{"fable-5-1": [0.1, 12.5, 20], "claude-fable-5-1": [0.3, 13, 21]}', /it names fable-5-1 twice/],
    ['one bad row beside a good one', '{"fable-5-1": [0.1, 12.5, 20], "opus-5-5": [1, 2]}', /the entry for opus-5-5 is not three positive numbers/],
    // The row itself is good: only the name is refused, where keying it first would fold the break into fable-5-1.
    ['a line break inside a model name', '{"fable\\n5-1": [0.1, 12.5, 20]}', /a model name holds a character outside plain ASCII/],
    ['a tab inside a model name', '{"fable\\t5-1": [0.1, 12.5, 20]}', /a model name holds a character outside plain ASCII/],
    ['a Unicode line separator inside a model name', '{"fable\\u20285-1": [0.1, 12.5, 20]}', /a model name holds a character outside plain ASCII/],
    ['a no-break space inside a model name', '{"fable\\u00a05-1": [0.1, 12.5, 20]}', /a model name holds a character outside plain ASCII/],
    ['a C1 control inside a model name', '{"fable\\u00855-1": [0.1, 12.5, 20]}', /a model name holds a character outside plain ASCII/],
    ['a zero-width space inside a model name', '{"fable-5-1\\u200b": [0.1, 12.5, 20]}', /a model name holds a character outside plain ASCII/],
  ]
  for (const [name, value, why] of malformed) {
    test(`${name} is ignored whole: every built-in price stands, and one line says why`, own(value), async ($, on) => {
      mock.clock(on, { now: START })
      const w = world(on, [], big)
      await $.session.start(session)
      await $.turn.complete(turn())
      const text = await card($)
      expect(text).toMatch('Cold cost: $4.00 to re-write it (warm turn $0.05)')
      expect(text).not.toMatch(/^prices /m)
      await $.session.start(session)
      expect(ignored(w.logs).length).toBe(1)
      expect(ignored(w.logs)[0]).toMatch(why)
      expect(ignored(w.logs)[0]).toMatch(/^the Prices option was ignored: .* Every price is the built-in one\.$/)
      expect(ignored(w.logs)[0]).not.toMatch(/[\n\r]/)
    })
  }
})

describe('why a cold write happened, as Claude Code reports it', () => {
  const card = async ($: Engine) => (await $.command.run(run('cache-tax', ''))).text ?? ''
  const big = { live: { tokens: 200000 } }
  // A one-hour cache that is still warm: nothing in the clock predicts the rewrites below.
  const report = (causes?: unknown): PromptCacheFixture => ({ isWarm: true, ttl: '1h', expiresAt: START + 2 * HOUR, recacheTokens: 200000, ...(causes === undefined ? {} : { lastMissCauses: causes }) })
  const rewrite = () => turn({ usage: usage({ cache_read_input_tokens: 0, cache_creation_input_tokens: 200000 }) })
  const paid = (logs: string[]) => logs.filter(line => line.startsWith('cold write of '))

  test('a cold write the clock did not predict names the causes, on its line and on the card', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    let current = report()
    const w = world(on, [], { ...big, promptCache: () => current })
    await $.session.start(session)
    await $.turn.complete(turn())
    expect(await card($)).not.toMatch(/^Last miss: /m)
    await clock.advance(10 * MIN)
    current = report(['model_changed', 'effort_changed'])
    await $.turn.complete(rewrite())
    expect(paid(w.logs)).toEqual(['cold write of 200k tokens paid ($4.00). Claude Code\'s likely cause for its latest miss: the model changed, the effort level changed. Keepwarm armed for up to 3h00m; pings may stop sooner at the idle spending limit. /keepwarm off to stop.'])
    await clock.advance(12 * MIN)
    expect(await card($)).toMatch(/^Session: 1 cold write paid, \$4\.00\nLast miss: 12m ago, 200k tokens\. Claude Code\'s likely cause for its latest miss: the model changed, the effort level changed$/m)
  })

  const said: Array<[string, unknown, string]> = [
    ['the one-hour expiry', ['ttl_expired_1h'], 'Claude Code\'s likely cause for its latest miss: the one-hour cache had expired'],
    ['the five-minute expiry', ['ttl_expired_5m'], 'Claude Code\'s likely cause for its latest miss: the five-minute cache had expired'],
    ['the server side', ['likely_server_side'], 'Claude Code\'s likely cause for its latest miss: something on the server side, with no change on this one'],
    ['a name this mod does not list, shown as it is spelled', ['overage_changed'], 'Claude Code\'s likely cause for its latest miss: overage changed'],
    ['unknown, which is no cause', ['unknown'], 'Claude Code could not tell why its latest miss happened'],
    ['unknown beside a cause, which leaves the cause', ['unknown', 'tools_changed'], 'Claude Code\'s likely cause for its latest miss: the tool list changed'],
    ['an empty list', [], 'Claude Code named no cause for its latest miss'],
    ['no list at all', undefined, 'Claude Code named no cause for its latest miss'],
    ['a list that is a string', 'model_changed', 'Claude Code named no cause for its latest miss'],
    ['entries that are no engine name, dropped beside one that is', ['Model\nChanged', 42, 'x'.repeat(41), 'model_changed', null], 'Claude Code\'s likely cause for its latest miss: the model changed'],
    ['a name that is also a property of every object, shown as it is spelled', ['constructor'], "Claude Code\'s likely cause for its latest miss: constructor"],
    ['one cause named twice', ['model_changed', 'model_changed'], 'Claude Code\'s likely cause for its latest miss: the model changed'],
    ['more causes than fit, cut at four', ['model_changed', 'effort_changed', 'tools_changed', 'betas_changed', 'fast_mode_changed', 'system_prompt_changed'], 'Claude Code\'s likely cause for its latest miss: the model changed, the effort level changed, the tool list changed, a beta setting changed'],
  ]
  for (const [name, causes, text] of said) {
    test(`the report says ${name}`, async ($, on) => {
      const clock = mock.clock(on, { now: START })
      let current = report()
      const w = world(on, [], { ...big, promptCache: () => current })
      await $.session.start(session)
      await $.turn.complete(turn())
      await clock.advance(10 * MIN)
      current = report(causes)
      await $.turn.complete(rewrite())
      expect(paid(w.logs).length).toBe(1)
      expect(paid(w.logs)[0]).toMatch(`cold write of 200k tokens paid ($4.00). ${text}. Keepwarm armed`)
      expect(paid(w.logs)[0]).not.toMatch(/[\n\r]/)
      expect((await card($)).split('\n')).toContain(`Last miss: 0m ago, 200k tokens. ${text}`)
    })
  }

  test('with no cache report at all, neither the line nor the card speaks of a cause', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const w = world(on, [], big)
    await $.session.start(session)
    await $.turn.complete(turn())
    await clock.advance(10 * MIN)
    await $.turn.complete(rewrite())
    expect(paid(w.logs)).toEqual(['cold write of 200k tokens paid ($4.00). Keepwarm armed for up to 3h00m; pings may stop sooner at the idle spending limit. /keepwarm off to stop.'])
    expect(await card($)).toMatch(/^Session: 1 cold write paid, \$4\.00$/m)
    expect(await card($)).not.toMatch(/^Last miss: /m)
  })

  test('causes reported on a turn that paid no cold write are not shown: the row is for a write this session paid', async ($, on) => {
    mock.clock(on, { now: START })
    const w = world(on, [], { ...big, promptCache: report(['model_changed']) })
    await $.session.start(session)
    await $.turn.complete(turn())
    await $.turn.complete(turn())
    expect(paid(w.logs)).toEqual([])
    expect(await card($)).not.toMatch(/^Last miss: /m)
  })

  test('a causes field the mod cannot read does not cost the lifetime', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    world(on, [], { ...big, promptCache: { isWarm: true, ttl: '5m', expiresAt: START + 5 * MIN, lastMissCauses: 'model_changed' } })
    await $.session.start(session)
    await $.turn.complete(turn())
    await clock.advance(2 * MIN)
    expect(await card($)).toMatch(/^State: warm, 3m left \(5m cache\)$/m)
  })

  test('a lifetime the mod cannot read does not cost the causes', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    let current: PromptCacheFixture = report()
    const w = world(on, [], { ...big, promptCache: () => current })
    await $.session.start(session)
    await $.turn.complete(turn())
    await clock.advance(10 * MIN)
    current = { isWarm: true, ttl: '30m', expiresAt: START + HOUR, lastMissCauses: ['model_changed'] }
    await $.turn.complete(rewrite())
    expect(paid(w.logs)[0]).toMatch('paid ($4.00). Claude Code\'s likely cause for its latest miss: the model changed.')
  })

  const step = async ($: Engine, turnId: string) => { for await (const c of $.turn.step({ turnId, index: 0, model: 'claude-fable-5-1', messageCount: 4 })) void c }

  for (const [where, gates] of [['its usage read', 'usage'], ['the store read before it', 'store']] as const) {
    test(`a rewrite held at ${where} while a later rewrite ends names no cause: the report's latest miss is no longer its own`, async ($, on) => {
      const clock = mock.clock(on, { now: START })
      let current = report()
      let hold = false
      let release = () => {}
      let opened = () => {}
      const waiting = new Promise<void>(resolve => { opened = resolve })
      const gate = async () => {
        if (!hold) return
        hold = false
        await new Promise<void>(resolve => { release = resolve; opened() })
      }
      const w = world(on, [], { ...big, promptCache: () => current, ...(gates === 'usage' ? { usageGate: gate } : { store: new Map<string, unknown>(), storeGate: async (op: string, key: string) => { if (op === 'get' && key === 'always') await gate() } }) })
      await $.session.start(session)
      await $.turn.complete(turn())
      await clock.advance(10 * MIN)
      // The first rewrite followed a model change.
      current = report(['model_changed'])
      hold = true
      const first = $.turn.complete(rewrite())
      await waiting
      // A second one, after an effort change, ends while the first still waits. Claude Code's latest miss is now this one.
      current = report(['effort_changed'])
      await $.turn.complete(rewrite())
      release()
      await first
      expect(paid(w.logs).map(line => line.replace(/\.( Keepwarm.*)?$/, ''))).toEqual([
        "cold write of 200k tokens paid ($4.00). Claude Code\'s likely cause for its latest miss: the effort level changed",
        'cold write of 200k tokens paid ($4.00)',
      ])
      // Both ended in the same millisecond and the first was recorded last; the row is still the later turn's.
      expect(await card($)).toMatch(/^Session: 2 cold writes paid, \$8\.00\nLast miss: 0m ago, 200k tokens\. Claude Code\'s likely cause for its latest miss: the effort level changed$/m)
    })
  }

  test('a response of the next turn seen before the usage read is back leaves the rewrite without a cause', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    let current = report()
    let hold = false
    let release = () => {}
    let opened = () => {}
    const waiting = new Promise<void>(resolve => { opened = resolve })
    const w = world(on, [], { ...big, promptCache: () => current, usageGate: async () => {
      if (!hold) return
      hold = false
      await new Promise<void>(resolve => { release = resolve; opened() })
    } })
    await $.session.start(session)
    await $.turn.complete(turn())
    await clock.advance(10 * MIN)
    current = report(['model_changed'])
    hold = true
    const first = $.turn.complete(rewrite())
    await waiting
    // The next turn's first response: whatever it missed on is now Claude Code's latest miss.
    current = report(['tools_changed'])
    await step($, 'next')
    release()
    await first
    expect(paid(w.logs).map(line => line.replace(/ Keepwarm.*$/, ''))).toEqual(['cold write of 200k tokens paid ($4.00).'])
    expect(await card($)).toMatch(/^Session: 1 cold write paid, \$4\.00$/m)
    expect(await card($)).not.toMatch(/^Last miss: /m)
  })

  test('a /clear starts the row afresh with the session\'s tally', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    let current = report()
    world(on, [], { ...big, promptCache: () => current })
    await $.session.start(session)
    await $.turn.complete(turn())
    await clock.advance(10 * MIN)
    current = report(['model_changed'])
    await $.turn.complete(rewrite())
    expect(await card($)).toMatch(/^Last miss: /m)
    await $.session.end({ reason: 'clear', sessionId: 'S1', resume: { id: 'S1' } })
    await $.session.start(session)
    expect(await card($)).not.toMatch(/^Last miss: /m)
  })
})

describe('when Claude Code reports nothing cached', () => {
  const card = async ($: Engine) => (await $.command.run(run('cache-tax', ''))).text ?? ''
  const big = { live: { tokens: 200000 } }
  // What a session with prompt caching turned off reports after every turn: a lifetime and no expiry.
  const empty: PromptCacheFixture = { isWarm: false, ttl: '1h' }
  const untrue = /went cold|warm turn would have cost|saves \$|\(\$[0-9.]+ saved\)/
  const prices = 'If prompt caching is off, this send pays ordinary input on 200,000 tokens, about $2.00, as every send does; if it writes a cache, up to $4.00.'
  const asked2 = 'If caching is off: ordinary input on 200,000 tokens, about $2.00, as every send pays. If this send writes a cache: up to $4.00.'

  test('the question says so, gives both prices, and promises no saving', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const w = world(on, [], { ...big, promptCache: empty })
    const asked = answering(on, "Don't send")
    await $.session.start(session)
    await $.turn.complete(turn())
    await clock.advance(3 * MIN)
    const r = await $.prompt.submit(prompt('hi'))
    expect(asked.length).toBe(1)
    expect(asked[0]!.question).toMatch(`cache-tax: Claude Code reports nothing cached after the last request. ${asked2}\n`)
    expect(asked[0]!.question.endsWith("\nKeepwarm: nothing to hold unless this send writes a cache.\nSend anyway?")).toBe(true)
    // Declining does avoid this send's ordinary input: the question claims no saving and no absence of one.
    expect(asked[0]!.question).not.toMatch(/saves nothing|nothing to save|costs the same/)
    expect(asked[0]!.question).toMatch(/If caching is off: ordinary input on 200,000 tokens, about \$2\.00, as every send pays\. If this send writes a cache: up to \$4\.00\./)
    expect(asked[0]!.question).not.toMatch(untrue)
    // One of two prices would be paid, so the button names neither.
    expect(asked[0]!.options).toEqual(['Send anyway', "Don't send"])
    expect(r.drop).toBe('cache-tax: not sent, nothing paid. Send it again to be asked again, or /clear and start from a note.')
    expect(w.entered).toEqual([])
  })

  test('with no one to ask, the refusal says the same and promises no warming', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    world(on, [], { ...big, promptCache: empty })
    answering(on, null)
    await $.session.start(session)
    await $.turn.complete(turn())
    await clock.advance(3 * MIN)
    const drop = (await $.prompt.submit(prompt('hi'))).drop ?? ''
    expect(drop).toMatch(`cache-tax: Claude Code reports nothing cached after the last request. ${prices}`)
    expect(drop).toMatch('Send it again to pay it, and keepwarm has nothing to hold unless this send writes a cache. Or /clear and start from a note.')
    expect(drop).not.toMatch(untrue)
  })

  test('guard warn prints the same two prices and sends', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const w = world(on, [], { ...big, promptCache: empty })
    await $.session.start(session)
    await $.command.run(run('cache-tax', 'guard warn'))
    await $.turn.complete(turn())
    await clock.advance(3 * MIN)
    expect((await $.prompt.submit(prompt('hi'))).drop).toBe(undefined)
    const line = w.logs.at(-1) ?? ''
    expect(line).toMatch(`Claude Code reports nothing cached after the last request. ${prices} Sending anyway`)
    expect(line).toMatch('keepwarm has nothing to hold unless this send writes a cache.')
    expect(line).not.toMatch(untrue)
    expect(w.entered).toEqual(['hi'])
  })

  test('the card names the state and both prices', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    world(on, [], { ...big, promptCache: empty })
    await $.session.start(session)
    await $.turn.complete(turn())
    await clock.advance(3 * MIN)
    const text = await card($)
    expect(text).toMatch(/^State: nothing cached, as Claude Code reports for the last request, 3m ago$/m)
    expect(text).toMatch(/^Cold cost: \$4\.00 if the next send writes a cache, \$2\.00 as ordinary input if prompt caching is off$/m)
    expect(text).not.toMatch(/COLD|warm turn/)
  })

  test('a model with no price row gets the sentence without figures', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    world(on, [], { ...big, model: 'claude-future-9', promptCache: empty })
    answering(on, null)
    await $.session.start(session)
    await $.turn.complete(turn({ usage: usage({ model: 'claude-future-9' }) }))
    await clock.advance(3 * MIN)
    const drop = (await $.prompt.submit(prompt('hi'))).drop ?? ''
    expect(drop).toMatch('Claude Code reports nothing cached after the last request. If prompt caching is off, this send pays ordinary input on 200,000 tokens, as every send does; if it writes a cache, it pays the cache-write rate.')
    expect(drop).not.toMatch(/n\/a|\$/)
  })

  test('once another request is timed, the old report no longer speaks for the cache', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    world(on, [], { ...big, promptCache: empty })
    await $.session.start(session)
    await $.turn.complete(turn())
    await clock.advance(2 * MIN)
    // A response of the next turn: the cache clock moves, and the report describes the request before it.
    for await (const c of $.turn.step({ turnId: 'next', index: 0, model: 'claude-fable-5-1', messageCount: 4 })) void c
    await clock.advance(61 * MIN)
    expect(await card($)).toMatch(/^State: COLD, last request 1h01m ago$/m)
    expect(await card($)).toMatch(/^Cold cost: \$4\.00 to re-write it \(warm turn \$0\.05\)$/m)
  })

  test('a later turn that reports a cache brings the ordinary wording back', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    let current: PromptCacheFixture = empty
    world(on, [], { ...big, promptCache: () => current })
    answering(on, null)
    await $.session.start(session)
    await $.turn.complete(turn())
    await clock.advance(3 * MIN)
    current = { isWarm: true, ttl: '1h', expiresAt: START + 63 * MIN }
    await $.turn.complete(turn())
    await clock.advance(70 * MIN)
    expect(await card($)).toMatch(/^State: COLD, last request 1h10m ago$/m)
    expect((await $.prompt.submit(prompt('hi'))).drop).toMatch(/went cold 10m ago\. Sending this re-writes up to 200,000 tokens at \$20\/MTok = \$4\.00 \(a warm turn would have cost \$0\.05\)\./)
  })

  test('guard test asks with the same two prices', async ($, on) => {
    mock.clock(on, { now: START })
    world(on, [], { ...big, promptCache: empty })
    const asked = answering(on, "Don't send")
    await $.session.start(session)
    await $.turn.complete(turn())
    await $.command.run(run('cache-tax', 'guard test'))
    expect((await $.prompt.submit(prompt('hi'))).drop).toBe('cache-tax test: not sent.')
    expect(asked[0]!.question).toBe(`cache-tax test: Claude Code reports nothing cached after the last request. ${asked2}\nKeepwarm: nothing to hold unless this send writes a cache.\nSend anyway?`)
    expect(asked[0]!.options).toEqual(['Send anyway', "Don't send"])
  })

  test('guard test on a five-minute cache quotes the five-minute write', async ($, on) => {
    mock.clock(on, { now: START })
    world(on, [], { ...big, promptCache: { isWarm: false, ttl: '5m' } })
    const asked = answering(on, "Don't send")
    await $.session.start(session)
    await $.turn.complete(turn())
    await $.command.run(run('cache-tax', 'guard test'))
    await $.prompt.submit(prompt('hi'))
    expect(asked[0]!.question).toMatch('If caching is off: ordinary input on 200,000 tokens, about $2.00, as every send pays. If this send writes a cache: up to $2.50.')
  })

  // The question can stay open for minutes, and a turn that ends meanwhile brings a new report.
  const held = (on: On) => {
    let answer = (_: string | null) => {}
    let opened = () => {}
    const open = new Promise<void>(r => { opened = r })
    on('tool.call', { tool: 'AskUserQuestion' }, async (_$, e) => {
      const q = e.questions[0]!
      const a = await new Promise<string | null>(r => { answer = r; opened() })
      return a === null ? { deny: 'dismissed' } : { result: { questions: e.questions, answers: { [q.question]: a } } }
    })
    return { open, answer: (a: string | null) => answer(a) }
  }
  const cached: PromptCacheFixture = { isWarm: true, ttl: '1h', expiresAt: START + 60 * MIN }

  test('a cache written while the question is open does not turn a declined send into a saving', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    let current = empty
    world(on, [], { ...big, promptCache: () => current })
    const dialog = held(on)
    await $.session.start(session)
    await $.turn.complete(turn())
    await clock.advance(3 * MIN)
    const pending = $.prompt.submit(prompt('hi'))
    await dialog.open
    current = { ...cached, expiresAt: START + 63 * MIN }
    await $.turn.complete(turn())
    dialog.answer("Don't send")
    expect((await pending).drop).toBe('cache-tax: not sent, nothing paid. Send it again to be asked again, or /clear and start from a note.')
  })

  test('a cache written while the question is open leaves a dismissed question saying what it asked', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    let current = empty
    world(on, [], { ...big, promptCache: () => current })
    const dialog = held(on)
    await $.session.start(session)
    await $.turn.complete(turn())
    await clock.advance(3 * MIN)
    const pending = $.prompt.submit(prompt('hi'))
    await dialog.open
    current = { ...cached, expiresAt: START + 63 * MIN }
    await $.turn.complete(turn())
    dialog.answer(null)
    const drop = (await pending).drop ?? ''
    expect(drop).toMatch(`cache-tax: Claude Code reports nothing cached after the last request. ${prices}`)
    expect(drop).toMatch('Send it again to pay it, and keepwarm has nothing to hold unless this send writes a cache. Or /clear and start from a note.')
    expect(drop).not.toMatch(untrue)
  })

  test('a report of nothing cached while a cold question is open leaves its saving as asked', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    let current = cached
    world(on, [], { ...big, promptCache: () => current })
    const dialog = held(on)
    await $.session.start(session)
    await $.turn.complete(turn())
    await clock.advance(70 * MIN)
    const pending = $.prompt.submit(prompt('hi'))
    await dialog.open
    current = empty
    await $.turn.complete(turn())
    dialog.answer("Don't send")
    expect((await pending).drop).toBe('cache-tax: not sent, nothing paid ($4.00 saved). Send it again to be asked again, or /clear and start from a note.')
  })

  test('a window armed while the question is open is the one the refusal promises', { options: { autoWarm: 'off' } }, async ($, on) => {
    const clock = mock.clock(on, { now: START })
    world(on, [warm, warm], big)
    const dialog = held(on)
    await $.session.start(session)
    await $.turn.complete(turn())
    await clock.advance(3 * HOUR)
    const pending = $.prompt.submit(prompt('hi'))
    await dialog.open
    await $.command.run(run('keepwarm', '3h'))
    dialog.answer(null)
    const drop = (await pending).drop ?? ''
    expect(drop).toMatch(/went cold 2h00m ago\./)
    expect(drop).toMatch(/Send it again to pay it, and keepwarm will be armed for up to 3h00m/)
    expect(drop).not.toMatch(/keepwarm stays off/)
  })

  test('a refusal counts a window armed while the question was open from the answer, not from when the question opened', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    world(on, [warm, warm], big)
    const dialog = held(on)
    await $.session.start(session)
    await $.turn.complete(turn())
    await clock.advance(3 * HOUR)
    const pending = $.prompt.submit(prompt('hi'))
    await dialog.open
    await clock.advance(30 * MIN)
    await $.command.run(run('keepwarm', '6h'))
    dialog.answer(null)
    const drop = (await pending).drop ?? ''
    // What the question said of the cache stays as asked; what keepwarm will do is as of the answer.
    expect(drop).toMatch(/went cold 2h00m ago\./)
    expect(drop).toMatch(/Send it again to pay it, and keepwarm will be armed for up to 6h00m/)
  })
})

// A host may draw this text in a proportional font, collapse runs of spaces and wrap long lines, so neither the
// card nor the question may lean on padding or a column.
describe('text that reads the same in a terminal and in the Desktop app', () => {
  const cardText = async ($: Engine) => (await $.command.run(run('cache-tax', ''))).text ?? ''
  const expectPlainLines = (text: string) => {
    expect(text).not.toMatch(/ {2}|\t|[|]|\*\*|^#/m)
    for (const line of text.split('\n')) expect(line).toBe(line.trim())
  }
  const expectCard = (text: string) => {
    expectPlainLines(text)
    const [head, ...rows] = text.split('\n')
    expect(head!.length).toBeGreaterThan(0)
    expect(rows.length).toBeGreaterThan(3)
    for (const row of rows) expect(row).toMatch(/^[A-Z][a-z]+(?:[ -][a-z]+)?: \S/)
  }
  const expectQuestion = (question: string) => {
    expectPlainLines(question)
    const lines = question.split('\n')
    expect(lines[0]).toMatch(/^cache-tax(?: test)?: /)
    expect(lines.at(-1)).toBe('Send anyway?')
    for (const line of lines) expect(line).toMatch(/^[A-Zc].*[.?]$/)
    // Run together by a host that turns line breaks into spaces, the sentences still stand apart.
    expect(lines.join(' ')).not.toMatch(/[.?][A-Za-z]/)
  }

  test('the card before the first turn, warm, cold and with keepwarm armed is one "Label: value" per line', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    world(on, [])
    await $.session.start(session)
    expectCard(await cardText($))
    await $.turn.complete(turn())
    const warm = await cardText($)
    expectCard(warm)
    expect(warm).toMatch(/^State: warm, /m)
    expect(warm).toMatch(/^Context: 200,502 tokens/m)
    await $.command.run(run('keepwarm', '2h'))
    const armed = await cardText($)
    expectCard(armed)
    expect(armed).toMatch(/^Keepwarm: /m)
    await clock.advance(3 * HOUR)
    const cold = await cardText($)
    expectCard(cold)
    expect(cold).toMatch(/^State: COLD/m)
    expect(cold).toMatch(/^Cold cost: .*\$4\.01/m)
  })

  test('the card keeps the same rows on a model with no price', async ($, on) => {
    mock.clock(on, { now: START })
    world(on, [], { model: 'some-future-model' })
    await $.session.start(session)
    await $.turn.complete(turn({ usage: usage({ model: 'some-future-model' }) }))
    const text = await cardText($)
    expectCard(text)
    expect(text).toMatch(/^Context: 200,502 tokens/m)
    expect(text).not.toMatch(/\$NaN|undefined|null/)
  })

  test('the card keeps the same rows when nothing is cached', async ($, on) => {
    mock.clock(on, { now: START })
    world(on, [], { live: { tokens: 200000 }, promptCache: { isWarm: false, ttl: '1h' } })
    await $.session.start(session)
    await $.turn.complete(turn())
    expectCard(await cardText($))
  })

  test('the card is the same text with a terminal and the Desktop app both attached', async ($, on) => {
    mock.clock(on, { now: START })
    world(on, [])
    await $.session.start({ ...session, surface: 'cli' as Surface })
    await $.turn.complete(turn())
    const alone = await cardText($)
    await $.session.attach({ surface: 'desktop' as const, clientId: 'desktop:default' })
    const both = await cardText($)
    expectCard(both)
    expect(both).toBe(alone)
  })

  test('the card does not change with the width or colour the command reports', async ($, on) => {
    mock.clock(on, { now: START })
    world(on, [])
    await $.session.start(session)
    await $.turn.complete(turn())
    const at = async (presentation: CommandRunInput['presentation']) => (await $.command.run({ ...run('cache-tax', ''), presentation })).text
    expect(await at({ isFullscreen: true, columns: 40, isColorless: true })).toBe(await at({ isFullscreen: false, columns: 200 }))
  })

  test('a priced cold question is three label-led lines: the state and the rewrite, keepwarm, the question', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    world(on, [])
    const asked = answering(on, "Don't send")
    await $.session.start(session)
    await $.turn.complete(turn())
    await clock.advance(3 * HOUR)
    await $.prompt.submit(prompt('hi'))
    const q = asked[0]!.question
    expectQuestion(q)
    const lines = q.split('\n')
    expect(lines.length).toBe(3)
    expect(lines[0]).toBe('cache-tax: Cold for 2h00m. Rewrite: up to 200,502 tokens at $20/MTok, about $4.01 (warm turn: $0.05).')
    expect(lines[1]).toBe('Keepwarm: if rewritten, up to 3h00m, about $0.05/ping in cache reads. Errors or the idle spending limit can stop pings; cache may go cold.')
    expect(lines.join(' ')).toMatch(/\. Rewrite: .*\. Keepwarm: .*\. Errors .*\. Send anyway\?$/)
    expect(q).not.toMatch(/holds the cache|keeps the cache warm for/)
  })

  test('the dollar figure is called an estimate, since it is rounded and can sit below the exact product', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    world(on, [])
    const asked = answering(on, "Don't send")
    await $.session.start(session)
    await $.turn.complete(turn())
    await clock.advance(3 * HOUR)
    await $.prompt.submit(prompt('hi'))
    expect(200502 * 20 / 1e6).toBeGreaterThan(4.01)
    expect(asked[0]!.question).toMatch(/up to 200,502 tokens at \$20\/MTok, about \$4\.01 /)
    expect(asked[0]!.question).not.toMatch(/at most|= \$/)
  })

  test('arming is promised only for a send that rewrites the cache, and a send that rewrites nothing opens no window', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const store = new Map<string, unknown>()
    const w = world(on, [], { store })
    const asked = answering(on, 'Send anyway ($4.01)')
    await $.session.start(session)
    await $.turn.complete(turn())
    await clock.advance(3 * HOUR)
    expect((await $.prompt.submit(prompt('hi'))).drop).toBe(undefined)
    expect(asked[0]!.question).toMatch(/\nKeepwarm: if rewritten, up to 3h00m/)
    expect(asked[0]!.question).not.toMatch(/If you send|is armed|arms for/)
    await $.turn.complete(turn())
    expect(w.entered).toEqual(['hi'])
    expect([...store.keys()].filter(k => k.startsWith('deadline:'))).toEqual([])
    expect((await $.command.run(run('keepwarm', 'status'))).text).toBe('keepwarm is off')
  })

  test('with auto keepwarm unable to ping, the consequence is unconditional and names no window', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    world(on, [], { promptCache: { isWarm: true, ttl: '5m', expiresAt: START + 5 * MIN } })
    const asked = answering(on, "Don't send")
    await $.session.start(session)
    await $.turn.complete(turn())
    await clock.advance(10 * MIN)
    await $.prompt.submit(prompt('hi'))
    expect(asked.length).toBe(1)
    expectQuestion(asked[0]!.question)
    expect(asked[0]!.question).toMatch(/\nKeepwarm: no pings, since this cache lasts 5m, and a ping every 50m cannot hold it\.\n/)
    expect(asked[0]!.question).not.toMatch(/is armed for/)
  })

  test('the question quotes a window armed by hand that outlasts the automatic one, and the rewrite leaves that window', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    world(on, [])
    const asked = answering(on, 'Send anyway ($4.01)')
    await $.session.start(session)
    await $.turn.complete(turn())
    await clock.advance(3 * HOUR)
    await $.command.run(run('keepwarm', '8h'))
    expect((await $.prompt.submit(prompt('hi'))).drop).toBe(undefined)
    expect(asked[0]!.question).toMatch(/Keepwarm: if rewritten, up to 8h00m, /)
    expect(asked[0]!.question).not.toMatch(/3h00m/)
    await $.turn.complete(turn({ usage: usage({ cache_read_input_tokens: 0, cache_creation_input_tokens: 200502 }) }))
    expect((await $.command.run(run('keepwarm', 'status'))).text).toMatch(/8h00m left/)
  })

  test('with always at 6h and 8h armed by hand, the question and the refusal quote the 8h the rewrite leaves', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    world(on, [])
    const asked = answering(on, null)
    await $.session.start(session)
    await $.command.run(run('keepwarm', 'always 6h'))
    await $.turn.complete(turn())
    await clock.advance(3 * HOUR)
    await $.command.run(run('keepwarm', '8h'))
    const refused = await $.prompt.submit(prompt('hi'))
    expect(asked[0]!.question).toMatch(/Keepwarm: if rewritten, up to 8h00m, /)
    expect(asked[0]!.question).not.toMatch(/6h00m/)
    expect(refused.drop).toMatch(/keepwarm will be armed for up to 8h00m/)
    expect((await $.prompt.submit(prompt('hi'))).drop).toBe(undefined)
    await $.turn.complete(turn({ usage: usage({ cache_read_input_tokens: 0, cache_creation_input_tokens: 200502 }) }))
    expect((await $.command.run(run('keepwarm', 'status'))).text).toMatch(/8h00m left/)
  })

  test('with always at 6h and a shorter window armed by hand, the question quotes the 6h the rewrite rolls to', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    world(on, [])
    const asked = answering(on, 'Send anyway ($4.01)')
    await $.session.start(session)
    await $.command.run(run('keepwarm', 'always 6h'))
    await $.turn.complete(turn())
    await clock.advance(3 * HOUR)
    await $.command.run(run('keepwarm', '2h'))
    expect((await $.prompt.submit(prompt('hi'))).drop).toBe(undefined)
    expect(asked[0]!.question).toMatch(/Keepwarm: if rewritten, up to 6h00m, /)
    await $.turn.complete(turn({ usage: usage({ cache_read_input_tokens: 0, cache_creation_input_tokens: 200502 }) }))
    expect((await $.command.run(run('keepwarm', 'status'))).text).toMatch(/6h00m left/)
  })

  for (const [name, answer, said] of [
    ['an HTTP 400', { isAnswered: false, reason: 'api-error', status: 400, error: 'invalid_request', usage: noTokens }, 'the API call failed (400)'],
    ['an interrupted ping', { isAnswered: false, reason: 'aborted', usage: noTokens }, 'the ping was interrupted'],
    ['an empty reply', { isAnswered: false, reason: 'empty-reply', usage: noTokens }, 'the ping returned no text'],
  ] as const) {
    test(`the question says errors, not repeated failures: ${name} stops pings at the first try`, async ($, on) => {
      const clock = mock.clock(on, { now: START })
      const w = world(on, [answer as ForkAnswer])
      const asked = answering(on, "Don't send")
      await $.session.start(session)
      await $.turn.complete(turn())
      await $.command.run(run('cache-tax', 'guard test'))
      await $.prompt.submit(prompt('hi'))
      expect(asked[0]!.question).toMatch(/\. Errors or the idle spending limit can stop pings; cache may go cold\./)
      expect(asked[0]!.question).not.toMatch(/repeated|retr/)
      await $.command.run(run('keepwarm', '3h'))
      await clock.advance(50 * MIN)
      expect(w.forks.length).toBe(1)
      expect(w.status.at(-1)).toBe(`keepwarm stopped: ${said}`)
    })
  }

  test('the question says pings stop on errors: a busy API is retried, and pings stop when the retries run out', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const busy = { isAnswered: false, reason: 'api-error', status: 429, error: 'rate_limit', usage: noTokens } as ForkAnswer
    const w = world(on, [busy, busy, busy, busy])
    const asked = answering(on, "Don't send")
    await $.session.start(session)
    await $.turn.complete(turn())
    await $.command.run(run('cache-tax', 'guard test'))
    await $.prompt.submit(prompt('hi'))
    expect(asked[0]!.question).toMatch(/\. Errors or the idle spending limit can stop pings; cache may go cold\./)
    expect(asked[0]!.question).not.toMatch(/can end it|window ends|a failed ping|will go cold|goes cold/)
    await $.command.run(run('keepwarm', '3h'))
    await clock.advance(50 * MIN)
    expect(w.status.at(-1)).toMatch(/^keepwarm 2h10m left · API busy, ping retry 1 of 3/)
    await clock.advance(7 * MIN)
    expect(w.status.at(-1)).toBe('keepwarm stopped: the API call failed (429) after 3 retries')
  })

  test('the default question stays short', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    world(on, [])
    const asked = answering(on, "Don't send")
    await $.session.start(session)
    await $.turn.complete(turn())
    await clock.advance(3 * HOUR)
    await $.prompt.submit(prompt('hi'))
    expect(asked[0]!.question.length).toBeLessThan(260)
    expect(asked[0]!.question.split(/\s+/).length).toBeLessThan(45)
  })

  test('the guard reason is a line of its own between the cost and the consequence, and the refusal gives the same reason', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    world(on, [])
    const asked = answering(on, null)
    await $.session.start(session)
    await $.command.run(run('cache-tax', 'guard limits $2'))
    await $.turn.complete(turn())
    await clock.advance(3 * HOUR)
    const r = await $.prompt.submit(prompt('hi'))
    const lines = asked[0]!.question.split('\n')
    expectQuestion(asked[0]!.question)
    expect(lines.length).toBe(4)
    expect(lines[1]).toBe('Asking because the rewrite reaches your $2.00 ceiling.')
    expect(lines[2]).toMatch(/^Keepwarm: if rewritten, /)
    expect(r.drop).toContain(lines[1]!)
  })

  test('with no price the question gives the token bound and no dollar figure', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    world(on, [], { model: 'some-future-model' })
    const asked = answering(on, "Don't send")
    await $.session.start(session)
    await $.turn.complete(turn({ usage: usage({ model: 'some-future-model' }) }))
    await clock.advance(3 * HOUR)
    await $.prompt.submit(prompt('hi'))
    const q = asked[0]!.question
    expectQuestion(q)
    expect(q).toMatch(/Rewrite: up to 200,502 tokens; price unavailable, so no estimate\./)
    expect(q).not.toMatch(/\$|no price row/)
    expect(asked[0]!.options).toEqual(['Send anyway', "Don't send"])
  })

  test('with nothing cached the question keeps both prices and claims no saving', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    world(on, [], { live: { tokens: 200000 }, promptCache: { isWarm: false, ttl: '1h' } })
    const asked = answering(on, "Don't send")
    await $.session.start(session)
    await $.turn.complete(turn())
    await clock.advance(3 * MIN)
    await $.prompt.submit(prompt('hi'))
    const q = asked[0]!.question
    expectQuestion(q)
    expect(q).toMatch(/about \$2\.00.*up to \$4\.00/)
    expect(q).not.toMatch(/went cold|is armed for/)
  })

  test('the test question is the cold question with a different opening and no guard reason', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    world(on, [])
    const asked = answering(on, "Don't send")
    await $.session.start(session)
    await $.turn.complete(turn())
    await $.command.run(run('cache-tax', 'guard test'))
    await $.prompt.submit(prompt('one'))
    await clock.advance(3 * HOUR)
    await $.prompt.submit(prompt('two'))
    expect(asked.length).toBe(2)
    const [test, cold] = asked.map(a => a.question.split('\n'))
    expectQuestion(asked[0]!.question)
    expect(test![0]).toMatch(/^cache-tax test: As if cold\. Rewrite: /)
    expect(cold![0]).toMatch(/^cache-tax: Cold for 2h00m\. Rewrite: /)
    expect(test![0]!.replace(/^.*? Rewrite: /, '')).toBe(cold![0]!.replace(/^.*? Rewrite: /, ''))
    expect(test!.slice(1)).toEqual(cold!.slice(1))
    expect(test!.at(-1)).toBe(cold!.at(-1)!)
    expect(asked[0]!.options).toEqual(asked[1]!.options)
  })

  test("Don't send is asked about again each time; a dismissal is refused once and its one resend is not asked about", async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const w = world(on, [])
    let answer: string | null = "Don't send"
    const asked: string[] = []
    on('tool.call', { tool: 'AskUserQuestion' }, ($, e) => {
      const q = e.questions[0]!
      asked.push(q.question)
      return answer === null ? { deny: 'dismissed' } : { result: { questions: e.questions, answers: { [q.question]: answer } } }
    })
    await $.session.start(session)
    await $.turn.complete(turn())
    await clock.advance(3 * HOUR)
    const declined = [await $.prompt.submit(prompt('hi')), await $.prompt.submit(prompt('hi'))]
    for (const r of declined) expect(r.drop).toMatch(/^cache-tax: not sent, nothing paid \(\$4\.01 saved\)\. Send it again to be asked again/)
    expect(asked.length).toBe(2)
    answer = null
    const dismissed = await $.prompt.submit(prompt('hi'))
    expect(dismissed.drop).toMatch(/Send it again to pay it/)
    expect(dismissed.drop).not.toMatch(/nothing paid/)
    expect(asked.length).toBe(3)
    expect(asked[2]).toBe(asked[0]!)
    expect(w.entered).toEqual([])
    expect((await $.prompt.submit(prompt('hi'))).drop).toBe(undefined)
    expect(w.entered).toEqual(['hi'])
    expect(asked.length).toBe(3)
  })
})

describe('keepwarm until a time', () => {
  // Local time, as a person types it, so these hold in any time zone.
  const at = (day: number, hour: number, minute = 0) => new Date(2026, 11, day, hour, minute).getTime()
  const NOW = at(22, 13, 48)

  test('parses a time, and a date with a time, and nothing else', () => {
    expect(parseClockTime('19:00')).toEqual({ day: null, hour: 19, minute: 0 })
    expect(parseClockTime('7:05')).toEqual({ day: null, hour: 7, minute: 5 })
    expect(parseClockTime('2026-12-23 08:30')).toEqual({ day: [2026, 12, 23], hour: 8, minute: 30 })
    expect(parseClockTime('2026-12-23T08:30')).toEqual({ day: [2026, 12, 23], hour: 8, minute: 30 })
    for (const text of ['24:00', '19:60', '19', '19:0', '2026-02-30 10:00', '2026-13-01 10:00', '2026-12-23', '23-12-2026 08:30', '6h']) expect(parseClockTime(text)).toBe(null)
  })

  test('a bare time is its next occurrence, over a month end too', () => {
    const time = parseClockTime('09:00')!
    expect(clockTimeAt(time, at(22, 8, 59))).toBe(at(22, 9))
    expect(clockTimeAt(time, at(22, 9))).toBe(at(23, 9))
    expect(clockTimeAt(time, at(31, 10))).toBe(new Date(2027, 0, 1, 9).getTime())
    expect(fmtClockTime(at(22, 19), NOW)).toBe('19:00')
    expect(fmtClockTime(at(23, 9), NOW)).toBe('2026-12-23 09:00')
  })

  for (const [args, deadline, reply] of [
    ['19:00', at(22, 19), /^keepwarm on until 19:00 \(5h12m\), a ping 50m after/],
    ['09:15', at(23, 9, 15), /^keepwarm on until 2026-12-23 09:15 \(19h27m\), a ping 50m after/],
    ['2026-12-24 08:30', at(24, 8, 30), /^keepwarm on until 2026-12-24 08:30 \(42h42m\), a ping 50m after/],
    ['2026-12-22T19:00 every 10m', at(22, 19), /^keepwarm on until 19:00 \(5h12m\), a ping 10m after/],
  ] as const) {
    test(`/keepwarm ${args} arms at once until that moment`, async ($, on) => {
      mock.clock(on, { now: NOW })
      const store = new Map<string, unknown>()
      world(on, [], { store })
      await $.session.start(session)
      await $.turn.complete(turn())
      expect((await $.command.run(run('keepwarm', args))).text).toMatch(reply)
      expect(store.get('deadline:S1')).toBe(deadline)
      expect(store.get('every:S1')).toBe(args.endsWith('every 10m') ? 10 * MIN : undefined)
    })
  }

  for (const [args, reply] of [
    ['2026-12-22 13:00', '13:00 has already passed; keepwarm is unchanged'],
    ['2026-12-21 13:00', '2026-12-21 13:00 has already passed; keepwarm is unchanged'],
    ['2027-01-20 08:00', '2027-01-20 08:00 is 28d 18h away, and keepwarm takes at most 168h; keepwarm is unchanged'],
    ['19:00 off', 'keepwarm takes a window from 1m to 168h, such as 6h, 90m or 2h30m, a time such as 19:00 or 2026-12-23 08:30, or always, off, or status; keepwarm is unchanged'],
    ['always 19:00', 'always takes one window from 1h to 168h, such as always 24h'],
  ] as const) {
    test(`/keepwarm ${args} is refused and leaves the window alone`, async ($, on) => {
      mock.clock(on, { now: NOW })
      const store = new Map<string, unknown>()
      world(on, [], { store })
      await $.session.start(session)
      await $.command.run(run('keepwarm', '2h30m'))
      expect((await $.command.run(run('keepwarm', args))).text).toBe(reply)
      expect(store.get('deadline:S1')).toBe(NOW + 150 * MIN)
    })
  }

  test('a time less than a minute away is refused, not taken as tomorrow', async ($, on) => {
    mock.clock(on, { now: at(22, 19) - 20 * 1000 })
    const store = new Map<string, unknown>()
    world(on, [], { store })
    await $.session.start(session)
    expect((await $.command.run(run('keepwarm', '19:00'))).text).toBe('19:00 is less than a minute away; keepwarm is unchanged')
    expect(store.has('deadline:S1')).toBe(false)
  })

  // The clock read that checks a time is held open while another command runs.
  for (const [later, held, deadline] of [
    ['off', 'keepwarm was superseded by a newer command or conversation', undefined],
    ['20:00', 'keepwarm was superseded by a newer command or conversation', at(22, 20)],
    ['2026-12-21 10:00', /^keepwarm on until 19:00/, at(22, 19)],
  ] as const) {
    test(`/keepwarm ${later} typed while 19:00 reads the clock`, async ($, on) => {
      let hold = false
      let release = () => {}
      let reading = () => {}
      const holding = new Promise<void>(done => { reading = done })
      on('clock.now', async () => {
        if (hold) {
          hold = false
          await new Promise<void>(done => { release = done; reading() })
        }
        return { value: NOW }
      })
      on('clock.after', () => new Promise<{ value: void }>(() => {}))
      on('clock.every', () => new Promise<{ value: void }>(() => {}))
      const store = new Map<string, unknown>()
      world(on, [], { store })
      await $.session.start(session)
      hold = true
      const first = $.command.run(run('keepwarm', '19:00'))
      await holding
      await $.command.run(run('keepwarm', later))
      release()
      const text = (await first).text
      if (typeof held === 'string') expect(text).toBe(held)
      else expect(text).toMatch(held)
      expect(store.get('deadline:S1')).toBe(deadline)
    })
  }

  for (const [what, seat] of [
    ['a /keepwarm status', ($: Engine) => $.command.run(run('keepwarm', 'status'))],
    ['the session start', ($: Engine) => $.classic.SessionStart({ source: 'clear', session_id: 'S2' })],
  ] as const) {
    test(`a time typed while a /clear is under way is armed when ${what} names the session during its clock read`, async ($, on) => {
      let hold = false
      let release = () => {}
      let reading = () => {}
      const holding = new Promise<void>(done => { reading = done })
      on('clock.now', async () => {
        if (hold) {
          hold = false
          await new Promise<void>(done => { release = done; reading() })
        }
        return { value: NOW }
      })
      on('clock.after', () => new Promise<{ value: void }>(() => {}))
      on('clock.every', () => new Promise<{ value: void }>(() => {}))
      const store = new Map<string, unknown>()
      let sid = 'S1'
      world(on, [], { store, sid: () => sid })
      await $.session.start(session)
      await $.session.end({ reason: 'clear', sessionId: 'S1', resume: { id: 'S1' } })
      sid = 'S2'
      hold = true
      const first = $.command.run(run('keepwarm', '19:00'))
      await holding
      await seat($)
      release()
      expect((await first).text).toMatch(/^keepwarm on until 19:00 \(5h12m\)/)
      expect(store.get('deadline:S2')).toBe(at(22, 19))
      expect(store.has('deadline:S1')).toBe(false)
    })
  }

  test('a turn that renews always while a later time sets its timer leaves the time named in the reply', async ($, on) => {
    // Read 4 is taken as the timer is set. 22:00 is past always's six hours, so the turn keeps that end.
    let reads = 0
    let release = () => {}
    let reading = () => {}
    const holding = new Promise<void>(done => { reading = done })
    on('clock.now', async () => {
      if (++reads === 4) await new Promise<void>(done => { release = done; reading() })
      return { value: NOW }
    })
    on('clock.after', () => new Promise<{ value: void }>(() => {}))
    on('clock.every', () => new Promise<{ value: void }>(() => {}))
    const store = new Map<string, unknown>([['always', true]])
    world(on, [], { store })
    await $.session.start(session)
    reads = 0
    const first = $.command.run(run('keepwarm', '22:00'))
    await holding
    await $.turn.complete(turn())
    release()
    expect((await first).text).toMatch(/^keepwarm on until 22:00 \(8h12m\)/)
    expect(store.get('deadline:S1')).toBe(at(22, 22))
  })

  test('an off while a time sets its timer leaves it off, and the time says it was overtaken', async ($, on) => {
    // Reads 1 to 3 check the time; read 4 is taken as the timer is set, after the window is stored.
    let reads = 0
    let release = () => {}
    let reading = () => {}
    const holding = new Promise<void>(done => { reading = done })
    on('clock.now', async () => {
      if (++reads === 4) await new Promise<void>(done => { release = done; reading() })
      return { value: NOW }
    })
    on('clock.after', () => new Promise<{ value: void }>(() => {}))
    on('clock.every', () => new Promise<{ value: void }>(() => {}))
    const store = new Map<string, unknown>()
    world(on, [], { store })
    await $.session.start(session)
    reads = 0
    const first = $.command.run(run('keepwarm', '19:00'))
    await holding
    expect(store.get('deadline:S1')).toBe(at(22, 19))
    expect((await $.command.run(run('keepwarm', 'off'))).text).toBe('keepwarm is off')
    release()
    expect((await first).text).toBe('keepwarm was superseded by a newer command or conversation')
    expect(store.has('deadline:S1')).toBe(false)
    expect((await $.command.run(run('keepwarm', 'status'))).text).toBe('keepwarm is off')
  })

  test('a /clear and a resume of the same session while a time reads the clock leave it unarmed', async ($, on) => {
    let hold = false
    let release = () => {}
    let reading = () => {}
    const holding = new Promise<void>(done => { reading = done })
    on('clock.now', async () => {
      if (hold) {
        hold = false
        await new Promise<void>(done => { release = done; reading() })
      }
      return { value: NOW }
    })
    on('clock.after', () => new Promise<{ value: void }>(() => {}))
    on('clock.every', () => new Promise<{ value: void }>(() => {}))
    const store = new Map<string, unknown>()
    let sid = 'S1'
    world(on, [], { store, sid: () => sid })
    await $.session.start(session)
    hold = true
    const first = $.command.run(run('keepwarm', '19:00'))
    await holding
    await $.session.end({ reason: 'clear', sessionId: 'S1', resume: { id: 'S1' } })
    sid = 'S2'
    await $.classic.SessionStart({ source: 'clear', session_id: 'S2' })
    await $.session.end({ reason: 'resume', sessionId: 'S2', resume: { id: 'S2' } })
    sid = 'S1'
    await $.classic.SessionStart({ source: 'resume', session_id: 'S1' })
    release()
    expect((await first).text).toBe('keepwarm was superseded by a newer command or conversation')
    expect(store.has('deadline:S1')).toBe(false)
    expect((await $.command.run(run('keepwarm', 'status'))).text).toBe('keepwarm is off')
  })

  // The clock moves on between two of the command's own reads, as when a laptop wakes.
  for (const read of [1, 2]) {
    const jumping = (on: On, from: number, to: number) => {
      let now = from
      let reads: number | null = null
      on('clock.now', () => {
        const value = now
        if (reads !== null && ++reads === read) now = to
        return { value }
      })
      on('clock.after', () => new Promise<{ value: void }>(() => {}))
      on('clock.every', () => new Promise<{ value: void }>(() => {}))
      return () => { reads = 0 }
    }

    test(`a clock that jumps a minute after read ${read} of the command still stores the time typed`, async ($, on) => {
      const start = jumping(on, NOW, NOW + MIN)
      const store = new Map<string, unknown>()
      world(on, [], { store })
      await $.session.start(session)
      start()
      expect((await $.command.run(run('keepwarm', '19:00'))).text).toMatch(/^keepwarm on until 19:00 \(5h11m\)/)
      expect(store.get('deadline:S1')).toBe(at(22, 19))
    })

    for (const [what, to, reply] of [
      ['past the time', at(22, 19) + 5000, '19:00 has already passed; keepwarm is unchanged'],
      ['to under a minute before it', at(22, 19) - 5000, '19:00 is less than a minute away; keepwarm is unchanged'],
    ] as const) {
      test(`a clock that jumps ${what} after read ${read} of the command leaves the open window alone`, async ($, on) => {
        const start = jumping(on, at(22, 18), to)
        const store = new Map<string, unknown>()
        world(on, [], { store })
        await $.session.start(session)
        await $.command.run(run('keepwarm', '2h30m every 10m'))
        start()
        expect((await $.command.run(run('keepwarm', '19:00'))).text).toBe(reply)
        expect(store.get('deadline:S1')).toBe(at(22, 20, 30))
        expect(store.get('every:S1')).toBe(10 * MIN)
        expect((await $.command.run(run('keepwarm', 'status'))).text).toMatch(/1h(29|30)m left/)
      })
    }
  }

  // A time refused at its last check has overtaken nothing. The clock crosses the one-minute line after the first read
  // of the command, while something older is held open.
  const crossing = (on: On) => {
    const state = { now: at(22, 18, 59) - 100, reads: null as number | null, hold: false, release: () => {} }
    let reading = () => {}
    const holding = new Promise<void>(done => { reading = done })
    const wait = async () => {
      if (!state.hold) return
      state.hold = false
      await new Promise<void>(done => { state.release = done; reading() })
    }
    on('clock.after', () => new Promise<{ value: void }>(() => {}))
    on('clock.every', () => new Promise<{ value: void }>(() => {}))
    const read = () => {
      const value = state.now
      if (state.reads !== null && ++state.reads === 1) state.now += 200
      return { value }
    }
    return { state, holding, wait, read }
  }
  const TOO_CLOSE = '19:00 is less than a minute away; keepwarm is unchanged'

  test('an off waiting on the clock is not superseded by a time refused at its last check', async ($, on) => {
    const { state, holding, wait, read } = crossing(on)
    on('clock.now', async () => { await wait(); return read() })
    const store = new Map<string, unknown>()
    world(on, [], { store })
    await $.session.start(session)
    await $.command.run(run('keepwarm', 'always'))
    expect(store.has('deadline:S1')).toBe(true)
    state.hold = true
    const off = $.command.run(run('keepwarm', 'off'))
    await holding
    state.reads = 0
    expect((await $.command.run(run('keepwarm', '19:00'))).text).toBe(TOO_CLOSE)
    expect(state.reads).toBeGreaterThan(1)
    state.release()
    expect((await off).text).toBe('keepwarm is off, and always is off for every session from its next turn')
    expect(store.has('always')).toBe(false)
    expect(store.has('deadline:S1')).toBe(false)
    expect((await $.command.run(run('keepwarm', 'status'))).text).toBe('keepwarm is off')
  })

  test('a paid cold write waiting on its usage read still opens its window after a time refused at its last check', async ($, on) => {
    const { state, holding, wait, read } = crossing(on)
    on('clock.now', read)
    const store = new Map<string, unknown>()
    const w = world(on, [], { store, usageGate: wait })
    await $.session.start(session)
    await $.turn.complete(turn())
    state.hold = true
    const paid = $.turn.complete(turn({ usage: usage({ cache_read_input_tokens: 0, cache_creation_input_tokens: 200000 }) }))
    await holding
    state.reads = 0
    expect((await $.command.run(run('keepwarm', '19:00'))).text).toBe(TOO_CLOSE)
    expect(state.reads).toBeGreaterThan(1)
    expect(store.has('deadline:S1')).toBe(false)
    state.release()
    await paid
    expect(w.logs.at(-1)).toMatch(/^cold write of 200k tokens paid .* Keepwarm armed for up to 3h00m/)
    expect(store.get('deadline:S1')).toBe(state.now + 3 * HOUR)
  })

  test('an older time accepted while a newer one reads the clock does not supersede it', async ($, on) => {
    // The older time waits at its first read and the newer one at its second, so the older is accepted in between.
    const gates: Array<() => void> = []
    let held: number[] = []
    let reads = 0
    let waiting = () => {}
    on('clock.now', async () => {
      if (held.includes(++reads)) await new Promise<void>(done => { gates.push(done); waiting() })
      return { value: NOW }
    })
    on('clock.after', () => new Promise<{ value: void }>(() => {}))
    on('clock.every', () => new Promise<{ value: void }>(() => {}))
    const store = new Map<string, unknown>()
    world(on, [], { store })
    await $.session.start(session)
    reads = 0
    held = [1, 3]
    const atGate = () => new Promise<void>(done => { waiting = done })
    let gate = atGate()
    const older = $.command.run(run('keepwarm', '19:00'))
    await gate
    gate = atGate()
    const newer = $.command.run(run('keepwarm', '20:00'))
    await gate
    gates[0]!()
    expect((await older).text).toMatch(/^keepwarm on until 19:00/)
    expect(store.get('deadline:S1')).toBe(at(22, 19))
    gates[1]!()
    expect((await newer).text).toMatch(/^keepwarm on until 20:00/)
    expect(store.get('deadline:S1')).toBe(at(22, 20))
  })

  // The times this machine's time zone skips and repeats in 2027. A zone without daylight saving has neither, and these
  // then check nothing. `claude plugin test` keeps the machine's own zone whatever TZ says, so to run them under another
  // zone, change the machine's. Steps of 15 minutes, since not every zone changes its clocks on a whole hour of UTC.
  const STEP = 15 * MIN
  const shifts = Array.from({ length: 365 * 24 * 4 }, (_, i) => new Date(2027, 0, 1).getTime() + i * STEP)
    .map(t => ({ t, by: new Date(t - STEP).getTimezoneOffset() - new Date(t).getTimezoneOffset() }))
  const forward = shifts.find(shift => shift.by > 0)
  const back = shifts.find(shift => shift.by < 0)
  // Halfway through what is skipped: 02:30 in New York and Amsterdam, 02:15 on Lord Howe Island. Counted back from what
  // the clocks show right after the change, in UTC fields, since the time itself does not exist here.
  const skippedOn = ({ t, by }: { t: number; by: number }) => {
    const d = new Date(t)
    const wall = new Date(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate(), d.getHours(), d.getMinutes()) - by / 2 * MIN)
    return { day: [wall.getUTCFullYear(), wall.getUTCMonth() + 1, wall.getUTCDate()] as [number, number, number], hour: wall.getUTCHours(), minute: wall.getUTCMinutes() }
  }

  test('a time the clocks skip is no time at all, and once past it the bare time is tomorrow\'s', () => {
    if (forward === undefined) return
    const time = skippedOn(forward)
    expect(clockTimeAt(time, forward.t - 5 * HOUR)).toBe(null)
    expect(clockTimeAt({ ...time, day: null }, forward.t - HOUR)).toBe(null)
    expect(clockTimeAt({ ...time, day: null }, forward.t + 10 * MIN)).toBe(new Date(time.day[0], time.day[1] - 1, time.day[2] + 1, time.hour, time.minute).getTime())
  })

  test('/keepwarm refuses a time the clocks skip and leaves the window alone', async ($, on) => {
    if (forward === undefined) return
    const { hour, minute } = skippedOn(forward)
    const typed = `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`
    mock.clock(on, { now: forward.t - HOUR })
    const store = new Map<string, unknown>()
    world(on, [], { store })
    await $.session.start(session)
    await $.command.run(run('keepwarm', '2h30m'))
    expect((await $.command.run(run('keepwarm', typed))).text).toBe(`the clocks skip ${typed} when they go forward; keepwarm is unchanged`)
    expect(store.get('deadline:S1')).toBe(forward.t + 90 * MIN)
  })

  test('a time the clocks repeat is taken at its next pass, whether they go back an hour or 30 minutes', () => {
    if (back === undefined) return
    // Halfway through what is repeated: 01:30 in New York, 01:45 on Lord Howe Island.
    const half = -back.by / 2 * MIN
    const middle = new Date(back.t + half)
    const time = { day: null, hour: middle.getHours(), minute: middle.getMinutes() }
    expect(clockTimeAt(time, back.t - HOUR)).toBe(back.t - half)
    expect(clockTimeAt(time, back.t)).toBe(back.t + half)
  })
})

describe('a cold session opened again', () => {
  const cold = { session_id: 'S1', source: 'resume' as const, model: 'claude-fable-5-1', seconds_since_last_response: 7200, context_tokens: 200000, prompt_cache_likely_expired: true, estimated_cache_write_usd: 4 }
  const NOTICE = 'the next message re-writes 200k tokens, about $4.00 · /clear starts without them'
  const settle = () => new Promise<void>(r => { (globalThis as unknown as { setTimeout(fn: () => void, ms: number): unknown }).setTimeout(r, 20) })
  const request = async ($: Engine, agentId?: string) => {
    for await (const c of $.turn.step({ turnId: 'first', index: 0, model: 'claude-fable-5-1', messageCount: 3, agentId })) void c
  }

  for (const surface of ['terminal', 'desktop'] as const) {
    test(`${surface}: the price is in the row, with keepwarm off, and never in the transcript`, async ($, on) => {
      mock.clock(on, { now: START + 3 * HOUR })
      const w = world(on, [], { live: { tokens: 200000 } })
      await $.session.start({ ...session, surface })
      await $.classic.SessionStart(cold)
      const ui = await $.ui.mount({ plugin: 'cache-tax', surface, component: 'AbovePrompt', props: bandProps })
      expect((await ui.find({ type: 'Text', text: 'cache-tax' }))?.text).toBe(` cache-tax · cold · ${NOTICE}`)
      expect(w.logs).toEqual([])
      expect(w.status.at(-1)).toBe(undefined)
    })
  }

  test('the resume event ahead of the session start leaves the price in the row', async ($, on) => {
    mock.clock(on, { now: START + 3 * HOUR })
    const w = world(on, [], { live: { tokens: 200000 } })
    await $.classic.SessionStart(cold)
    await $.session.start({ ...session, surface: 'terminal' })
    const ui = await $.ui.mount({ plugin: 'cache-tax', surface: 'terminal', component: 'AbovePrompt', props: bandProps })
    expect((await ui.find({ type: 'Text', text: 'cache-tax' }))?.text).toBe(` cache-tax · cold · ${NOTICE}`)
    expect(w.logs).toEqual([])
  })

  test('a desktop app that attaches after the resume takes the price from the status entry into its row', async ($, on) => {
    mock.clock(on, { now: START + 3 * HOUR })
    const w = world(on, [], { live: { tokens: 200000 } })
    await $.session.start({ ...session, isInteractive: false })
    await $.classic.SessionStart(cold)
    expect(w.status.at(-1)).toBe(NOTICE)
    await $.session.attach({ surface: 'desktop', clientId: 'desktop:default' })
    expect(w.status.at(-1)).toBe(undefined)
    const ui = await $.ui.mount({ plugin: 'cache-tax', surface: 'desktop', component: 'AbovePrompt', props: bandProps })
    expect((await ui.find({ type: 'Text', text: 'cache-tax' }))?.text).toBe(` cache-tax · cold · ${NOTICE}`)
  })

  test('Display status names the mod and the state beside the price', { options: { display: 'status' } }, async ($, on) => {
    mock.clock(on, { now: START + 3 * HOUR })
    const w = world(on, [], { live: { tokens: 200000 } })
    await $.session.start({ ...session, surface: 'terminal' })
    await $.classic.SessionStart(cold)
    expect(w.status.at(-1)).toBe(`cache-tax · cold · ${NOTICE}`)
  })

  test('it stays through commands, a refused message and a subagent, and goes when a main request starts', async ($, on) => {
    mock.clock(on, { now: START + 3 * HOUR })
    const w = world(on, [], { live: { tokens: 200000 } })
    await $.session.start(session)
    await $.classic.SessionStart(cold)
    await $.command.run(run('cache-tax', ''))
    await $.command.run(run('keepwarm', 'status'))
    expect((await $.prompt.submit(prompt('hi'))).drop).toMatch(/went cold/)
    await request($, 'worker')
    expect(w.status.at(-1)).toBe(NOTICE)
    expect((await $.prompt.submit(prompt('hi'))).drop).toBe(undefined)
    expect(w.status.at(-1)).toBe(NOTICE)
    await request($)
    expect(w.status.at(-1)).toBe(undefined)
  })

  test('guard warn has the price on screen before the send', async ($, on) => {
    mock.clock(on, { now: START + 3 * HOUR })
    const w = world(on, [], { store: new Map<string, unknown>([['guard', 'warn']]), live: { tokens: 200000 } })
    await $.session.start(session)
    await $.classic.SessionStart(cold)
    expect(w.status.at(-1)).toBe(NOTICE)
    expect(w.logs).toEqual([])
    await $.prompt.submit(prompt('hi'))
    expect(w.logs.length).toBe(1)
  })

  test('with a window open the row carries one price, the one the resume named', async ($, on) => {
    mock.clock(on, { now: START + 3 * HOUR })
    const w = world(on, [], { store: new Map<string, unknown>([['deadline:S1', START + 5 * HOUR]]), live: { tokens: 200000 } })
    await $.session.start(session)
    await $.classic.SessionStart({ ...cold, estimated_cache_write_usd: 1.23 })
    expect(w.status.at(-1)).toBe('keepwarm paused · cold now, no pings until the next turn · window ends in 2h00m · the next message re-writes 200k tokens, about $1.23 · /clear starts without them')
  })

  for (const [name, change] of [
    ['a /clear', async ($: Engine, move: (id: string) => void) => {
      await $.session.end({ reason: 'clear', sessionId: 'S1', resume: { id: 'S1' } })
      move('S2')
      await $.classic.SessionStart({ session_id: 'S2', source: 'clear' })
    }],
    ['a move to a warm conversation', async ($: Engine, move: (id: string) => void) => {
      await $.session.end({ reason: 'resume', sessionId: 'S1', resume: { id: 'S1' } })
      move('S2')
      await $.classic.SessionStart({ ...cold, session_id: 'S2', seconds_since_last_response: 60, prompt_cache_likely_expired: false })
    }],
    ['a compaction', async ($: Engine) => {
      await $.session.compact({ trigger: 'manual', messages: [{ role: 'user', text: 'summary', toolUses: [] }] })
    }],
  ] as const) {
    test(`${name} takes it off`, async ($, on) => {
      mock.clock(on, { now: START + 3 * HOUR })
      let sid = 'S1'
      const w = world(on, [], { sid: () => sid, live: { tokens: 200000 } })
      await $.session.start(session)
      await $.classic.SessionStart(cold)
      expect(w.status.at(-1)).toBe(NOTICE)
      await change($, id => { sid = id })
      expect(w.status.at(-1)).toBe(undefined)
    })
  }

  test('a turn that raised no step takes it off as it ends', async ($, on) => {
    mock.clock(on, { now: START + 3 * HOUR })
    const w = world(on, [], { live: { tokens: 200000 } })
    await $.session.start(session)
    await $.classic.SessionStart(cold)
    await $.turn.complete(turn())
    expect(w.status.filter(Boolean)).toEqual([NOTICE])
    expect(w.status.at(-1)).toBe(undefined)
  })

  test('an ended conversation takes its price along at once, with a slow store and nothing heard of the next', async ($, on) => {
    mock.clock(on, { now: START + 3 * HOUR })
    const entered = latch(), release = latch()
    const w = world(on, [], { store: new Map<string, unknown>(), live: { tokens: 200000 }, storeGate: async op => {
      if (op === 'delete') { entered.open(); await release.wait }
    } })
    await $.session.start(session)
    await $.classic.SessionStart(cold)
    expect(w.status.at(-1)).toBe(NOTICE)
    const ending = $.session.end({ reason: 'resume', sessionId: 'S1', resume: { id: 'S1' } })
    await entered.wait
    await settle()
    expect(w.status.at(-1)).toBe(undefined)
    release.open()
    await ending
  })

  test('a /keepwarm off while the saved ping is read leaves the price on screen', async ($, on) => {
    mock.clock(on, { now: START + 3 * HOUR })
    const entered = latch(), release = latch()
    const store = new Map<string, unknown>([['warm:S1', { at: START }], ['deadline:S1', START + 5 * HOUR]])
    const w = world(on, [], { store, live: { tokens: 200000 }, storeGate: async (op, key) => {
      if (op === 'get' && key === 'warm:S1') { entered.open(); await release.wait }
    } })
    await $.session.start(session)
    const resuming = $.classic.SessionStart(cold)
    await entered.wait
    await $.command.run(run('keepwarm', 'off'))
    release.open()
    await resuming
    expect(w.status.at(-1)).toBe(NOTICE)
  })

  const switched = (to_model: string, estimated_cache_write_usd: number, session_id = 'S1') => ({
    session_id, from_model: 'claude-fable-5-1', to_model, requested_model: to_model, source: 'command' as const, context_tokens: 200000,
    prompt_cache_warm: false, cache_ttl: '5m' as const, estimated_cache_write_usd, pricing: 'catalog' as const,
  })

  test('a model switch brings the price the guard then asks about, and n/a for a model with no row', async ($, on) => {
    mock.clock(on, { now: START + 3 * HOUR })
    let model = 'claude-fable-5-1'
    on('classic.PostModelSwitch', () => ({}))
    const w = world(on, [], { model: () => model, live: { tokens: 200000 } })
    await $.session.start(session)
    await $.classic.PostModelSwitch(switched('claude-sonnet-5-6', 0.8))
    expect(w.status.filter(Boolean)).toEqual([])
    await $.classic.SessionStart(cold)
    model = 'claude-opus-9'
    await $.classic.PostModelSwitch(switched(model, 2))
    expect(w.status.at(-1)).toBe('the next message re-writes 200k tokens, price n/a · /clear starts without them')
    await $.classic.PostModelSwitch(switched('claude-haiku-5-5', 0.1, 'S9'))
    expect(w.status.at(-1)).toContain('price n/a')
    model = 'claude-sonnet-5-6'
    // Claude Code's figure is for five minutes here; the clock in force, and so the question, says an hour.
    await $.classic.PostModelSwitch(switched(model, 0.5))
    expect(w.status.at(-1)).toBe('the next message re-writes 200k tokens, about $0.80 · /clear starts without them')
    expect((await $.prompt.submit(prompt('hi'))).drop).toMatch(/= \$0\.80/)
  })

  test('a switch to a model the Prices option sets is quoted at that row', { options: { prices: '{"sonnet-5-6": [0.1, 2, 10]}' } }, async ($, on) => {
    mock.clock(on, { now: START + 3 * HOUR })
    on('classic.PostModelSwitch', () => ({}))
    const w = world(on, [], { live: { tokens: 200000 } })
    await $.session.start(session)
    await $.classic.SessionStart(cold)
    await $.classic.PostModelSwitch(switched('claude-sonnet-5-6', 0.8))
    expect(w.status.at(-1)).toBe('the next message re-writes 200k tokens, about $0.40 · /clear starts without them')
  })

  test('a model switch while the saved ping is read cannot let the send pass as warm', async ($, on) => {
    mock.clock(on, { now: START + 62 * MIN })
    on('classic.PostModelSwitch', () => ({}))
    const entered = latch(), release = latch()
    let model = 'claude-fable-5-1', gated = false
    const receipt = { at: START + 50 * MIN, responseAt: START, model, build: '1.2.3@test' }
    const w = world(on, [], { version: { version: '1.2.3', builtAt: 'test' }, model: () => model, live: { tokens: 200000 },
      store: new Map<string, unknown>([['warm:S1', receipt], ['deadline:S1', START + 5 * HOUR]]),
      storeGate: async (op, key) => { if (gated && op === 'get' && key === 'deadline:S1') { entered.open(); await release.wait } } })
    await $.session.start(session)
    gated = true
    const resuming = $.classic.SessionStart({ ...cold, seconds_since_last_response: 62 * 60 })
    await entered.wait
    // The old model's name is back by now; only the deadline is still being read.
    await settle()
    model = 'claude-sonnet-5-6'
    await $.classic.PostModelSwitch(switched(model, 0.8))
    release.open()
    await resuming
    expect((await $.prompt.submit(prompt('hi'))).drop).toMatch(/went cold/)
    expect(w.entered).toEqual([])
  })

  test('the tokens and the price stay a pair when the session start reads another count', async ($, on) => {
    mock.clock(on, { now: START + 3 * HOUR })
    const w = world(on, [], { live: { tokens: 100000 } })
    await $.classic.SessionStart(cold)
    await $.session.start(session)
    expect(w.status.at(-1)).toBe(NOTICE)
  })

  test('ending a conversation with a window open leaves no display timer running', async ($, on) => {
    const clock = mock.clock(on, { now: START + 3 * HOUR })
    const entered = latch(), release = latch()
    let gated = false
    const w = world(on, [], { store: new Map<string, unknown>([['deadline:S1', START + 5 * HOUR]]), live: { tokens: 200000 }, storeGate: async op => {
      if (gated && op === 'delete') { entered.open(); await release.wait }
    } })
    await $.session.start(session)
    await $.classic.SessionStart(cold)
    gated = true
    const ending = $.session.end({ reason: 'resume', sessionId: 'S1', resume: { id: 'S1' } })
    await entered.wait
    await settle()
    expect(w.status.at(-1)).not.toContain('re-writes')
    const painted = w.status.length
    await clock.advance(5 * MIN)
    expect(w.status.length).toBe(painted)
    release.open()
    await ending
  })

  test('a compaction while a resend clears its stored refusal prints no price for it', async ($, on) => {
    mock.clock(on, { now: 10 * HOUR })
    const entered = latch(), release = latch()
    const w = world(on, [], { store: new Map<string, unknown>([['acked:S1', 8 * HOUR]]), live: { tokens: 200000 }, storeGate: async (op, key) => {
      if (op === 'delete' && key === 'acked:S1') { entered.open(); await release.wait }
    } })
    await $.session.start({ ...session, isInteractive: false })
    await $.classic.SessionStart(cold)
    const send = $.prompt.submit(prompt('hi'))
    await entered.wait
    await $.session.compact({ trigger: 'manual', messages: [{ role: 'user', text: 'summary', toolUses: [] }] })
    release.open()
    expect((await send).drop).toBe(undefined)
    expect(w.logs).toEqual([])
  })

  test('nothing is shown for a small context, a warm resume or a fresh start', async ($, on) => {
    mock.clock(on, { now: START + 3 * HOUR })
    const w = world(on, [], { live: { tokens: 20000 } })
    await $.session.start(session)
    for (const fields of [{ ...cold, context_tokens: 20000 }, { ...cold, prompt_cache_likely_expired: false }, { session_id: 'S1', source: 'startup' as const }]) {
      await $.classic.SessionStart(fields)
      expect(w.status.filter(Boolean)).toEqual([])
    }
    expect(w.logs).toEqual([])
  })
})

describe('/cache-tax prune', () => {
  const NOW = 1000 * HOUR
  const WEEK = 168 * HOUR
  const stale = NOW - WEEK - 1
  const open = NOW + 90 * MIN
  const receipt = { at: 1 }
  const prune = run('cache-tax', 'prune')

  test('removes the keys of windows that ended more than 168 hours ago, and nothing else', async ($, on) => {
    mock.clock(on, { now: NOW })
    const kept: Array<[string, unknown]> = [
      ['acked:old', 123],
      ['deadline:edge', NOW - WEEK], ['warm:edge', receipt],
      ['deadline:recent', NOW - HOUR], ['every:recent', 5 * MIN],
      ['deadline:open', open], ['warm:open', receipt],
      ['deadline:odd', 'soon'], ['warm:orphan', receipt], ['every:orphan', 5 * MIN],
      ['guard', 'warn'],
    ]
    const store = new Map<string, unknown>([
      ['deadline:old', stale], ['every:old', 5 * MIN], ['warm:old', receipt],
      ['deadline:older', 1], ...kept,
    ])
    world(on, [], { store })
    await $.session.start(session)
    expect((await $.command.run(prune)).text).toBe('removed 2 windows that ended more than 168 hours ago (keys deleted: 2 deadline, 1 ping period, 1 warm ping)')
    expect([...store]).toEqual(kept)
  })

  test('a window renewed while the prune runs keeps all of its keys', async ($, on) => {
    mock.clock(on, { now: NOW })
    const held = latch(), release = latch()
    const store = new Map<string, unknown>([['deadline:a', stale], ['deadline:b', stale], ['warm:b', receipt], ['every:b', MIN]])
    world(on, [], { store, storeGate: async (op, key) => {
      if (op === 'delete' && key === 'deadline:a') { held.open(); await release.wait }
    } })
    await $.session.start(session)
    const pruning = $.command.run(prune)
    await held.wait
    const renewed: Array<[string, unknown]> = [['deadline:b', open], ['warm:b', { at: NOW }], ['every:b', 5 * MIN]]
    for (const [key, value] of renewed) store.set(key, value)
    release.open()
    expect((await pruning).text).toContain('removed 1 window that')
    expect([...store]).toEqual(renewed)
  })

  test('a window written again after its deadline was deleted keeps the keys beside it', async ($, on) => {
    mock.clock(on, { now: NOW })
    // The renewal lands as the delete does, so the next thing the prune reads is the new window.
    class Renewing extends Map<string, unknown> {
      override delete(key: string) {
        const had = super.delete(key)
        if (key === 'deadline:a') this.set(key, open)
        return had
      }
    }
    const store = new Renewing([['deadline:a', stale], ['every:a', 5 * MIN], ['warm:a', receipt]])
    world(on, [], { store })
    await $.session.start(session)
    await $.command.run(prune)
    expect(store.get('deadline:a')).toBe(open)
    expect(store.get('every:a')).toBe(5 * MIN)
    expect(store.get('warm:a')).toEqual(receipt)
  })

  test('a conversation resumed into while the prune reads its deadline is left alone', async ($, on) => {
    mock.clock(on, { now: NOW })
    const held = latch(), release = latch()
    let sid = 'S1'
    const store = new Map<string, unknown>([['deadline:S2', stale], ['warm:S2', receipt]])
    world(on, [], { store, sid: () => sid, storeGate: async (op, key) => {
      if (op === 'get' && key === 'deadline:S2') { held.open(); await release.wait }
    } })
    await $.session.start(session)
    const pruning = $.command.run(prune)
    await held.wait
    await $.session.end({ reason: 'resume', sessionId: 'S1', resume: { id: 'S1' } })
    sid = 'S2'
    await $.classic.SessionStart({ source: 'resume', session_id: 'S2' })
    release.open()
    expect((await pruning).text).toBe('no keys were removed for windows that ended more than 168 hours ago')
    expect([...store]).toEqual([['deadline:S2', stale], ['warm:S2', receipt]])
  })

  for (const kind of ['deadline', 'every', 'warm'] as const) {
    test(`/keepwarm does not wait on the prune's delete of the ${kind} key`, async ($, on) => {
      mock.clock(on, { now: NOW })
      const held = latch(), release = latch()
      let sid = 'S1', first = true
      const store = new Map<string, unknown>([['deadline:S2', stale], ['every:S2', 5 * MIN], ['warm:S2', receipt]])
      world(on, [], { store, sid: () => sid, storeGate: async (op, key) => {
        if (first && op === 'delete' && key === `${kind}:S2`) { first = false; held.open(); await release.wait }
      } })
      await $.session.start(session)
      const pruning = $.command.run(prune)
      await held.wait
      await $.session.end({ reason: 'resume', sessionId: 'S1', resume: { id: 'S1' } })
      sid = 'S2'
      await $.classic.SessionStart({ source: 'resume', session_id: 'S2' })
      // Queued behind the prune's delete of the same key, this would never come back.
      expect((await $.command.run(run('keepwarm', 'off'))).text).toBe('keepwarm is off')
      release.open()
      await pruning
    })
  }

  test('a window written while its ping period is being deleted keeps its warm-ping record', async ($, on) => {
    mock.clock(on, { now: NOW })
    const held = latch(), release = latch()
    const store = new Map<string, unknown>([['deadline:a', stale], ['every:a', 5 * MIN], ['warm:a', receipt]])
    world(on, [], { store, storeGate: async (op, key) => {
      if (op === 'delete' && key === 'every:a') { held.open(); await release.wait }
    } })
    await $.session.start(session)
    const pruning = $.command.run(prune)
    await held.wait
    store.set('deadline:a', open)
    store.set('warm:a', { at: NOW })
    release.open()
    await pruning
    expect([...store.keys()].sort()).toEqual(['deadline:a', 'warm:a'])
    expect(store.get('warm:a')).toEqual({ at: NOW })
  })

  test('a window the current session is still writing keeps its ping period', async ($, on) => {
    mock.clock(on, { now: NOW })
    const held = latch(), release = latch(), writing = latch(), written = latch()
    let sid = 'S1'
    const store = new Map<string, unknown>([['deadline:S2', stale], ['every:S2', 5 * MIN]])
    world(on, [], { store, sid: () => sid, storeGate: async (op, key) => {
      if (op === 'delete' && key === 'deadline:S2') { held.open(); await release.wait }
      if (op === 'set' && key === 'deadline:S2') { writing.open(); await written.wait }
    } })
    await $.session.start(session)
    const pruning = $.command.run(prune)
    await held.wait
    await $.session.end({ reason: 'resume', sessionId: 'S1', resume: { id: 'S1' } })
    sid = 'S2'
    await $.classic.SessionStart({ source: 'resume', session_id: 'S2' })
    // The period lands first, so the prune finds no deadline yet beside a period that is new.
    const arming = $.command.run(run('keepwarm', '2h every 2m'))
    await writing.wait
    release.open()
    await pruning
    written.open()
    await arming
    expect(store.get('every:S2')).toBe(2 * MIN)
    expect(store.get('deadline:S2')).toBe(NOW + 2 * HOUR)
  })

  test('a conversation still being ended is left alone', async ($, on) => {
    mock.clock(on, { now: NOW })
    const held = latch(), release = latch()
    let sid = 'S1'
    const store = new Map<string, unknown>([['deadline:S2', stale]])
    world(on, [], { store, sid: () => sid, storeGate: async (op, key) => {
      if (op === 'get' && key === 'deadline:S2') { held.open(); await release.wait }
    } })
    await $.session.start(session)
    const pruning = $.command.run(prune)
    await held.wait
    await $.session.end({ reason: 'resume', sessionId: 'S1', resume: { id: 'S1' } })
    sid = 'S2'
    await $.classic.SessionStart({ source: 'resume', session_id: 'S2' })
    await $.session.end({ reason: 'resume', sessionId: 'S2', resume: { id: 'S2' } })
    // Another process arms it again while the prune still holds the old answer.
    store.set('deadline:S2', open)
    release.open()
    await pruning
    expect(store.get('deadline:S2')).toBe(open)
  })

  test('a conversation left with a write still out keeps what that write belongs to', async ($, on) => {
    mock.clock(on, { now: NOW })
    const writing = latch(), written = latch()
    let sid = 'S1'
    const store = new Map<string, unknown>([['deadline:S2', stale]])
    world(on, [], { store, sid: () => sid, storeGate: async (op, key) => {
      if (op === 'set' && key === 'deadline:S2') { writing.open(); await written.wait }
    } })
    await $.session.start(session)
    await $.session.end({ reason: 'resume', sessionId: 'S1', resume: { id: 'S1' } })
    sid = 'S2'
    await $.classic.SessionStart({ source: 'resume', session_id: 'S2' })
    store.set('deadline:S2', stale)
    const arming = $.command.run(run('keepwarm', '2h every 2m'))
    await writing.wait
    sid = 'S3'
    await $.session.start(session)
    expect((await $.command.run(prune)).text).toBe('no keys were removed for windows that ended more than 168 hours ago')
    written.open()
    await arming
    expect(store.get('every:S2')).toBe(2 * MIN)
  })

  test('a failed delete keeps that window\'s other keys and goes on to the next', async ($, on) => {
    mock.clock(on, { now: NOW })
    const store = new Map<string, unknown>([['deadline:a', stale], ['warm:a', receipt], ['deadline:b', stale], ['warm:b', receipt]])
    world(on, [], { store, storeGate: async (op, key) => {
      if (op === 'delete' && key === 'deadline:a') throw new Error('store unavailable')
    } })
    await $.session.start(session)
    expect((await $.command.run(prune)).text).toBe('removed 1 window that ended more than 168 hours ago (keys deleted: 1 deadline, 0 ping period, 1 warm ping). The store failed on 1 window, so some old keys may be left')
    expect([...store.keys()]).toEqual(['deadline:a', 'warm:a'])
  })

  test('removes nothing when the store cannot be listed', async ($, on) => {
    mock.clock(on, { now: NOW })
    const store = new Map<string, unknown>([['deadline:a', stale]])
    world(on, [], { store, keysGate: async () => { throw new Error('store unavailable') } })
    await $.session.start(session)
    expect((await $.command.run(prune)).text).toBe('prune could not list the stored keys, so nothing was removed')
    expect(store.has('deadline:a')).toBe(true)
  })

  test('removes nothing when given another word', async ($, on) => {
    mock.clock(on, { now: NOW })
    const store = new Map<string, unknown>([['deadline:a', stale]])
    world(on, [], { store })
    await $.session.start(session)
    expect((await $.command.run(run('cache-tax', 'prune all'))).text).toBe('/cache-tax prune takes no other words; nothing was removed')
    expect(store.has('deadline:a')).toBe(true)
  })
})

describe('the estimate in the arming reply', () => {
  const OPUS = 'claude-opus-5'
  // $0.10 to read and $2.00 to write again, so the default budget for a break is $1.00.
  const small = (model = OPUS, tokens = 200000) => turn({ usage: usage({ model, input_tokens: 0, cache_read_input_tokens: tokens, cache_creation_input_tokens: 0 }) })
  // A ping that bills its cache read alone, so receipts and the bare read rate agree.
  const read: ForkAnswer = { read: 200000, write: 0, input: 0, out: 0 }
  const arm = async ($: Engine, args: string) => (await $.command.run(run('keepwarm', args))).text ?? ''
  // Holds the next write of the window's deadline, and says when that write has begun.
  const heldWrite = () => {
    let next: { entered: ReturnType<typeof latch>; release: ReturnType<typeof latch> } | null = null
    return {
      gate: async (op: 'get' | 'set' | 'delete', key: string) => {
        if (!next || op !== 'set' || key !== 'deadline:S1') return
        const { entered, release } = next
        next = null
        entered.open()
        await release.wait
      },
      hold: () => {
        const entered = latch(), release = latch()
        next = { entered, release }
        return { entered: entered.wait, release: () => release.open() }
      },
    }
  }
  const coldPaid = () => turn({ usage: usage({ model: OPUS, input_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 200000 }) })

  test('every ping due fits: the reply names the limit, and those pings go out', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const w = world(on, Array(40).fill(read), { model: OPUS })
    await $.session.start(session)
    await $.turn.complete(small())
    expect(await arm($, '6h')).toBe('keepwarm on for 6h00m, a ping 50m after each idle stretch keeps the cache read, not re-written; the idle spending limit allows all 7 pings.\nEstimated $0.80 (7 pings + warm turn) instead of $2.00 (cold write), saving $1.20')
    await clock.advance(6 * HOUR)
    expect(w.forks.length).toBe(7)
  })

  test('part way into a break it counts from the last request', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const w = world(on, Array(20).fill(warm))
    await $.session.start(session)
    await $.turn.complete(turn())
    await clock.advance(20 * MIN)
    expect(await arm($, '5h30m')).toMatch(/allows all 6 pings\.\nEstimated \$0\.35 \(6 pings \+ warm turn\) instead of \$4\.01 \(cold write\), saving \$3\.66$/)
    await clock.advance(6 * HOUR)
    expect(w.forks.length).toBe(6)
  })

  test('the limit ends a long window early: when, that the cache is cold after, and what the end of the window costs', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const w = world(on, Array(40).fill(read), { model: OPUS })
    await $.session.start(session)
    await $.turn.complete(small())
    const text = await arm($, '24h')
    const cold = fmtClockTime(START + 8.5 * HOUR, START)
    expect(text).toBe('keepwarm on for 24h00m, a ping 50m after each idle stretch keeps the cache read, not re-written.\n' +
      `The idle spending limit allows 9 of 28 pings, so the cache is cold after 8h30m, at ${cold}. Back just before that: estimated $1.00 (9 pings + warm turn) instead of $2.00 (cold write), saving $1.00. ` +
      'At the end of the window: $2.90 (9 pings + cold write), costing $0.90 more')
    await clock.advance(8.5 * HOUR - 1)
    expect((await $.command.run(run('cache-tax', ''))).text).toMatch(/^State: warm/m)
    await clock.advance(1)
    expect((await $.command.run(run('cache-tax', ''))).text).toMatch(/^State: COLD/m)
    await clock.advance(24 * HOUR)
    expect(w.forks.length).toBe(9)
  })

  test('a limit that stops only the last ping leaves the cache warm to the end of the window', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const w = world(on, Array(40).fill(read), { model: OPUS })
    await $.session.start(session)
    await $.turn.complete(small())
    // The ninth ping goes out at 7h30m and holds until 8h30m; the tenth would be due at 8h20m.
    expect(await arm($, '8h25m')).toMatch(/; the idle spending limit allows 9 of 10 pings, enough to keep the cache warm until the window ends\.\nEstimated \$1\.00 \(9 pings \+ warm turn\) instead of \$2\.00/)
    await clock.advance(8 * HOUR + 24 * MIN)
    expect(w.forks.length).toBe(9)
    expect((await $.command.run(run('cache-tax', ''))).text).toMatch(/^State: warm/m)
  })

  test('counts what this break already spent, and says so when its budget is used up', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const w = world(on, Array(40).fill(read), { model: OPUS })
    await $.session.start(session)
    await $.turn.complete(small())
    await arm($, '6h')
    await clock.advance(5 * HOUR)
    expect(w.forks.length).toBe(6)
    expect(await arm($, '24h')).toMatch(/\nThe idle spending limit allows 3 of 28 pings, so the cache is cold after 3h30m, at /)
    // The ninth ping went out at 7h30m; at 8h25m the tenth has been skipped and the cache has five minutes left.
    await clock.advance(3 * HOUR + 25 * MIN)
    expect(w.forks.length).toBe(9)
    // What the next turn's budget allows is not forecast: that turn settles the window it runs in.
    const spent = ', a ping 50m after each idle stretch keeps the cache read, not re-written.\nThis break has reached the idle spending limit, so no ping goes out until your next turn, which starts a new budget'
    expect(await arm($, '6h')).toBe(`keepwarm on for 6h00m${spent}`)
    expect(await arm($, '24h')).toBe(`keepwarm on for 24h00m${spent}`)
    await clock.advance(4 * MIN)
    expect(w.forks.length).toBe(9)
    await $.turn.complete(small())
    await clock.advance(23 * HOUR)
    expect(w.forks.length).toBe(18)
  })

  test('a cold cache gets no figure, and the count is there once the next turn is in', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const w = world(on, Array(40).fill(read), { model: OPUS })
    await $.session.start(session)
    await $.turn.complete(small())
    await clock.advance(2 * HOUR)
    expect(await arm($, '24h')).toBe('keepwarm on for 24h00m. The cache is cold now, so the first ping comes 50m after the next turn; pings may stop sooner at the idle spending limit')
    await $.turn.complete(small())
    expect(await arm($, '24h')).toMatch(/\nThe idle spending limit allows 9 of 28 pings, so the cache is cold after 8h30m, at /)
    await clock.advance(24 * HOUR)
    expect(w.forks.length).toBe(9)
  })

  // The first of the two cases found in the review of #118.
  test('a window the cache outlives by itself costs extra, and one it does not saves', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const w = world(on, [read, read], { model: OPUS })
    await $.session.start(session)
    await $.turn.complete(small())
    expect(await arm($, '55m')).toMatch(/; the idle spending limit allows the one ping\.\nCosts about \$0\.10 extra \(1 ping\): the cache would still be warm at the end of the window without keepwarm$/)
    // At one hour to the second the cache is cold.
    expect(await arm($, '1h')).toMatch(/\nEstimated \$0\.20 \(1 ping \+ warm turn\) instead of \$2\.00 \(cold write\), saving \$1\.80$/)
    await clock.advance(30 * MIN)
    expect(await arm($, '25m')).toMatch(/\nCosts about \$0\.10 extra/)
    expect(await arm($, '35m')).toMatch(/saving \$1\.80$/)
    await clock.advance(2 * HOUR)
    expect(w.forks.length).toBe(1)
  })

  test('the reported expiry decides whether the cache outlives the window', async ($, on) => {
    mock.clock(on, { now: START })
    world(on, [], { model: OPUS, live: { tokens: 200000 }, promptCache: { isWarm: true, ttl: '1h', expiresAt: START + 53 * MIN } })
    await $.session.start(session)
    await $.turn.complete(small())
    expect(await arm($, '52m')).toMatch(/\nCosts about \$0\.10 extra/)
    expect(await arm($, '53m')).toMatch(/\nEstimated .* saving \$1\.80$/)
  })

  // The second of the two cases.
  test('gives no figure while Claude Code reports nothing cached, and keeps the general warning', async ($, on) => {
    mock.clock(on, { now: START })
    world(on, [], { model: OPUS, live: { tokens: 200000 }, promptCache: { isWarm: false, ttl: '1h' } })
    await $.session.start(session)
    await $.turn.complete(small())
    expect(await arm($, '6h')).toMatch(/after the next turn; pings may stop sooner at the idle spending limit$/)
    expect(await arm($, 'always')).toMatch(/after the next turn; pings may stop sooner at the idle spending limit$/)
  })

  test('gives no figure without a context size, a price row or a ping to send', async ($, on) => {
    mock.clock(on, { now: START })
    world(on, [])
    await $.session.start(session)
    expect(await arm($, '6h')).toBe('keepwarm on for 6h00m, a ping 50m after each idle stretch keeps the cache read, not re-written; pings may stop sooner at the idle spending limit')
    await $.turn.complete(turn())
    expect(await arm($, '30m')).toMatch(/the window ends before a ping is due; use a longer window or a shorter every period$/)
    await $.turn.complete(small('claude-unlisted-9'))
    // Without a price the limit has nothing to compare and stops nothing.
    expect(await arm($, '6h')).toMatch(/not re-written$/)
  })

  test('with the limit off it is not mentioned, and pings that cost more than the cold write say so', { options: { pingFloor: 0 } }, async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const w = world(on, Array(40).fill(read), { model: OPUS })
    await $.session.start(session)
    await $.turn.complete(small())
    expect(await arm($, '24h')).toMatch(/not re-written\.\nEstimated \$2\.90 \(28 pings \+ warm turn\) instead of \$2\.00 \(cold write\), costing \$0\.90 more$/)
    await clock.advance(24 * HOUR)
    expect(w.forks.length).toBe(28)
  })

  test('a budget smaller than one ping says every ping would be skipped', { options: { pingFloor: 100 } }, async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const w = world(on, Array(5).fill(read), { model: OPUS })
    await $.session.start(session)
    await $.turn.complete(small())
    // With no receipt to judge by, the first ping goes out.
    expect(await arm($, '6h')).toMatch(/\nThe idle spending limit allows 1 of 7 pings, so the cache is cold after 1h50m, at /)
    await clock.advance(51 * MIN)
    expect(w.forks.length).toBe(1)
    await $.turn.complete(small())
    expect(await arm($, '6h')).toMatch(/\.\nEvery ping would be skipped: one, estimated at \$0\.10, already reaches the idle spending limit$/)
    await clock.advance(6 * HOUR)
    expect(w.forks.length).toBe(1)
  })

  test('the amounts shown add up, though each is rounded, and stay readable under a cent', async ($, on) => {
    mock.clock(on, { now: START })
    let model = 'claude-fable-5-2'
    world(on, [], { model: () => model })
    await $.session.start(session)
    // $0.1062 against $0.944 differ by $0.8378, which alone would round to $0.84.
    await $.turn.complete(small(model, 59000))
    expect(await arm($, '7h')).toMatch(/\nEstimated \$0\.11 \(8 pings \+ warm turn\) instead of \$0\.94 \(cold write\), saving \$0\.83$/)
    model = 'claude-haiku-5-5'
    await $.turn.complete(small(model, 50000))
    expect(await arm($, '6h')).toMatch(/\nEstimated \$0\.0040 \(7 pings \+ warm turn\) instead of \$0\.0100 \(cold write\), saving \$0\.0060$/)
  })

  test('/keepwarm always gives it for this session, and a time gives it for its own window', async ($, on) => {
    mock.clock(on, { now: START })
    world(on, [])
    await $.session.start(session)
    await $.turn.complete(turn())
    expect(await arm($, 'always')).toMatch(/for good; in this session the idle spending limit allows all 7 pings\.\nEstimated \$0\.40 \(7 pings \+ warm turn\) instead of \$4\.01/)
    await arm($, 'off')
    const until = START - START % MIN + 6 * HOUR
    expect(await arm($, fmtClockTime(until, START))).toMatch(/^keepwarm on until .*; the idle spending limit allows all 7 pings\.\nEstimated \$0\.40 \(7 pings/)
  })

  // Why nothing is counted from a turn that has not happened: these are the windows that turn leaves.
  test('with always on, the window typed is counted from now; cold, the next turn opens always\'s window in its place', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const w = world(on, Array(40).fill(read), { model: OPUS })
    await $.session.start(session)
    await $.turn.complete(small())
    await arm($, 'always')
    // With nothing else sent, the window typed is the one that runs.
    expect(await arm($, '2h')).toBe('keepwarm on for 2h00m, a ping 50m after each idle stretch keeps the cache read, not re-written; the idle spending limit allows all 2 pings. ' +
      'Always is on, so your next turn makes it at least 6h00m at one ping per 50m.\nEstimated $0.30 (2 pings + warm turn) instead of $2.00 (cold write), saving $1.70')
    await clock.advance(3 * HOUR)
    expect(w.forks.length).toBe(2)
    expect(await arm($, '2h')).toBe('keepwarm on for 2h00m. The cache is cold now, so the first ping comes 50m after the next turn; pings may stop sooner at the idle spending limit. ' +
      'Always is on, so your next turn makes it at least 6h00m at one ping per 50m')
    // Seven pings go out after that turn, where the window typed had room for two.
    await $.turn.complete(small())
    await clock.advance(7 * HOUR)
    expect(w.forks.length).toBe(9)
  })

  test('a cold send that Auto keepwarm stretches the window after gets no figure', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const w = world(on, Array(40).fill(read), { model: OPUS })
    await $.session.start(session)
    await $.turn.complete(small())
    await clock.advance(2 * HOUR)
    expect(await arm($, '2h')).toBe('keepwarm on for 2h00m. The cache is cold now, so the first ping comes 50m after the next turn; pings may stop sooner at the idle spending limit')
    // The turn pays the cold write and the window is then three hours: three pings where the one typed had room for two.
    await $.turn.complete(coldPaid())
    await clock.advance(4 * HOUR)
    expect(w.forks.length).toBe(3)
  })

  test('gives no figure once the model is not the last turn\'s, or cannot be read', async ($, on) => {
    mock.clock(on, { now: START })
    let model = OPUS
    let fails = false
    world(on, [], { model: () => { if (fails) throw new Error('no model'); return model } })
    await $.session.start(session)
    await $.turn.complete(small())
    const figures = /allows all 7 pings\.\nEstimated \$0\.80 \(7 pings \+ warm turn\) instead of \$2\.00 \(cold write\), saving \$1\.20$/
    const none = 'keepwarm on for 6h00m, a ping 50m after each idle stretch keeps the cache read, not re-written; pings may stop sooner at the idle spending limit'
    expect(await arm($, '6h')).toMatch(figures)
    // Another spelling of the same model is the same price row.
    model = 'claude-opus-5-20261101'
    expect(await arm($, '6h')).toMatch(figures)
    // The same model on an endpoint billed above list is not.
    model = 'us.anthropic.claude-opus-5-v1:0'
    expect(await arm($, '6h')).toBe(none)
    // After /model, a ping finds no cache written for the new model, and the old one's prices describe nothing.
    model = 'claude-fable-5-1'
    expect(await arm($, '6h')).toBe(none)
    expect(await arm($, 'always')).toBe('keepwarm always on: every session is armed for up to 6h00m after its last turn; /keepwarm off turns it off for good; pings may stop sooner at the idle spending limit')
    await arm($, 'off')
    model = OPUS
    expect(await arm($, '6h')).toMatch(figures)
    // A lookup that names no model, or fails, confirms nothing.
    model = ''
    expect(await arm($, '6h')).toBe(none)
    model = OPUS
    fails = true
    expect(await arm($, '6h')).toBe(none)
  })

  test('a model that was only looked up, at a send then declined, is not the one the cache was written on', async ($, on) => {
    mock.clock(on, { now: START })
    let model = OPUS
    world(on, [], { model: () => model })
    answering(on, "Don't send")
    await $.session.start(session)
    await $.turn.complete(small())
    // Fable 5.1 is selected and looked up for the test question, and no request goes out on it.
    model = 'claude-fable-5-1'
    await $.command.run(run('cache-tax', 'guard test'))
    expect((await $.prompt.submit(prompt('one'))).drop).toBe('cache-tax test: not sent.')
    expect(await arm($, '6h')).toBe('keepwarm on for 6h00m, a ping 50m after each idle stretch keeps the cache read, not re-written; pings may stop sooner at the idle spending limit')
    // Back on the cache's model, the figures still wait for a price that is that model's: the one held is Fable's.
    model = OPUS
    expect(await arm($, '6h')).toBe('keepwarm on for 6h00m, a ping 50m after each idle stretch keeps the cache read, not re-written; pings may stop sooner at the idle spending limit')
    await $.turn.complete(small())
    expect(await arm($, '6h')).toMatch(/allows all 7 pings\.\nEstimated \$0\.80 \(7 pings \+ warm turn\)/)
  })

  test('a turn still running gets no figure: its end settles the window, the clock and the budget', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const w = world(on, Array(40).fill(read), { model: OPUS, steps: [usage({ model: OPUS, input_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 200000 })] })
    await $.session.start(session)
    await $.turn.complete(small())
    await clock.advance(2 * HOUR)
    // The first request of a turn on the cold cache has been answered, and the turn has not ended.
    for await (const c of $.turn.step({ turnId: 'running', index: 0, model: OPUS, messageCount: 3 })) void c
    expect(await arm($, '2h')).toBe('keepwarm on for 2h00m, a ping 50m after each idle stretch keeps the cache read, not re-written; pings may stop sooner at the idle spending limit')
    // Its end pays the cold write and Auto keepwarm opens three hours: three pings where the window typed had room for two.
    await $.turn.complete(coldPaid())
    await clock.advance(4 * HOUR)
    expect(w.forks.length).toBe(3)
  })

  test('a turn whose usage read is still out gets no figure: the lifetime it brings can leave no ping to send', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const entered = latch(), release = latch()
    let hold = false
    let report: PromptCacheFixture = { isWarm: true, ttl: '1h', expiresAt: START + HOUR }
    const w = world(on, Array(10).fill(read), { model: OPUS, promptCache: () => report, usageGate: async () => {
      if (!hold) return
      hold = false
      entered.open()
      await release.wait
    } })
    await $.session.start(session)
    await $.turn.complete(small())
    hold = true
    const ending = $.turn.complete(small())
    await entered.wait
    // The turn has ended and its report is not in: it names five minutes, which no 50-minute period holds.
    report = { isWarm: true, ttl: '5m', expiresAt: START + 5 * MIN }
    expect(await arm($, '6h')).toBe('keepwarm on for 6h00m, a ping 50m after each idle stretch keeps the cache read, not re-written; pings may stop sooner at the idle spending limit')
    release.open()
    await ending
    await clock.advance(6 * HOUR)
    expect(w.forks.length).toBe(0)
  })

  test('a compaction still running gets no figure', async ($, on) => {
    mock.clock(on, { now: START })
    const entered = latch(), release = latch()
    world(on, [], { model: OPUS, compactGate: async () => { entered.open(); await release.wait } })
    await $.session.start(session)
    await $.turn.complete(small())
    const compacting = $.session.compact({ trigger: 'manual', messages: [{ role: 'user', text: 'summary', toolUses: [] }] })
    await entered.wait
    expect(await arm($, '6h')).toBe('keepwarm on for 6h00m, a ping 50m after each idle stretch keeps the cache read, not re-written; pings may stop sooner at the idle spending limit')
    release.open()
    await compacting
  })

  test('a /model switch to the same model under another context option voids the figures until the next turn', async ($, on) => {
    mock.clock(on, { now: START })
    let model = OPUS
    on('classic.PostModelSwitch', () => ({}))
    world(on, [], { model: () => model })
    await $.session.start(session)
    await $.turn.complete(small())
    const figures = /allows all 7 pings\.\nEstimated \$0\.80 \(7 pings \+ warm turn\)/
    expect(await arm($, '6h')).toMatch(figures)
    // The same price row, and a cache of its own: Claude Code says so in the switch.
    model = `${OPUS}[1m]`
    await $.classic.PostModelSwitch({
      session_id: 'S1', from_model: OPUS, to_model: model, requested_model: model, source: 'command', context_tokens: 200000,
      prompt_cache_warm: false, cache_ttl: '1h', estimated_cache_write_usd: 2, pricing: 'catalog',
    })
    expect(await arm($, '6h')).toBe('keepwarm on for 6h00m, a ping 50m after each idle stretch keeps the cache read, not re-written; pings may stop sooner at the idle spending limit')
    for await (const c of $.turn.step({ turnId: 'after', index: 0, model: OPUS, messageCount: 3 })) void c
    await $.turn.complete(small())
    expect(await arm($, '6h')).toMatch(figures)
  })

  test('after a switch away and back, a warm ping brings no figures back: a turn sent after the switch does', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    on('classic.PostModelSwitch', () => ({}))
    const w = world(on, Array(10).fill(read), { model: OPUS })
    await $.session.start(session)
    await $.turn.complete(small())
    await arm($, '6h')
    const to = (from_model: string, to_model: string) => $.classic.PostModelSwitch({
      session_id: 'S1', from_model, to_model, requested_model: to_model, source: 'command', context_tokens: 200000,
      prompt_cache_warm: to_model === OPUS, cache_ttl: '1h', estimated_cache_write_usd: 2, pricing: 'catalog',
    })
    await to(OPUS, 'claude-fable-5-1')
    await to('claude-fable-5-1', OPUS)
    const none = 'keepwarm on for 6h00m, a ping 50m after each idle stretch keeps the cache read, not re-written; pings may stop sooner at the idle spending limit'
    expect(await arm($, '6h')).toBe(none)
    await clock.advance(50 * MIN)
    expect(w.forks.length).toBe(1)
    expect(await arm($, '6h')).toBe(none)
    for await (const c of $.turn.step({ turnId: 'after', index: 0, model: OPUS, messageCount: 3 })) void c
    await $.turn.complete(small())
    expect(await arm($, '6h')).toMatch(/allows all 7 pings\.\nEstimated \$0\.80 \(7 pings \+ warm turn\)/)
  })

  test('a turn already running when the model is switched is no evidence for the model switched to', async ($, on) => {
    mock.clock(on, { now: START })
    let model = OPUS
    on('classic.PostModelSwitch', () => ({}))
    world(on, [], { model: () => model, steps: [usage({ model: OPUS, input_tokens: 0, cache_read_input_tokens: 200000, cache_creation_input_tokens: 0 })] })
    await $.session.start(session)
    await $.turn.complete(small())
    for await (const c of $.turn.step({ turnId: 'running', index: 0, model: OPUS, messageCount: 3 })) void c
    model = `${OPUS}[1m]`
    await $.classic.PostModelSwitch({
      session_id: 'S1', from_model: OPUS, to_model: model, requested_model: model, source: 'command', context_tokens: 200000,
      prompt_cache_warm: false, cache_ttl: '1h', estimated_cache_write_usd: 2, pricing: 'catalog',
    })
    // The turn ends on the model it ran on, which shares a price row with the one now selected.
    await $.turn.complete(small())
    const none = 'keepwarm on for 6h00m, a ping 50m after each idle stretch keeps the cache read, not re-written; pings may stop sooner at the idle spending limit'
    expect(await arm($, '6h')).toBe(none)
    // A turn sent after the switch is.
    for await (const c of $.turn.step({ turnId: 'after', index: 0, model: OPUS, messageCount: 5 })) void c
    await $.turn.complete(small())
    expect(await arm($, '6h')).toMatch(/allows all 7 pings\.\nEstimated \$0\.80 \(7 pings \+ warm turn\)/)
  })

  test('a ping sent before a /model switch and answered warm after it is no evidence for the model switched to', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const landed = latch()
    let release = () => {}
    let model = OPUS
    on('classic.PostModelSwitch', () => ({}))
    const w = world(on, Array(10).fill(read), {
      model: () => model, store: new Map(),
      gate: async () => { if (w.forks.length === 1) await new Promise<void>(resolve => { release = resolve }) },
      storeGate: async (op, key) => { if (op === 'set' && key === 'warm:S1') landed.open() },
    })
    await $.session.start(session)
    await $.turn.complete(small())
    await arm($, '6h')
    await clock.advance(50 * MIN)
    expect(w.forks.length).toBe(1)
    model = `${OPUS}[1m]`
    await $.classic.PostModelSwitch({
      session_id: 'S1', from_model: OPUS, to_model: model, requested_model: model, source: 'command', context_tokens: 200000,
      prompt_cache_warm: false, cache_ttl: '1h', estimated_cache_write_usd: 2, pricing: 'catalog',
    })
    release()
    await landed.wait
    expect(await arm($, '6h')).toBe('keepwarm on for 6h00m, a ping 50m after each idle stretch keeps the cache read, not re-written; pings may stop sooner at the idle spending limit')
  })

  test('a turn whose end finishes while a later turn is running leaves no figure until that one has ended', async ($, on) => {
    mock.clock(on, { now: START })
    const entered = latch(), release = latch()
    let hold = false
    world(on, [], { model: OPUS, steps: [usage({ model: OPUS, input_tokens: 0, cache_read_input_tokens: 200000, cache_creation_input_tokens: 0 })], usageGate: async () => {
      if (!hold) return
      hold = false
      entered.open()
      await release.wait
    } })
    await $.session.start(session)
    await $.turn.complete(small())
    hold = true
    const ending = $.turn.complete(small())
    await entered.wait
    // The next turn's first request goes out while the earlier turn's end is still being read in.
    for await (const c of $.turn.step({ turnId: 'later', index: 0, model: OPUS, messageCount: 5 })) void c
    release.open()
    await ending
    expect(await arm($, '6h')).toBe('keepwarm on for 6h00m, a ping 50m after each idle stretch keeps the cache read, not re-written; pings may stop sooner at the idle spending limit')
    await $.turn.complete(small())
    expect(await arm($, '6h')).toMatch(/allows all 7 pings\.\nEstimated \$0\.80 \(7 pings \+ warm turn\)/)
  })

  describe('a turn that has not ended and been read in whole', () => {
    const none = 'keepwarm on for 6h00m, a ping 50m after each idle stretch keeps the cache read, not re-written; pings may stop sooner at the idle spending limit'
    const figures = /allows all 7 pings\.\nEstimated \$0\.80 \(7 pings \+ warm turn\)/
    const request = async ($: Engine, turnId: string) => {
      for await (const c of $.turn.step({ turnId, index: 0, model: OPUS, messageCount: 3 })) void c
    }

    test('a ping timer that fires while it runs settles nothing for it', async ($, on) => {
      const clock = mock.clock(on, { now: START })
      const w = world(on, Array(10).fill(read), { model: OPUS })
      await $.session.start(session)
      await $.turn.complete(small())
      await arm($, '6h')
      await clock.advance(49 * MIN)
      await request($, 'long')
      // The timer wakes a minute later, finds a request one minute old and sets itself again.
      await clock.advance(MIN)
      expect(w.forks.length).toBe(0)
      expect(await arm($, '6h')).toBe(none)
      await $.turn.complete(small())
      expect(await arm($, '6h')).toMatch(figures)
    })

    test('a ping timer that fires after a /model switch in it does not make it evidence for the model switched to', async ($, on) => {
      const clock = mock.clock(on, { now: START })
      let model = OPUS
      on('classic.PostModelSwitch', () => ({}))
      const w = world(on, Array(10).fill(read), { model: () => model })
      await $.session.start(session)
      await $.turn.complete(small())
      await arm($, '6h')
      await clock.advance(49 * MIN)
      await request($, 'long')
      model = `${OPUS}[1m]`
      await $.classic.PostModelSwitch({
        session_id: 'S1', from_model: OPUS, to_model: model, requested_model: model, source: 'command', context_tokens: 200000,
        prompt_cache_warm: false, cache_ttl: '1h', estimated_cache_write_usd: 2, pricing: 'catalog',
      })
      await clock.advance(MIN)
      expect(w.forks.length).toBe(0)
      await $.turn.complete(small())
      expect(await arm($, '6h')).toBe(none)
      await request($, 'after')
      await $.turn.complete(small())
      expect(await arm($, '6h')).toMatch(figures)
    })

    test('one whose usage read fails settles nothing', async ($, on) => {
      mock.clock(on, { now: START })
      let down = false
      world(on, [], { model: OPUS, usageGate: async () => { if (down) throw new Error('usage down') } })
      await $.session.start(session)
      await $.turn.complete(small())
      down = true
      await Promise.resolve($.turn.complete(small(OPUS, 400000))).catch(() => undefined)
      down = false
      expect(await arm($, '6h')).toBe(none)
      await $.turn.complete(small(OPUS, 400000))
      expect(await arm($, '6h')).toMatch(/Estimated \$1\.60 \(7 pings \+ warm turn\) instead of \$4\.00 \(cold write\)/)
    })

    test('one whose usage read fails is not mended by a ping timer that fires after it', async ($, on) => {
      const clock = mock.clock(on, { now: START })
      let down = false
      const w = world(on, Array(10).fill(read), { model: OPUS, usageGate: async () => { if (down) throw new Error('usage down') } })
      await $.session.start(session)
      await $.turn.complete(small())
      await arm($, '6h')
      await clock.advance(49 * MIN)
      // The turn doubled the context, and the read that would say so fails: the state still holds 200k tokens.
      down = true
      await request($, 'grown')
      await Promise.resolve($.turn.complete(small(OPUS, 400000))).catch(() => undefined)
      down = false
      // The timer set before that turn wakes, finds a request one minute old and sets itself again.
      await clock.advance(MIN)
      expect(w.forks.length).toBe(0)
      expect(await arm($, '6h')).toBe(none)
      // Nor by a turn that is aborted before it sends anything: it has no usage to read in.
      await $.turn.complete(turn({ usage: undefined, reason: 'error', isAborted: true }))
      expect(await arm($, '6h')).toBe(none)
      await request($, 'whole')
      await $.turn.complete(small(OPUS, 400000))
      expect(await arm($, '6h')).toMatch(/Estimated \$1\.60 \(7 pings \+ warm turn\) instead of \$4\.00 \(cold write\)/)
    })

    test('a prompt on its way to one is not settled by a ping that goes out before its first request', async ($, on) => {
      const clock = mock.clock(on, { now: START })
      const w = world(on, Array(10).fill(read), { model: OPUS })
      await $.session.start(session)
      await $.turn.complete(small())
      await arm($, '6h')
      await clock.advance(49 * MIN)
      expect((await $.prompt.submit(prompt('next'))).drop).toBe(undefined)
      await clock.advance(MIN)
      expect(w.forks.length).toBe(1)
      expect(await arm($, '6h')).toBe(none)
      await $.turn.complete(small())
      expect(await arm($, '6h')).toMatch(figures)
    })

    test('one read in while an earlier turn\'s end is still out settles nothing, and neither does the earlier one', async ($, on) => {
      mock.clock(on, { now: START })
      const entered = latch(), release = latch()
      let hold = false
      world(on, [], { model: OPUS, usageGate: async () => {
        if (!hold) return
        hold = false
        entered.open()
        await release.wait
      } })
      await $.session.start(session)
      await $.turn.complete(small())
      hold = true
      const earlier = $.turn.complete(small())
      await entered.wait
      // The next turn runs and ends, all of it read in, while the earlier turn's usage read is still out.
      await request($, 'later')
      await $.turn.complete(small())
      expect(await arm($, '6h')).toBe(none)
      release.open()
      await earlier
      expect(await arm($, '6h')).toBe(none)
      await request($, 'next')
      await $.turn.complete(small())
      expect(await arm($, '6h')).toMatch(figures)
    })

    test('one that ends while a ping is still out settles nothing', async ($, on) => {
      const clock = mock.clock(on, { now: START })
      // The ping never comes back in this test.
      const w = world(on, [read], { model: OPUS, gate: () => new Promise<void>(() => {}) })
      await $.session.start(session)
      await $.turn.complete(small())
      await arm($, '6h')
      await clock.advance(50 * MIN)
      expect(w.forks.length).toBe(1)
      await $.turn.complete(small())
      expect(await arm($, '6h')).toBe(none)
    })

    test('a prompt on its way to one gets no figure until it has ended', async ($, on) => {
      mock.clock(on, { now: START })
      world(on, [], { model: OPUS })
      await $.session.start(session)
      await $.turn.complete(small())
      expect((await $.prompt.submit(prompt('next'))).drop).toBe(undefined)
      expect(await arm($, '6h')).toBe(none)
      await $.turn.complete(small())
      expect(await arm($, '6h')).toMatch(figures)
    })
  })

  test('a session opened again gets no figure until a turn here names the model its cache is on', async ($, on) => {
    mock.clock(on, { now: START })
    world(on, [], { model: OPUS })
    await $.session.start(session)
    await $.classic.SessionStart({ source: 'resume', session_id: 'S1', seconds_since_last_response: 60, context_tokens: 200000 })
    expect(await arm($, '6h')).toBe('keepwarm on for 6h00m, a ping 50m after each idle stretch keeps the cache read, not re-written; pings may stop sooner at the idle spending limit')
    await $.turn.complete(small())
    expect(await arm($, '6h')).toMatch(/allows all 7 pings\.\nEstimated \$0\.80 \(7 pings \+ warm turn\)/)
    // The session is seated again: its figures are read afresh, and nothing has settled since.
    await $.session.start(session)
    expect(await arm($, '6h')).toBe('keepwarm on for 6h00m, a ping 50m after each idle stretch keeps the cache read, not re-written; pings may stop sooner at the idle spending limit')
  })

  test('resume fields leave the state open', () => {
    const s = freshState()
    s.settled = s.epoch
    seedFromResume(s, { source: 'resume', seconds_since_last_response: 60, context_tokens: 200000 }, START)
    expect(s.settled).not.toBe(s.epoch)
    s.settled = s.epoch
    resetForClear(s)
    expect(s.settled).not.toBe(s.epoch)
  })

  test('a /keepwarm always whose window a failed ping stops, while the switch is still being stored, gives no figure', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const storing = latch(), stopped = latch(), release = latch()
    let hold = false
    const w = world(on, [{ isAnswered: false, reason: 'api-error', status: 400, error: 'invalid_request', usage: noTokens }], {
      model: OPUS, store: new Map(),
      storeGate: async (op, key) => {
        if (!hold) return
        if (op === 'set' && key === 'always') { storing.open(); await release.wait }
        if (op === 'delete' && key === 'deadline:S1') stopped.open()
      },
    })
    await $.session.start(session)
    await $.turn.complete(small())
    hold = true
    const reply = arm($, 'always')
    await storing.wait
    // The window is open, and its first ping fails while the switch is still being written.
    await clock.advance(50 * MIN)
    expect(w.forks.length).toBe(1)
    await stopped.wait
    release.open()
    expect(await reply).toBe('keepwarm always on: every session is armed for up to 6h00m after its last turn; /keepwarm off turns it off for good; pings may stop sooner at the idle spending limit')
  })

  test('a /model that lands while the window is being stored leaves no figure', async ($, on) => {
    mock.clock(on, { now: START })
    const h = heldWrite()
    on('classic.PostModelSwitch', () => ({}))
    world(on, [], { model: OPUS, store: new Map(), storeGate: h.gate })
    await $.session.start(session)
    await $.turn.complete(small())
    const held = h.hold()
    const reply = arm($, '6h')
    await held.entered
    // The model read for this reply was taken before the switch.
    await $.classic.PostModelSwitch({
      session_id: 'S1', from_model: OPUS, to_model: 'claude-fable-5-1', requested_model: 'claude-fable-5-1', source: 'command', context_tokens: 200000,
      prompt_cache_warm: false, cache_ttl: '1h', estimated_cache_write_usd: 2, pricing: 'catalog',
    })
    held.release()
    expect(await reply).toBe('keepwarm on for 6h00m, a ping 50m after each idle stretch keeps the cache read, not re-written; pings may stop sooner at the idle spending limit')
  })

  test('gives no figure while a ping is out, and counts again once it is back', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const landed = latch()
    let release = () => {}
    const w = world(on, Array(40).fill(read), {
      model: OPUS, store: new Map(),
      gate: async () => { if (w.forks.length === 1) await new Promise<void>(resolve => { release = resolve }) },
      storeGate: async (op, key) => { if (op === 'set' && key === 'warm:S1') landed.open() },
    })
    await $.session.start(session)
    await $.turn.complete(small())
    await arm($, '6h')
    await clock.advance(50 * MIN)
    expect(w.forks.length).toBe(1)
    expect(await arm($, '6h')).toBe('keepwarm on for 6h00m, a ping 50m after each idle stretch keeps the cache read, not re-written; pings may stop sooner at the idle spending limit')
    release()
    await landed.wait
    expect(await arm($, '6h')).toMatch(/allows all 7 pings\.\nEstimated \$0\.80 \(7 pings \+ warm turn\)/)
    await clock.advance(6 * HOUR)
    expect(w.forks.length).toBe(8)
  })

  test('a cache with under a second left gets no ping, and no figure', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const w = world(on, Array(40).fill(read), { model: OPUS })
    await $.session.start(session)
    await $.turn.complete(small())
    await clock.advance(HOUR - 500)
    expect(await arm($, '6h')).toBe('keepwarm on for 6h00m, a ping 50m after each idle stretch keeps the cache read, not re-written; pings may stop sooner at the idle spending limit')
    await clock.advance(6 * HOUR)
    expect(w.forks.length).toBe(0)
  })

  test('a turn that ends while the window is being stored is in the figures: they are worked out after the last wait', async ($, on) => {
    mock.clock(on, { now: START })
    const h = heldWrite()
    world(on, [], { model: OPUS, store: new Map(), storeGate: h.gate })
    await $.session.start(session)
    await $.turn.complete(small())
    const held = h.hold()
    const reply = arm($, '6h')
    await held.entered
    await $.turn.complete(small(OPUS, 400000))
    held.release()
    expect(await reply).toMatch(/allows all 7 pings\.\nEstimated \$1\.60 \(7 pings \+ warm turn\) instead of \$4\.00 \(cold write\), saving \$2\.40$/)
  })

  test('an off while the window is being stored leaves no figures for a window that is not open', async ($, on) => {
    mock.clock(on, { now: START })
    const h = heldWrite()
    world(on, [], { model: OPUS, store: new Map(), storeGate: h.gate })
    await $.session.start(session)
    await $.turn.complete(small())
    for (const args of ['6h', 'always']) {
      const held = h.hold()
      const reply = arm($, args)
      await held.entered
      const off = arm($, 'off')
      held.release()
      expect(await reply).toBe('keepwarm was superseded by a newer command or conversation')
      expect(await off).toMatch(/^keepwarm is off/)
    }
  })
})

describe('the row with keepwarm off', () => {
  const ON = { options: { rowWhenOff: 'on' } }
  const band = { plugin: 'cache-tax', component: 'AbovePrompt', props: bandProps } as const
  const expiring = (ttl: '5m' | '1h', expiresAt: number): PromptCacheFixture => ({ isWarm: true, ttl, expiresAt })
  const mount = async ($: Engine, surface: 'terminal' | 'desktop' = 'desktop') => {
    const ui = await $.ui.mount({ ...band, surface })
    return async () => (await ui.find({ type: 'Text', text: 'cache-tax' }))?.text?.trim()
  }
  const step = async ($: Engine, messageCount = 3) => {
    for await (const c of $.turn.step({ turnId: 'next', index: 0, model: 'claude-fable-5-1', messageCount })) void c
  }
  const WARM = 'cache-tax · warm · keepwarm off'
  const COLD = 'cache-tax · cold · keepwarm off'
  const BARE = 'cache-tax · keepwarm off'

  test('only "on" turns it on', () => {
    expect(rowWhenOffFrom({ rowWhenOff: 'on' })).toBe(true)
    for (const options of [undefined, {}, { rowWhenOff: 'off' }, { rowWhenOff: true }, { rowWhenOff: 'yes' }]) expect(rowWhenOffFrom(options)).toBe(false)
  })

  test('without the option there is no row while keepwarm is off, and no redraw at the lapse', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const w = world(on, [], { promptCache: expiring('1h', START + HOUR) })
    await $.session.start({ ...session, surface: 'desktop' })
    const row = await mount($)
    expect(await row()).toBeUndefined()
    await $.turn.complete(turn())
    expect(await row()).toBeUndefined()
    const drawn = w.drawn.renders
    await clock.advance(2 * HOUR)
    expect(w.drawn.renders).toBe(drawn)
  })

  for (const surface of ['terminal', 'desktop'] as const) {
    test(`${surface}: says nothing of the cache before a report, then warm, cold to the millisecond, and warm after the next turn`, ON, async ($, on) => {
      const clock = mock.clock(on, { now: START })
      let report: PromptCacheFixture | undefined
      const w = world(on, [], { promptCache: () => report })
      await $.session.start({ ...session, surface })
      const row = await mount($, surface)
      expect(await row()).toBe(BARE)
      report = expiring('1h', START + HOUR)
      await $.turn.complete(turn())
      expect(await row()).toBe(WARM)
      await clock.advance(HOUR - 1)
      expect(await row()).toBe(WARM)
      await clock.advance(1)
      expect(await row()).toBe(COLD)
      report = expiring('1h', START + 2 * HOUR)
      await $.turn.complete(turn())
      expect(await row()).toBe(WARM)
      await clock.advance(HOUR)
      expect(await row()).toBe(COLD)
      expect(w.forks.length).toBe(0)
      expect(w.logs).toEqual([])
    })
  }

  test('a build that reports no cache gets no word on warm or cold', ON, async ($, on) => {
    const clock = mock.clock(on, { now: START })
    world(on, [])
    await $.session.start({ ...session, surface: 'desktop' })
    const row = await mount($)
    await $.turn.complete(turn())
    expect(await row()).toBe(BARE)
    await clock.advance(2 * HOUR)
    expect(await row()).toBe(BARE)
  })

  test('follows the lifetime in force: five minutes, an hour from a later turn, and five minutes again', ON, async ($, on) => {
    const clock = mock.clock(on, { now: START })
    let report = expiring('5m', START + 5 * MIN)
    const w = world(on, [], { promptCache: () => report })
    await $.session.start({ ...session, surface: 'desktop' })
    const row = await mount($)
    await $.turn.complete(turn())
    await clock.advance(3 * MIN)
    // The second turn moves the lapse out: the one waited for at five minutes no longer says cold.
    report = expiring('1h', START + 63 * MIN)
    await $.turn.complete(turn())
    await clock.advance(60 * MIN - 1)
    expect(await row()).toBe(WARM)
    await clock.advance(1)
    expect(await row()).toBe(COLD)
    report = expiring('1h', START + 123 * MIN)
    await $.turn.complete(turn())
    await clock.advance(10 * MIN)
    // And the third pulls it in, from fifty minutes away to five.
    report = expiring('5m', START + 78 * MIN)
    await $.turn.complete(turn())
    await clock.advance(5 * MIN - 1)
    expect(await row()).toBe(WARM)
    await clock.advance(1)
    expect(await row()).toBe(COLD)
    expect(w.forks.length).toBe(0)
  })

  test('counts from the last ping after the window it was sent in ends', ON, async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const w = world(on, Array(4).fill(warm), { promptCache: expiring('1h', START + HOUR) })
    await $.session.start({ ...session, surface: 'desktop' })
    await $.turn.complete(turn())
    const row = await mount($)
    await $.command.run(run('keepwarm', '3h'))
    expect(await row()).toMatch(/^cache-tax · warm · keepwarm 3h00m left/)
    // Pings at 0:50, 1:40 and 2:30: the last one holds the cache until 3:30.
    await clock.advance(3 * HOUR)
    expect(w.forks.length).toBe(3)
    expect(await row()).toBe(WARM)
    await clock.advance(30 * MIN - 1)
    expect(await row()).toBe(WARM)
    await clock.advance(1)
    expect(await row()).toBe(COLD)
    expect(w.forks.length).toBe(3)
  })

  test('/keepwarm off leaves the row, and a new window takes it over with one lapse left behind', ON, async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const w = world(on, [], { promptCache: expiring('1h', START + HOUR) })
    await $.session.start({ ...session, surface: 'desktop' })
    await $.turn.complete(turn())
    const row = await mount($)
    await $.command.run(run('keepwarm', '40m'))
    await $.command.run(run('keepwarm', 'off'))
    expect(await row()).toBe(WARM)
    await $.command.run(run('keepwarm', '40m'))
    expect(await row()).toMatch(/keepwarm 40m left/)
    await clock.advance(HOUR)
    expect(await row()).toBe(COLD)
    expect(w.forks.length).toBe(0)
  })

  test('with always on, a window that ran out is off until the next turn', ON, async ($, on) => {
    const clock = mock.clock(on, { now: START })
    let expiresAt = START + HOUR
    world(on, Array(3).fill(warm), { store: new Map<string, unknown>([['always', HOUR]]), promptCache: () => expiring('1h', expiresAt) })
    await $.session.start({ ...session, surface: 'desktop' })
    await $.turn.complete(turn())
    const row = await mount($)
    await clock.advance(HOUR)
    expect(await row()).toBe('cache-tax · warm · keepwarm off until the next turn')
    await clock.advance(HOUR)
    expect(await row()).toBe('cache-tax · cold · keepwarm off until the next turn')
    expiresAt = START + 3 * HOUR
    await $.turn.complete(turn())
    expect(await row()).toMatch(/^cache-tax · warm · keepwarm 1h00m left/)
  })

  test('a request that left nothing cached is cold at once', ON, async ($, on) => {
    mock.clock(on, { now: START })
    world(on, [], { promptCache: { isWarm: false, ttl: '1h' } })
    await $.session.start({ ...session, surface: 'desktop' })
    await $.turn.complete(turn())
    expect(await (await mount($))()).toBe(COLD)
  })

  test('a request in a turn still running takes cold off the row, before its response', ON, async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const entered = latch(), release = latch()
    let hold = false
    world(on, [], { promptCache: expiring('1h', START + HOUR), steps: [usage()], stepGate: async () => {
      if (!hold) return
      hold = false
      entered.open()
      await release.wait
    } })
    await $.session.start({ ...session, surface: 'desktop' })
    await $.turn.complete(turn())
    const row = await mount($)
    await clock.advance(2 * HOUR)
    expect(await row()).toBe(COLD)
    hold = true
    const running = step($)
    await entered.wait
    // The clock counts from the request, as the card and the guard read it.
    expect(await row()).toBe(WARM)
    release.open()
    await running
    // The turn has not ended, so no newer report is in: the lifetime counts from its request.
    await clock.advance(HOUR - 1)
    expect(await row()).toBe(WARM)
    await clock.advance(1)
    expect(await row()).toBe(COLD)
  })

  test('a turn that has ended takes cold off the row while its usage read is still out', ON, async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const entered = latch(), release = latch()
    let hold = false
    let expires = START + HOUR
    world(on, [], { promptCache: () => expiring('1h', expires), usageGate: async () => {
      if (!hold) return
      hold = false
      entered.open()
      await release.wait
    } })
    await $.session.start({ ...session, surface: 'desktop' })
    await $.turn.complete(turn())
    const row = await mount($)
    await clock.advance(2 * HOUR)
    expect(await row()).toBe(COLD)
    expires = START + 3 * HOUR
    hold = true
    const ending = $.turn.complete(turn())
    await entered.wait
    expect(await row()).toBe(WARM)
    release.open()
    await ending
    expect(await row()).toBe(WARM)
  })

  test('a ping still out when its window ends leaves the row to go cold at the lapse', ON, async ($, on) => {
    const clock = mock.clock(on, { now: START })
    // The ping never comes back in this test.
    const w = world(on, [warm], { promptCache: expiring('1h', START + HOUR), gate: () => new Promise<void>(() => {}) })
    await $.session.start({ ...session, surface: 'desktop' })
    await $.turn.complete(turn())
    const row = await mount($)
    await $.command.run(run('keepwarm', '55m'))
    await clock.advance(50 * MIN)
    expect(w.forks.length).toBe(1)
    // Past its end the window is off on the row, and still held open for the ping that has not come back.
    await clock.advance(6 * MIN)
    expect(await row()).toBe(WARM)
    await clock.advance(4 * MIN - 1)
    expect(await row()).toBe(WARM)
    await clock.advance(1)
    expect(await row()).toBe(COLD)
  })

  test('a window that ends between two refreshes with a ping still out hands the row over at its end', ON, async ($, on) => {
    const clock = mock.clock(on, { now: START })
    let expires = START + HOUR
    // The ping never comes back in this test.
    const w = world(on, [warm], { promptCache: () => expiring('1h', expires), gate: () => new Promise<void>(() => {}) })
    await $.session.start({ ...session, surface: 'desktop' })
    await $.turn.complete(turn())
    const row = await mount($)
    await $.command.run(run('keepwarm', '55m'))
    // A turn half a minute in starts the minute refresh afresh, so the window's end falls between two of its ticks.
    await clock.advance(30 * 1000)
    expires = START + 55 * MIN + 10 * 1000
    await $.turn.complete(turn())
    await clock.advance(50 * MIN)
    expect(w.forks.length).toBe(1)
    // Five seconds past the window's end, five before the cache lapses, and twenty-five before the next refresh.
    await clock.advance(4 * MIN + 35 * 1000)
    expect(await row()).toBe(WARM)
    await clock.advance(5 * 1000)
    expect(await row()).toBe(COLD)
  })

  test('/keepwarm off with no window open leaves the lapse to the row while its store deletes are still out', ON, async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const entered = latch(), release = latch()
    let hold = false
    world(on, [], { store: new Map(), promptCache: expiring('1h', START + HOUR), storeGate: async (op, key) => {
      if (!hold || op !== 'delete' || key !== 'deadline:S1') return
      hold = false
      entered.open()
      await release.wait
    } })
    await $.session.start({ ...session, surface: 'desktop' })
    await $.turn.complete(turn())
    const row = await mount($)
    expect(await row()).toBe(WARM)
    hold = true
    const off = $.command.run(run('keepwarm', 'off'))
    await entered.wait
    await clock.advance(HOUR)
    expect(await row()).toBe(COLD)
    release.open()
    await off
  })

  test('/keepwarm off on an open window hands the row over before its store deletes are back', ON, async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const entered = latch(), release = latch()
    let hold = false
    world(on, [], { store: new Map(), promptCache: expiring('5m', START + 5 * MIN), storeGate: async (op, key) => {
      if (!hold || op !== 'delete' || key !== 'deadline:S1') return
      hold = false
      entered.open()
      await release.wait
    } })
    await $.session.start({ ...session, surface: 'desktop' })
    await $.turn.complete(turn())
    const row = await mount($)
    // Three hours of window over a cache that lasts five minutes: the redraw asked for is at the window's end.
    await $.command.run(run('keepwarm', '3h'))
    expect(await row()).toMatch(/^cache-tax · warm · keepwarm 3h00m left/)
    hold = true
    const off = $.command.run(run('keepwarm', 'off'))
    await entered.wait
    expect(await row()).toBe(WARM)
    await clock.advance(5 * MIN)
    expect(await row()).toBe(COLD)
    release.open()
    await off
  })

  describe('a lifetime named before the first report', () => {
    const receipt = { at: START + 4 * MIN, responseAt: START, model: 'claude-fable-5-1', build: '1.2.3@test-build', ttlMs: 5 * MIN }
    const saved = () => new Map<string, unknown>([['warm:S1', receipt], ['deadline:S1', START + 3 * HOUR], ['every:S1', 4 * MIN]])
    const resumed = { source: 'resume' as const, session_id: 'S1', seconds_since_last_response: 5 * 60, context_tokens: 200500, prompt_cache_likely_expired: false }

    test('a resume Claude Code calls expired inside the hour reads cold', ON, async ($, on) => {
      mock.clock(on, { now: START })
      world(on, [])
      await $.session.start({ ...session, surface: 'desktop' })
      const row = await mount($)
      await $.classic.SessionStart({ ...resumed, seconds_since_last_response: 10 * 60, context_tokens: 30000, prompt_cache_likely_expired: true })
      expect(await row()).toBe(COLD)
    })

    test('a slow read of the ping receipt does not keep cold off the row', ON, async ($, on) => {
      mock.clock(on, { now: START })
      const entered = latch(), release = latch()
      world(on, [], { store: new Map(), storeGate: async (op, key) => {
        if (op !== 'get' || key !== 'warm:S1') return
        entered.open()
        await release.wait
      } })
      await $.session.start({ ...session, surface: 'desktop' })
      const row = await mount($)
      const resuming = $.classic.SessionStart({ ...resumed, seconds_since_last_response: 10 * 60, context_tokens: 30000, prompt_cache_likely_expired: true })
      await entered.wait
      expect(await row()).toBe(COLD)
      release.open()
      await resuming
    })

    test('a restored five-minute ping receipt counts its five minutes', ON, async ($, on) => {
      const clock = mock.clock(on, { now: START + 5 * MIN })
      world(on, [], { store: saved() })
      await $.session.start({ ...session, surface: 'desktop' })
      await $.classic.SessionStart(resumed)
      const row = await mount($)
      await $.command.run(run('keepwarm', 'off'))
      expect(await row()).toBe(WARM)
      await clock.advance(4 * MIN - 1)
      expect(await row()).toBe(WARM)
      await clock.advance(1)
      expect(await row()).toBe(COLD)
    })

    test('a restored ping the guard throws away after a model switch takes warm off the row at once', ON, async ($, on) => {
      const clock = mock.clock(on, { now: START + 5 * MIN })
      let model = receipt.model
      const w = world(on, [], { store: saved(), model: () => model })
      await $.session.start({ ...session, surface: 'desktop' })
      await $.classic.SessionStart(resumed)
      const row = await mount($)
      await $.command.run(run('keepwarm', 'off'))
      expect(await row()).toBe(WARM)
      model = 'claude-opus-5-5'
      expect((await $.prompt.submit(prompt('continue'))).drop).toMatch(/went cold/)
      expect(await row()).toBe(COLD)
      // Nothing is left to go off at the lapse the ping had set.
      const drawn = w.drawn.renders
      await clock.advance(HOUR)
      expect(w.drawn.renders).toBe(drawn)
    })
  })

  describe('the redraw at the lapse is cancelled, and sends nothing', () => {
    // Warm at START, so the lapse is due an hour later; what happens in between must leave nothing to go off then.
    const lapsing = async ($: Engine, on: On, opts: Parameters<typeof world>[2] = {}) => {
      const clock = mock.clock(on, { now: START })
      const w = world(on, [], { promptCache: expiring('1h', START + HOUR), ...opts })
      await $.session.start({ ...session, surface: 'desktop' })
      await $.turn.complete(turn())
      const row = await mount($)
      expect(await row()).toBe(WARM)
      await clock.advance(10 * MIN)
      const quiet = async () => {
        const drawn = w.drawn.renders
        await clock.advance(2 * HOUR)
        expect(w.drawn.renders).toBe(drawn)
        expect(w.forks.length).toBe(0)
      }
      return { clock, w, row, quiet }
    }

    test('left alone, it redraws once at the lapse', ON, async ($, on) => {
      const { clock, w, row } = await lapsing($, on)
      const drawn = w.drawn.renders
      await clock.advance(3 * HOUR)
      expect(w.drawn.renders).toBe(drawn + 1)
      expect(await row()).toBe(COLD)
      expect(w.forks.length).toBe(0)
    })

    test('by /clear', ON, async ($, on) => {
      let sid = 'S1'
      const { row, quiet } = await lapsing($, on, { sid: () => sid })
      await $.session.end({ reason: 'clear', sessionId: 'S1', resume: { id: 'S1' } })
      expect(await row()).toBe(BARE)
      sid = 'S2'
      await $.classic.SessionStart({ source: 'clear', session_id: 'S2' })
      expect(await row()).toBe(BARE)
      await quiet()
    })

    test('by a move to another conversation, before that one is seated too', ON, async ($, on) => {
      let sid = 'S1'
      const { row, quiet } = await lapsing($, on, { sid: () => sid })
      await $.session.end({ reason: 'resume', sessionId: 'S1', resume: { id: 'S1' } })
      expect(await row()).toBe(BARE)
      await quiet()
      sid = 'S2'
      await $.classic.SessionStart({ source: 'resume', session_id: 'S2', seconds_since_last_response: 60, context_tokens: 60000 })
      // The next conversation's own first report has not come yet.
      expect(await row()).toBe(BARE)
      await quiet()
    })

    test('by a compaction between turns', ON, async ($, on) => {
      const { row, quiet } = await lapsing($, on)
      await $.session.compact({ trigger: 'manual', messages: [{ role: 'user', text: 'summary', toolUses: [] }] })
      expect(await row()).toBe(BARE)
      await quiet()
    })

    test('by a compaction seen only in a shorter transcript, until its response comes', ON, async ($, on) => {
      let release = () => {}
      let held: Promise<void> | null = null
      const { clock, w, row } = await lapsing($, on, { steps: [usage(), usage()], stepGate: async () => { if (held) await held } })
      await step($, 40)
      expect(await row()).toBe(WARM)
      held = new Promise(resolve => { release = resolve })
      const running = step($, 3)
      await clock.advance(1)
      expect(await row()).toBe(BARE)
      const drawn = w.drawn.renders
      await clock.advance(2 * HOUR)
      expect(w.drawn.renders).toBe(drawn)
      release()
      await running
      expect(w.forks.length).toBe(0)
    })

    test('by a /clear while the row is being drawn', ON, async ($, on) => {
      let hold = false
      let release = () => {}
      let reached = () => {}
      const holding = new Promise<void>(resolve => { reached = resolve })
      const held = new Promise<void>(resolve => { release = resolve })
      const timers: number[] = []
      on('clock.now', async () => { if (hold) { hold = false; reached(); await held } return { value: START } })
      on('clock.after', ($, e) => { timers.push(e.ms); return new Promise<{ value: void }>(() => {}) })
      on('clock.every', () => new Promise<{ value: void }>(() => {}))
      world(on, [], { promptCache: expiring('1h', START + HOUR) })
      await $.session.start({ ...session, surface: 'desktop' })
      await $.turn.complete(turn())
      hold = true
      const mounting = mount($)
      await holding
      await $.session.end({ reason: 'clear', sessionId: 'S1', resume: { id: 'S1' } })
      release()
      expect(await (await mounting)()).toBe(BARE)
      expect(timers).toEqual([])
    })
  })

  test('the price of a cold session opened again keeps its place, and a main request brings the plain row', ON, async ($, on) => {
    mock.clock(on, { now: START + 2 * HOUR })
    world(on, [], { steps: [usage()] })
    await $.session.start({ ...session, surface: 'desktop' })
    const row = await mount($)
    await $.classic.SessionStart({ source: 'resume', session_id: 'S1', seconds_since_last_response: 2 * 60 * 60, context_tokens: 200500, prompt_cache_likely_expired: true })
    expect(await row()).toMatch(/^cache-tax · cold · the next message re-writes 201k tokens/)
    await step($)
    expect(await row()).toBe(BARE)
  })

  for (const [name, options, surface] of [['Display status', { rowWhenOff: 'on', display: 'status' }, 'desktop'], ['a session with no row', { rowWhenOff: 'on' }, null]] as const) {
    test(`${name}: the option adds nothing to the status entry while keepwarm is off`, { options }, async ($, on) => {
      const clock = mock.clock(on, { now: START })
      const w = world(on, [], { promptCache: expiring('1h', START + HOUR) })
      await $.session.start({ ...session, surface })
      await $.turn.complete(turn())
      await clock.advance(2 * HOUR)
      expect(w.status.every(text => text === undefined)).toBe(true)
    })
  }
})
