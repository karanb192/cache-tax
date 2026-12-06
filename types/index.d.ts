/**
 * The `$.cacheTax` noun as every caller sees it: read-only, so another mod
 * (a status band, say) can show keepwarm without parsing /cache-tax output.
 * Where cache-tax is not installed there is no `$.cacheTax`, so a caller
 * tests for it before use.
 *
 * Experimental until cache-tax 3.0: fields may be added, renamed or removed
 * in a minor release.
 */

/** Where keepwarm stands: `on` while a window is open, `stopped` after it gave up, `off` otherwise. */
export type CacheTaxKeepwarm = 'on' | 'stopped' | 'off'

export type CacheTaxStatus = {
  keepwarm: CacheTaxKeepwarm
  /** Time left in the window, in ms; 0 unless `on`. */
  leftMs: number
  /** The /keepwarm always switch. */
  always: boolean
  /** The always window in ms (six hours unless /keepwarm always <window> set another), or null while always is off. */
  alwaysMs: number | null
  /** The "Auto keepwarm" option: whether a paid cold write arms keepwarm by itself. */
  autoWarm: boolean
  /** What a cold send does: `refuse` asks first (refuse once where nobody can answer), `warn` shows the price and sends. */
  guard: 'refuse' | 'warn'
  /** Under `refuse`, the dollar floor below which a cold send goes through with its price shown; null for none. */
  guardFloorUsd: number | null
  /**
   * Under `/cache-tax guard limits`, its settings: a cold send asks when a reported plan window has `reservePercent`
   * or less left or the rewrite reaches `ceilingUsd`, and goes through otherwise. `fableAndMythos` false asks on
   * every Fable or Mythos send. Null in every other mode.
   */
  guardLimits: { reservePercent: number; ceilingUsd: number; fableAndMythos: boolean } | null
  /**
   * Whether the cache is cold now, or null before the first turn or after compaction. An estimate, not a check of
   * the server's cache: show it as one. It follows the cache lifetime and expiry Claude Code reports (2.1.337 and
   * later, after the first response of a process), and the one-hour clock since the last request until then.
   */
  cold: boolean | null
  /**
   * The cache lifetime `cold` rests on, in ms: 300000 or 3600000 as Claude Code last reported it or its resume
   * fields implied it, or null while nothing has said and the one-hour clock stands in.
   */
  cacheTtlMs: number | null
  /** Why keepwarm stopped, when it did. */
  stopped: string | null
  /** Cold writes this session. */
  coldWrites: number
  /** Whether this open window is waiting for a new turn after reaching its ping budget. */
  pingSkipped: boolean
  /** Observed ping cost in this idle break; null if a receipt had no price row. Resets on a main turn. */
  idlePingUsd: number | null
}

export type CacheTax = {
  /** The state as /cache-tax reads it, at this moment. */
  status: () => Promise<CacheTaxStatus>
}

declare module 'claude-code' {
  interface EngineInterface {
    cacheTax: CacheTax
  }
}
