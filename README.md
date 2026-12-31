<picture>
  <source media="(prefers-color-scheme: dark)" srcset="site/assets/cache-tax-dark.svg">
  <img src="site/assets/cache-tax-light.svg" alt="Cache Tax" width="64" height="64">
</picture>

# Cache Tax for Claude Code

**Using Codex CLI?** [Install Cache Tax for Codex](codex/README.md) to see the potential cost of a cold send and the cache read on the first recorded call. The Codex plugin runs separately and sends no pings.

**Keep Claude Code's prompt cache warm during breaks.**

Cache Tax is a Claude Code mod that refreshes your prompt cache while you step away and shows the estimated rewrite cost before a cold send. Run `/keepwarm 90m` before a break. Pings cost tokens; choose a window you expect to return within.

**[Install](#install)** · [Website](https://cachetax.aidojo.si/) · [How it works](#how-it-works) · [Costs and limits](#cost-and-the-plan-limit-question) · [Commands](#commands)

<img src="docs/assets/desktop-guard-test-question.png" alt="Real capture of the cache-tax self-test question in the Claude Code Desktop app: cache-tax test, as if cold, rewrite up to 113,801 tokens at $4/MTok, about $0.46, with Send anyway ($0.46) and Don't send" width="537">

Cache Tax 2.6.2 in the Claude Code Desktop app, a real capture. The self-test `/cache-tax guard test` simulated a cold send and priced it at this session's own context: 113,801 tokens on Sonnet 5.5, an estimate of $0.46. Nothing was sent or paid. **Something else** is Desktop's own third choice, and **Don't send** was chosen.

<a href="docs/assets/cli-guard-test-question.png"><img src="docs/assets/cli-guard-test-question.png" alt="Real capture of the same cache-tax self-test question in the Claude Code CLI: Ask, Cache Tax, cache-tax test, as if cold, rewrite up to 316,107 tokens at $16/MTok, about $5.06, with Send anyway ($5.06) highlighted, Don't send and Type something else"></a>

The same self-test in the Claude Code CLI on Cache Tax 2.6.2, a real capture, priced at a 316,107-token session on Fable 5.2: an estimate of $5.06, not a paid cold write. Claude Code highlights the first option and adds **Type something else**; **Don't send** was chosen.

In one real cold send on 2.1.1, a two-line recap in a 330k-token session triggered a **$6.61 estimate**. After resending, the reported cache write was **$6.28**. These are API-equivalent costs, not extra subscription charges.

<img src="docs/assets/desktop-warm-row.png" alt="Real capture of the cache-tax row above the prompt in the Claude Code Desktop app: a green cube, warm, keepwarm 2m left, ping in 50m, 109k tokens, 1h rewrite up to $0.11" width="800">

The row above the prompt in the Claude Code Desktop app, warm, after one message and `/keepwarm 2m` in a throwaway session on Haiku 5.5. A real screen capture on 2.6.1 with Claude Code 2.1.347, 17 December 2026, cropped to the row and prompt area and converted to standard sRGB; nothing in it is redrawn. The window ended two minutes later with no ping sent: up to 2.6.2 the row counted down to a ping (`ping in 50m`) that a window this short never reaches, and later versions say `the window ends before a ping is due`.

## Install

Needs [Claude Code 2.1.287 or later](https://code.claude.com/docs/en/plugins/mods/overview#turn-mods-on-or-off), and Claude Code left running. Warming at its default period needs a one-hour cache; the guard and the price follow either lifetime from Claude Code 2.1.337. On 2.1.287 to 2.1.336 the mod counts every cache as one hour, so on a five-minute cache it can let a cold send through unasked and time a ping too late. Mods are on by default. Pings cost tokens, including uncapped output.

```sh
claude plugin marketplace add karanb192/claude-code-mods
claude plugin install cache-tax@claude-code-mods
```

Restart Claude Code or run `/reload-plugins` in an open session. No early-access flag is needed. If you set `CLAUDE_CODE_ENABLE_FUNCTION_HOOKS` previously, remove it; current Claude Code ignores it.

In a warm session, run `/keepwarm` to arm six hours. Use `/keepwarm 90m` for a shorter window, `/keepwarm 19:00` to stay warm until a time, or `/keepwarm off` to stop.

**Check the main cache lifetime.** Included subscription usage defaults to one hour. API-key, usage-credit and cloud-provider sessions default to five minutes, so set [`promptCacheTtl`](https://code.claude.com/docs/en/prompt-caching#choose-the-ttl-yourself) to `"1h"` for those billing paths. A 50-minute timer cannot protect a five-minute main cache, so on one the mod sends no ping at that period and says so (from Claude Code 2.1.337, which reports the lifetime). See [Limits](#limits) for the fork evidence and [Which cache lifetime the mod uses](#which-cache-lifetime-the-mod-uses) for the guard.

**Prefer a settings hook?** The [hook version](https://github.com/karanb192/claude-code-hooks/tree/main/plugins/cache-tax) warns by default, refuses once with `CACHE_TAX_BLOCK=1`, and provides a standalone status-line countdown. Warming is part of this mod.

Built by [Karan Bansal](https://karanbansal.in/). Read [the Cache Tax story and recorded cache costs](https://karanbansal.in/blog/cache-tax/).

### Add a cache countdown to the terminal status line

The countdown also works with warming off. It uses [Claude Code’s expiry and rewrite-token estimate](https://code.claude.com/docs/en/statusline#prompt-cache-fields) when available and falls back to the transcript. Install the Node.js renderer and its price table from the same revision. It runs locally alongside the mod without installing a second guard.

```sh
dest="$HOME/.claude/cache-tax-status"
src="https://raw.githubusercontent.com/karanb192/claude-code-hooks/da9c8f7251bbe344615ac5e1c77ee7616b43cbf2/plugins/cache-tax"
mkdir -p "$dest" &&
  curl -fsSL "$src/cache-tax.js" -o "$dest/cache-tax.js" &&
  curl -fsSL "$src/prices.json" -o "$dest/prices.json"
```

With no existing status line, add the following entry to `~/.claude/settings.json`.

```json
{
  "statusLine": {
    "type": "command",
    "command": "node \"$HOME/.claude/cache-tax-status/cache-tax.js\" --statusline",
    "refreshInterval": 60
  }
}
```

If you already use a shell script for the status line, keep its command and rows. Read standard input once at the top with `payload=$(cat)`. Use that variable for the existing rows, then append this line:

```sh
printf '%s\n' "$payload" | node "$HOME/.claude/cache-tax-status/cache-tax.js" --statusline
```

Set `refreshInterval` to 60 seconds or keep your existing shorter interval. A missing price row shows `n/a`. Update both files together when you change the pinned revision.

## Options

In `/config`, under cache-tax:

    Auto keepwarm:    on | off
    Display:          band | status
    Row with keepwarm off: off | on
    Ping floor:       2 (a number, 0 or more)
    Headless prompts: guard | send
    Prices:           (empty) | JSON, such as {"fable-5-3": [0.2, 16, 40]}

`on` (the default) keeps today's behavior: after you pay a cold cache write, keepwarm arms itself for three hours. It does not arm on a cache that lives no longer than the ping period (a five-minute cache at the default 50 minutes), since no ping could hold it, and the cold-write line says so. `off` leaves keepwarm alone until you arm it with `/keepwarm`; the guard's wording then says keepwarm stays off, or names the time left on a window you armed. `/keepwarm always` still arms it either way.

Ping floor divides the estimated cold rewrite cost into an idle-break budget: 2 permits estimated ping spend below half a rewrite; 0 disables the limit. Before a ping, spend already observed in this break plus the next ping's estimate must be below that budget. The estimate uses the cheapest of the five most recent warm receipts, repriced for the current model and context, including its prompt tier. A new main turn resets spend; extending or stopping and re-arming a window does not. A skipped ping leaves the cache to go cold. The log and status say why, and `$.cacheTax.status()` exposes `pingSkipped` and `idlePingUsd`.

The first ping has no receipt, so it goes out. A later answer can cost more than estimated, so this is an estimate-based limit, not a guaranteed maximum bill. With no model price, context or priced receipts, no comparison can be made. Receipts and spend are in memory: a restart or new conversation clears them. Pings may end before the requested warming window.

Prices sets your own price rows, for a model the built-in table does not list yet or for rates that are not list price (a negotiated or partner rate). It is JSON of model to `[cache read, 1h cache write, output]` in dollars per million tokens, the order of the built-in table:

    {"fable-5-3": [0.2, 16, 40], "claude-opus-5-5": [0.4, 8, 20]}

- Name a model as the table does (`fable-5-3`) or by its full id (`claude-fable-5-3`, a provider or dated spelling included).
- A row for a listed model replaces its price; a row for an unlisted one adds it. Models you do not name keep their built-in row.
- Your row is the price at every prompt length. The built-in long-prompt tier for that model (Haiku 5.5 past 100k tokens) is not mixed in, so one row cannot express two tiers.
- A five-minute rewrite is quoted at 0.625 of your one-hour write figure, as for built-in rows.
- A value that is not valid is ignored whole: every built-in price stands, and one line at startup says what was wrong. A typo cannot zero a price or apply half of what you typed. One model under two spellings (`fable-5-3` and `claude-fable-5-3`) counts as not valid, and so does a model name with anything but plain ASCII characters in it, a line break or a tab included. The same spelling typed twice is settled by JSON itself before the mod sees it: the last one stands.
- `/cache-tax` adds a `Prices:` line so a shared card is not read as list price. It says when the model in use is priced by your row or sits on a Bedrock endpoint billed above list price, and otherwise names the models your rows set, because the session's cold-write and ping totals price each request by the model that made it. The line never prints your figures. The guard's question does show the write rate it multiplied, as it always has.
- A resumed session is quoted at your row too, where Claude Code's own resume estimate would be at list price.
- Like every option it is read when Claude Code starts, so a change needs a restart. It is a plugin option, not a file or an environment variable: [what the mod can reach](#what-it-can-reach) is unchanged.

Display picks where the state shows while keepwarm is armed, and where a [cold session you open again](#returning-cold) shows its price. `band` (the default) is the row above the prompt, with a text icon in terminals and the cube on Desktop; a session with no terminal or Desktop surface to draw that row shows the same text in the status entry under the prompt instead, one choice for the whole session. `status` always puts the text in the status entry and draws no row: use it when another mod owns the space above the prompt. There is no setting that turns both off: pings cost tokens, so an armed session always carries the row or the status entry. That holds for the session, not for every screen: while the row is on, a surface that never asks to draw it shows neither.

Row with keepwarm off keeps that row, in the terminal and on Desktop, while no window is open: `cache-tax · warm · keepwarm off`, then `cold` once the cache lapses. It is `off` by default. Showing it sends no request.

- It follows the lifetime Claude Code last reported, five minutes or one hour, counted from the last request or warm ping, and is redrawn when the cache lapses, when a window ends, when a request goes out in a running turn, and when a turn ends. It is the mod's clock, the one the card and the guard read, not a check with the server.
- Until a lifetime has been named for this conversation's cache, and after a compaction until the next response, it says only `keepwarm off`. Claude Code's report names one, from 2.1.337. Before the first report, two things can: a resumed session Claude Code calls expired inside the hour reads `cold`, and a ping receipt restored after a restart counts the five minutes its ping held.
- With `/keepwarm always` on, a window that ran out reads `keepwarm off until the next turn`.
- It is for the row only: with Display `status`, or in a session with no row, it adds nothing to the status entry, which with keepwarm off shows what it showed before, the price of a cold session opened again and nothing else.

## How it works

Jump to: [Before a break](#before-a-break) · [Returning cold](#returning-cold) · [Subscription limits](#subscription-limits) · [Shared and headless guards](#shared-and-headless-guards) · [Reading the card](#reading-the-card) · [When warming pauses or stops](#when-warming-pauses-or-stops) · [A recorded warming ping](#a-recorded-warming-ping)

### Before a break

**Arm a window.** `/keepwarm` arms a bounded window. After 50 idle minutes, a timer inside Claude Code sends one tool-less fork over the session's transcript. There is no background transcript-polling loop.

**Every ping is checked.** The mod reads usage after every ping and stops if reads are zero or writes reach 10% of reads. The idle spending limit can skip later pings before the window ends.

**Windows belong to individual sessions.** `always` rolls each one forward. With `always` on, each of your turns that reaches the cache leaves at least the always window (six hours by default) at the default period, subject to the idle spending limit and a successful warm readback. `/keepwarm always 24h` makes that floor 24 hours instead, for every session (1h to 168h; bare `/keepwarm always` goes back to six). The same turn brings back a window that stopped, stretches a shorter one to the always window and resets a testing period; a longer window you set stays, through a restart or a resume too.

### Returning cold

**The guard asks first.** For a context of at least 50,000 tokens, the guard asks before your ordinary message goes out when its clock says cold ([which lifetime that clock uses](#which-cache-lifetime-the-mod-uses)). The question shows the estimated rewrite cost and warming guidance; its wording is under [Commands](#commands). **Send anyway** sends that message; **Don't send** drops it.

**When nobody answers.** If the dialog is dismissed or the host cannot answer it, the guard refuses once and the resend goes through. SDK hosts that can answer the dialog retain that choice.

**Ask only above a price.** `/cache-tax guard refuse 5` asks at $5 or more, including a model with no price row; cheaper sends log their price and proceed.

**After a cold write, keepwarm arms itself.** By default, a detected cold write automatically arms at least three hours of keepwarm, the always window (six hours unless you set another) with `always` on, and prints what it cost; the Auto keepwarm [option](#options) turns the automatic part off. On a five-minute cache at the default 50-minute period the automatic window is not armed, because no ping could hold that cache; `always` still opens its window there, and the row says no pings go out. A session whose period is under five minutes (`/keepwarm 30m every 4m`) is armed as usual.

**When no rewrite is detected.** When a guard-allowed send has no detected rewrite, a completion note explains that no automatic cold-write window was opened, or names the existing warming state. This does not confirm the server's cache state from summed usage. A cold-write completion interrupted by `/clear` cannot open its automatic window in the replacement conversation.

**Before you send, the row has the price.** When you open a session whose cache has gone cold, with 50,000 tokens or more, the row says what the next message costs, with keepwarm on or off:

    [>] cache-tax · cold · the next message re-writes 191k tokens, about $0.12 · /clear starts without them

It stays until a main request starts, through commands, a refused message and a dismissed question. `/clear`, a move to another conversation or a compaction also takes it off. Nothing is written to the transcript, so opening the same session again adds no line. The price is Claude Code's own estimate, or your row where the Prices option sets that model, or the built-in one for a Bedrock endpoint billed above list price. After a `/model` switch it is the figure the guard would quote. With Display `status`, or in a session with no row, the status entry shows it. `claude -p` shows neither: there the guard prints the price with the send or the refusal.

### Subscription limits

**On a subscription, ask only when a plan limit is close.** `/cache-tax guard limits` judges a cold send by the plan windows Claude Code reports instead of the list price, which a subscription does not bill. It asks on evidence: a reported window with 15% or less left (85% used asks, 84% sends), a rewrite that reaches $20, or a model with no price row. Every other cold send goes through, logging its price and what decided. `/cache-tax guard limits 20% $30` sets your own reserve and ceiling.

What the mode does with a plan reading depends on how recent the reading is:

- **Fresh readings.** The reading comes from this process: after each main turn the mod notes when the request that produced it was sent, and at the cold send it uses the figures Claude Code holds then (a ping or subagent may have brought newer ones), aged from that time. The figures are what the last response reported; use elsewhere since then is not in them, which is what the reserve is for. Reading another pane's figures is tracked in [#80](https://github.com/karanb192/cache-tax/issues/80).
- **Missing or old readings.** Where it cannot tell how much of the plan is left, the ceiling alone decides and the logged line says so. That covers a freshly started or resumed process, a report with no weekly figure, a weekly figure six hours old or more, a five-hour figure 30 minutes old or more, a reading dated in the future and a window that has reset since the reading. So a pane you return to the next morning sends without a question, and so does a plan with a five-hour window after the one-hour break that makes the cache cold. Two things still ask there: a send the mode asks on without any reading (a rewrite that reaches the ceiling, a model with no price row, `no-fable` on Fable and Mythos) and an earlier warning that still counts (next bullet). The cost is the other side of that rule: a pane with no recent reading does not know your plan is nearly used up, and sends anyway while the rewrite is under the ceiling.
- **Earlier warnings.** A figure that showed a window close keeps counting at any age until that window resets, because use only grows within a window: each well-formed window is kept on its own, so a later read that fails, reports nothing, leaves that window out or carries a malformed entry takes no figure away, and neither does `/clear` or a send you declined.
- **More than one reading.** No figure is picked over another: every figure read is held until a read that began later reports the same kind with a reset time at least as late, and at the send any held figure whose window still runs and shows the reserve or less left is enough to ask. So the order of a response's entries and the order reads finish in do not change the answer. One case keeps a warning longer than it need be: a newer, lower reading whose reset time is reported earlier does not displace an older close one, which keeps asking until its own reported reset; the card and the question then show both figures, and say so when the newer one was for a window that has since reset.
- **Unknown resume time.** One case is outside every guard mode, this one included: a session resumed with no time of its last response cannot be told cold from warm, so its first message goes through without a question, whatever the ceiling. The possible price is logged once, and only when the cache may be cold (a cache lifetime or more has passed since the session was first launched) and the context is at least 50,000 tokens; otherwise nothing is said.

**Fable and Mythos models** are judged like any other. Fable draws on its own share of the weekly limit, which Claude Code does not report to mods, so on these models the mode cannot tell when that share is nearly used up; the line it logs says so. `/cache-tax guard limits no-fable` asks on every Fable and Mythos cold send instead, and `fable` in its place brings the default back. On a send the ceiling alone decides, the logged line names the unseen share too.

**Each `guard limits` command sets all three** (reserve, ceiling, Fable and Mythos switch), so whatever it leaves out goes back to its default (15%, $20, Fable and Mythos included): to keep a ceiling of your own while turning the switch, name both, as in `/cache-tax guard limits $30 no-fable`.

### Shared and headless guards

**One guard setting for every session.** The guard mode is stored once. Each session reads it when it starts, again before it decides on a cold send, and when it draws the `/cache-tax` card, so a mode you set in one pane applies in the others without a restart. Of two reads in flight the one that started later wins, and a guard command in the pane itself wins over any read that started before it or while it was being stored. The plan figures and the model are read whatever the mode, so a mode that changes while a cold send is being checked decides on complete figures.

**`Headless prompts: send`** opts non-interactive `sdk`-origin prompts into sending immediately at the default guard setting. Claude Code uses those same fields for both `claude -p` and Agent SDK turns, so the option covers both; it cannot distinguish the CLI from an SDK host. The default, `guard`, keeps asking, or refuses once where nobody can answer.

**An explicit guard still applies with `send`.** Explicit `/cache-tax guard refuse`, with or without a dollar floor, still applies with `send`; `/cache-tax guard default` clears that explicit preference. Explicit `limits` applies with `Headless prompts: send`, like explicit `refuse`.

**Remote people keep the guard; unattended prompts are sent.** Remote human messages (`composer`, `bridge`, `unclassified` and channel origins) keep the guard, even in a non-interactive host. Background notifications and scheduled prompts are sent with the price logged because no person can resend them.

**A headless refusal** returns its reason and logs it to the transcript/debug log. Use Claude Code's `--debug-file` when diagnosing a script. The mod API cannot set the process exit code or write a refusal to stderr; a refusal need not produce a nonzero exit or a reason on stdout. An opted-in run that hits a dollar floor must still be retried deliberately.

### Reading the card

`/cache-tax` shows the current cache estimate, warming window and this session's cold-write tally.

<a href="docs/assets/cli-card-empty-session.png"><img src="docs/assets/cli-card-empty-session.png" alt="Real capture of the /cache-tax card in a terminal: claude-fable-5-2, State: no request yet this session, Context: 0 tokens, Cold cost: $0.00, Keepwarm: off, Guard: limits, Session: 0 cold writes paid, Main cache: 0 tokens read, Warming: 0 ping receipts"></a>

The `/cache-tax` card from Cache Tax 2.6.2 in the Claude Code CLI, a real capture taken before the first model request. The empty session has zero context and no warming pings. The guard is set to limits mode.

**The cold-write tally follows cache receipts.** For each request, it estimates the old context written again as the smaller of the reported write and the prior context minus the reported read. A missing tail smaller than 10% of the read is treated as a cache hit. New content on a hit does not count or arm keepwarm; a substantial partial rewrite still can. Each rewrite uses that request's model and price tier. A compaction's summary writes stay out of the tally; a rewrite paid before compaction retains its original context and price.

**Where the tally can miss.** If the host reports only summed turn usage, the estimate can miss a rewrite hidden by later cache reads, and a turn that compacted is left unscored without per-request receipts.

**Cache totals and ping spend.** The card also totals the main conversation’s cache tokens read and written across completed turns. Repeated reads in a multi-request turn count each time. Warming pings have a separate line with their receipt count and estimated cost (at the built-in price, or at your [Prices](#options) rows), including usage returned by a failed fork. A failed attempt reporting zero tokens and a ping without a receipt add nothing. If only some receipts have a price, the card shows their estimated cost and how many receipts are unpriced. Both lines start fresh on process restart, `/clear` or a switch to another conversation. They survive compaction and `/keepwarm off`. Subagent turns are excluded.

**Why a cold write happened (`Last miss:`).** After a cold write, the cold-write line and a `Last miss:` row on the card say why, in Claude Code's words: `Claude Code's likely cause for its latest miss: the model changed`. Claude Code works the cause out from what it changed in the request (the model, the effort level, the tool list, the system prompt and the like), from an expired cache (`the five-minute cache had expired`), or else points at the server side. From Claude Code 2.1.337 the mod repeats that report and adds no guess of its own. When Claude Code could not tell, or named no cause, the row says that. The cause is shown only for a cold write this session paid, and only when nothing else was sent between that turn's end and the read of its report, since the report describes Claude Code's latest miss and a later request can replace it; such a write is listed with no cause. Like the tally, the row is kept in memory and emptied by /clear.

### When warming pauses or stops

- **A failed readback or the idle spending limit.** Both are described under [Before a break](#before-a-break); the limit is the Ping floor [option](#options).
- **Compaction.** Preparing or skipping a compaction leaves warming alone. An applied compaction pauses it until a main request reads or writes the new prefix. An armed window can then resume pinging while the turn waits on a tool or user answer.
- **After a resume or restart,** when the first ping goes out depends on what the mod knows:
  - **Already cold:** the session waits for your next turn before pinging. No ping goes onto a cache the mod knows is cold.
  - **Resumed warm:** the window does not wait. When a ping falls due the mod tries the fork.
  - **Nothing to fork:** a restarted process may have no conversation to fork until its first turn. If the ping comes back with nothing to fork, a one-line note says so once, the window is kept, and the pings start after your next message.
  - **Clock restored from a saved warm ping** (last bullet): the window waits for your next turn without trying a fork, and the row says so.
- **A busy API.** A ping refused by a busy API (429, 529, 5xx) is retried after 1, 2 and 4 minutes while it can still land before the cache goes cold.
- **The deadline and `/keepwarm off`.** A window ends at its deadline; `/keepwarm off` also cancels it and clears the always setting. `/keepwarm off` in any session stops every session rolling from its next turn.
- **A saved warm ping after a process restart.** Cache Tax can use the last confirmed warm ping to estimate the remaining time on an active window. The saved ping must match the conversation’s last real response, exact model and Claude Code build. The first returning message still uses the real response time for resend acknowledgements. Hosts that omit the resume fields or build timestamp keep their existing fallback.

### A recorded warming ping

![Real keepwarm status showing a 75k-token cache read at $0.02](site/assets/keepwarm-receipt.png)

Sonnet 5, 16 September 2026: the status reported **75k tokens read at $0.02**. Nothing appeared in the conversation during the live run. This capture used the one-minute testing interval on 2.0.0; its card's $0.45 rewrite estimate used an older Sonnet price row, versus $0.30 for the same context with the current row. The two-cent ping is a receipt for that session, not a fixed price.

## Why a short message can cost so much

When the cached prefix expires, even “give me a recap” can trigger a rewrite of the old context before the answer. Cache Tax's Fable 5.1 price row compares a $20 one-hour write with a $0.25 cache read per million tokens: 80x per token, not 80x total savings. See the [pricing assumptions](#cost-and-the-plan-limit-question) and [Anthropic's price table](https://platform.claude.com/docs/en/about-claude/pricing).

New to caching? [Anthropic explains how Claude Code uses it](https://code.claude.com/docs/en/prompt-caching).

## Commands

    /keepwarm               keep warm for six hours
    /keepwarm 90m           keep warm for a window of your own, 1m to 168h (also 2h30m, 6h)
    /keepwarm 19:00         keep warm until that time, today or, once it has passed, tomorrow (your machine's time zone)
    /keepwarm 2026-12-23 08:30
                            keep warm until that date and time, at most 168h away
    /keepwarm always        keep every session warm until six hours after its last turn, remembered across sessions
    /keepwarm always 24h    the same, until 24 hours after the last turn (1h to 168h)
    /keepwarm 6h every 2m   pinging every two minutes; a testing knob, 1m to 59m, forgotten after this window (with always on, at your next turn)
    /keepwarm status        the warming window, next ping and last receipt
    /keepwarm off           stop, forget the window, and turn always off
    /cache-tax              the card
    /cache-tax prune        delete the stored keys of windows that ended more than 168 hours ago
    /cache-tax guard warn   show the price and send (the hook's default)
    /cache-tax guard default
                            restore the default guard and let Headless prompts control non-interactive SDK sends
    /cache-tax guard refuse ask before a cold send, overriding Headless prompts: send
    /cache-tax guard refuse 5
                            ask only at $5 or more; below that, show the price and send
    /cache-tax guard limits ask when a reported plan window has 15% or less left or the rewrite is $20 or more; otherwise send
    /cache-tax guard limits 20% $30
    /cache-tax guard limits no-fable   also ask on every Fable and Mythos cold send
                            the same with your own reserve and ceiling
    /cache-tax guard test   ask once on the next prompt you send as if the cache were cold, priced at this session's context; the test scores nothing, a send into a really cold cache is scored as usual

`/keepwarm` rejects extra words, invalid durations and windows outside the limits without changing the current warming window. It also discards invalid or overlong stored deadlines on startup. A window that ends before its first ping is due says so in its reply. A date and time in the past, or less than a minute away, is refused the same way, and so is a time the clocks skip when they go forward; `every 2m` works after a time too.

The reply to a command that opens a window also says what the idle spending limit allows and what coming back at the end of the window costs with keepwarm against without it:

    keepwarm on for 6h00m, a ping 50m after each idle stretch keeps the cache read, not re-written; the idle spending limit allows all 7 pings.
    Estimated $0.40 (7 pings + warm turn) instead of $4.01 (cold write), saving $3.61

- **The cache would outlive the window by itself**, as at `/keepwarm 55m` on a fresh one-hour cache: it says what the pings cost extra.
- **The limit ends the pings early:** it says how many go out and when the cache is cold, with the cost of coming back just before that and at the end of the window, where the pings are spent on top of the cold write.
- **This break's budget is used up:** it says so, and that no ping goes out until your next turn, which starts a new budget. A ping that alone reaches the limit is said to be skipped every time.
- **It cannot be counted:** no figure, and the general warning that pings may stop sooner. It counts from now, with nothing under way, and never from a turn that has not ended. So that is the case from the moment a message is sent until its turn has ended and been read in whole, during a compaction, on a cold cache and on one that lapses before the next ping is due: what that turn leaves is settled as it ends, by the always switch every pane shares, by [Auto keepwarm](#options) after a cold write, and by the model and cache lifetime it runs on. It is also the case with no context size yet, while Claude Code reports nothing cached, while a ping is still out, in a session opened again until its first turn here, and after a `/model` switch until a turn sent after it has ended, since the cache was written for the model before it, also where the two share a price.
- **No price for the model, or no ping to send:** no figure and no warning.

It is an estimate. Pings are counted at the price the [Ping floor](#options) judges them by, the cheapest recent receipt, or the bare cache read before the first one, and a ping can cost more than that. It also takes the cache to be hit: after a change Claude Code counts as a cache miss, such as the effort level or the tool list, the first ping is cold and keepwarm stops. It is worked out from what the mod already holds and one read of the session's model, taken before the window is opened, so the reply still follows the command's last wait.

A session that armed keepwarm and never came back leaves its stored keys behind. `/cache-tax prune` deletes them: for each window that ended more than 168 hours ago, its deadline first, then its ping period and warm-ping record, and the reply counts what went. Newer windows, the current session's keys, the refusal records (`acked:`) and the global settings stay. Nothing runs it but you. It reads each deadline right before deleting it, but it does not use a conditional delete, so a window written for that session while the prune is still deleting its keys can lose its deadline, ping period or warm-ping record, whether one prune or two are running. That takes a session whose window ended more than a week ago coming back just as the prune reaches it. If a delete fails partway, or you resume into that conversation while the prune is on it, a ping period or warm-ping record can be left behind, and a later prune, which goes by deadlines, does not find it.

The question, verbatim as of this version, with **Send anyway ($4.01)** and **Don't send** beneath it:

    cache-tax: Cold for 2h00m. Rewrite: up to 200,502 tokens at $20/MTok, about $4.01 (warm turn: $0.05).
    Keepwarm: if rewritten, up to 3h00m, about $0.05/ping in cache reads. Errors or the idle spending limit can stop pings; cache may go cold.
    Send anyway?

It has three lines: the state and the `Rewrite:` price, the `Keepwarm:` line with its two sentences, and the closing question. Every part ends in a full stop, so it reads the same where a host runs the lines together. When the guard asks for a stated reason, such as a plan limit or your ceiling, that reason is a line of its own after the first.

When the question is dismissed or a guarded headless run cannot show it, the refusal appears instead, and the resend goes through:

    cache-tax: the prompt cache went cold 2h00m ago. Sending this re-writes up to 200,502 tokens at $20/MTok = $4.01 (a warm turn would have cost $0.05). Send it again to pay it, and keepwarm will be armed for up to 3h00m, but may stop sooner at the idle spending limit. Or /clear and start from a note.

In a Desktop session on 2.6.0 (16 December 2026, a real cold send quoted at $0.15), choosing **Don't send** showed a card titled `A hook blocked your prompt`, with the text `Prompt dropped by a hook: cache-tax: not sent, nothing paid ($0.15 saved). Send it again to be asked again, or /clear and start from a note.` The title and the words before `cache-tax:` are the app's; the rest is the mod's line. Seeing that card after **Don't send** is expected and is not an error.

The figure is an upper bound. The context count the engine reports for a resumed session is the last response's input, cache read, cache write and output together, and the resume payload carries no separate output count to take off; on one 15-day-old session the guard said 330,316 tokens and $6.61 and the write that followed was 314k tokens, $6.28.

While keepwarm is armed and Display is `band`, a session shows either a row above the prompt or the status entry under it, never both. Which one is decided for the whole session, not for each surface. The row is on while a terminal or the Desktop Code tab is among the session's surfaces. A terminal session has its row from the start. The Desktop app runs its sessions with no surface at the start, so the row turns on once the app is named among the session's surfaces or first asks to draw the row. While the row is on, the status entry is cleared for every surface, and every surface that asks for the row, a phone included, draws it; a surface that never asks shows neither. The status entry carries the same text only while the session has no row: before the row turns on, after the last terminal or Desktop surface leaves, or when the row could not be turned on. A desktop or terminal surface that asks to draw the row counts as present from that request, also after it was reported gone. Where Claude Code cannot report the session's surfaces, the session goes by the surface it started on unless a client has joined or left since the start was raised, and a later join or leave it cannot read leaves the display as it was. Terminals use a bold `[>]` text icon with the state color. Desktop shows the Cache Tax cube, with a green lid for warm, orange for cold, and grey before the first turn or after compaction. The bold state label matches; the timer and receipt text use normal weight. A nonempty `NO_COLOR` selects a bold text icon on both surfaces and removes the state color. Both display choices say `warm`, `cold` or `unknown`, so color is never the only signal. These states use the same clock as `/cache-tax`, at the [cache lifetime Claude Code reports](#which-cache-lifetime-the-mod-uses); they are estimates, not a live server cache check.

Once the mod knows the context size, the armed display adds the token count and the estimated price (the built-in one, unless the Prices option sets that model's row) to rewrite that context at the rate of the cache lifetime in force, named beside it (`1h rewrite` or `5m rewrite`). An unpriced model shows only the token count. After compaction, these figures resume when a request establishes the new context.

The row and plain status fallback refresh once a minute while keepwarm is armed, including while idle. Refreshing only updates the display; it sends no model request.

The row includes the warming window, next ping and last readback. A stopped loop shows a neutral symbol and its reason. `/keepwarm off` or an expired window removes the row, unless it still carries the price of a cold resume or [Row with keepwarm off](#options) is on. Surveys temporarily take priority, and other mods' content stays in the band. Display `status` shows the same labelled text in the status entry. With Display `band`, the plain status text is the fallback for a session that has no row, as described above; it is not kept for one surface while another draws the row.

The Desktop cube and the terminal's cold-state color follow Claude's light or dark theme. The embedded SVGs come from the website's official assets; maintainers can regenerate them with `python3 tools/generate-status-icons.py`. No image files are read or fetched at runtime.

The mod reads the theme and `NO_COLOR` once per activation: each time the session gains its row, before the row is drawn. Accepted theme changes update the icon immediately; ordinary redraws do not reread either setting. Set `NO_COLOR` before starting the session.

## Both forms installed

The hook and the mod share a name and a job, so having both means two guards on every cold send. The mod checks at session start whether the hook's `/cache-tax:status` command exists and says so once. Keep one guard. The hook remains an option for people who prefer settings hooks. Before uninstalling it, check your status line: the 🧊 row wired to `cache-tax.js` comes from the hook's files. This mod draws above the prompt while keepwarm is armed; it does not replace your shell status line.

## What it can reach

Validated on Claude Code 2.1.358:

    ❯ ./register.ts hooks: engine.create, config.set{key=theme}, ui.render{component=AbovePrompt} (default matcher key: plugin), session.*, session.start, session.end, classic.SessionStart, classic.PostModelSwitch, command.run{command=keepwarm}, command.run{command=cache-tax}, prompt.submit, turn.step, turn.complete, session.compact
    ❯ ./register.ts calls: $.clock.after (via arm, markLapse, sendPing), $.clock.every (via updateStatus), $.clock.now, $.command.list, $.command.register, $.config.list (via settleDisplay), $.env.get (via settleDisplay), $.model.fork (via sendPing), $.session.id (via reseat, seat), $.session.model, $.session.surfaces (via readSurfaces), $.session.usage, $.session.version (via seat), $.store.delete, $.store.get, $.store.keys (via pruneEnded), $.store.set, $.ui.ask (via ask), $.ui.invalidate, $.ui.log, $.ui.resolve, $.ui.status (via paint, settleDisplay)
    ❯ ./register.ts env reads: NO_COLOR

`session.*` is one hook over the session namespace that acts on two of its events: a client joining or leaving the session (`session.attach`, `session.detach`), after which the mod reads which surfaces the session draws on. That hook hands every other event of the namespace on at once, before it does anything: the hook itself reads nothing from the event, changes nothing in it, and adds no failure of its own. This is about the `session.*` hook only. The mod's separate hooks on `session.start`, `session.end` and `session.compact`, listed above by name, still read what the threat model below says they read. The pattern stands in for the two names because Claude Code refuses a whole module that names an event its build does not know, and this pattern always selects `session.start`.

Reach L2, drives Claude. Sees every prompt you type, every model request's timing and every answer's token counts.

The same scan is on [cache-tax's page in Awesome Claude Code Mods](https://mods.aidojo.si/mods/karanb192--cache-tax--cache-tax/), which records what thousands of other mods can reach.

    Threat model for cache-tax (reach L2, drives Claude)
    1. Reads:    of each prompt, whether it starts with a slash and nothing else (the text is passed on untouched, never kept, never logged); the time; which surfaces the session draws on (terminal, desktop app, phone), to decide where the state shows; in its `session.*` hook, of every event other than a client joining or leaving, only which event it is, to hand it on untouched (that hook does not read, keep or log the event's content; the mod's own hooks on session.start, session.end and session.compact read what this list names); the token counts and model id the engine already holds on turn.complete and on the fork's reply; the resume fields Claude Code computes for settings hooks; the command list and Claude Code’s version and build timestamp; the session id, the session's model and the engine's own context figure and start time, once per conversation the process runs, the main cache's lifetime and expiry among the same usage figures, there, after each main turn and as a ping timer fires, with the likely causes Claude Code names for the last cache miss, read from those figures after a main turn and kept only for a turn that paid a cold write, the weekly and five-hour plan-limit figures (percentage used and reset time) the engine reports after each main turn, and again before a guarded cold send that a person sent, kept in memory and never written to `$.store` (the send log line and the question show them, so they can appear in the transcript and a headless host's log), and the model again before pricing a cold send, before each ping and when a `/keepwarm` arms a window; the stored guard mode, at start and again before such a send and the `/cache-tax` card; the reason and session id of a conversation ending under /clear or an in-process resume; each main request's message count; from its own $.store, the keepwarm deadline, ping period and last warm ping clock keyed by session id, plus the global always switch (and its window) and guard mode with its dollar floor; on /cache-tax prune, the name of every stored key and the deadline of each session; at load, its Auto keepwarm, Display, Row with keepwarm off, Ping floor and Headless prompts options; whether the session starts interactive
    2. Runs:     one $.model.fork per idle stretch inside a keepwarm window, one per ping period (50 minutes unless the testing knob set it, floor 1 minute), never outside the window, never onto a cache the mod already knows is cold (it learns that from the clock and from the report at a turn's end, not from a report of nothing cached that a ping timer reads mid-turn; see Limits), never after a readback that read nothing or wrote at least a tenth of what it read, when prices and receipts are known, only while observed idle spend plus the next estimated ping stays below the rewrite cost divided by Ping floor (0 disables the limit); one question in Claude Code's own dialog before a cold send goes out, or on the next prompt after /cache-tax guard test
    3. Sends:    nothing leaves the machine except the fork, an API request over the session's own transcript with a fixed one-line prompt
    4. Persists: in $.store, the keepwarm deadline and the ping period under this session's id (with always on, rewritten after each turn), the last confirmed warm ping’s request time, preceding real response time, exact model and build (and the cache lifetime, when it is five minutes) under the same session id, and the always switch (true, or its window in milliseconds) and the guard mode (a dollar floor is stored in its place, and limits as its reserve, ceiling and Fable and Mythos switch) for every session; after a refusal, the time of the last response under this session's id, so a resend from a new process (claude -p starts one per turn) goes through, deleted by that resend or /clear; a window that has ended is deleted at stop and at this session's next start, together with the bare keys of a 2.1.0 store; the mod never deletes another session's keys on its own, because a read followed by a delete cannot be made atomic against that session renewing its window, so a session that armed keepwarm and never came back leaves its window and warm-ping keys behind until you run /cache-tax prune, which deletes those of windows that ended more than 168 hours ago and carries that same limit; the session's main cache-token totals, ping receipt count and estimated spend, cold-write tally, up to five warm ping receipts and idle ping spend live in memory and die with the process
    5. Hostile input: the only text it parses is the argument of its two commands, matched against a duration regex, a time or a date with a time (digits in a fixed pattern, then checked as a real date), a dollar amount and a few literals; the dialog's answer is only compared with its own two labels; of the prompt text only the first non-blank character is inspected, for a slash; tool results and files never reach a branch; the fork's prompt is a constant, so nothing crafted can be sent through it; the guard only ever drops the user's own message: after Don't send the resend is asked about again, and after a dismissed or unanswerable question the resend is unconditional; if a hook throws, the engine skips it and the message enters unguarded, with one dim line

## Cost and the plan-limit question

Prices are the list table, where Fable 5.1 reads at $0.25, writes the 1h tier at $20 and answers at $50 per million tokens; Fable 5.2 ($0.20, $16, $40) and Sonnet 5 ($0.20, $4, $10) have their own rows. Only listed versions are priced: a model newer than the table shows `n/a` for dollars and one line saying it has no price row yet, and it never takes an older model's rate. The Prices [option](#options) adds a row for one, or replaces a row with your own rate. A Bedrock id is priced by its endpoint, which its prefix names: a `global.` profile at list price; a region's own endpoint (no prefix) or a geography's profile (`us.`, `eu.`, `jp.`, `au.`, `apac.`) 10% over it from the 4.5 models on; GovCloud (`us-gov.`) 20% over it. Those are the rates on [AWS's price list](https://aws.amazon.com/bedrock/pricing/) in December 2026, and Anthropic's [pricing page](https://platform.claude.com/docs/en/about-claude/pricing) states the regional one. The card says so (`Prices: list price plus 10% (a Bedrock regional endpoint) for this model`). An id with no prefix is taken for a commercial region's, and an id under any other prefix has no row. A row of your own is used as typed, with nothing added. On an API key the arithmetic is plain. A ping bills the cache read, its own few uncached tokens at the base rate, and whatever the model says back at the output rate; the displayed ping cost counts all of it, since a fork takes no output cap and a model at high effort may think before it says "warm". A comeback after the lapse is a write. The card prints the read-only upper bound for your model, 80 pings on Fable 5.1, with the idle that covers at the current ping period; a real ping costs a little more than a read, so the true break-even sits below that number. On a subscription the dollars are a yardstick, not the bill, and how a cache read weighs against the 5-hour and weekly limits is not documented anywhere I could find. Watch the rate-limit row of your status line during the first window.

## Which cache lifetime the mod uses

The main conversation's cache lives one hour or five minutes, [depending on billing and settings](https://code.claude.com/docs/en/prompt-caching#which-ttl-each-request-gets). From Claude Code 2.1.337 the mod reads the lifetime and the expiry Claude Code reports after each turn, and uses them for the guard, the card, the band and the ping schedule. `/cache-tax` names the lifetime beside the state: `warm, 3m left (5m cache)`.

- **Between reports** a request or ping the mod timed moves the clock: the cache is taken to live its reported lifetime from that moment. The guard does not take a fresh report at the send, so a request the mod never timed (another mod's fork, a turn on another model) cannot make it quieter.
- **Before the first report**, and on Claude Code older than 2.1.337, the mod assumes one hour. On a five-minute cache that clock is wrong: the guard can miss a cold send, and a ping can go out after the cache is gone. On resume it uses Claude Code's own verdict for the resumed session: a cache it calls expired inside the hour is a five-minute one, and cold.
- **Price:** a five-minute write is 1.25 times base input and a one-hour write twice it ([cache pricing](https://platform.claude.com/docs/en/build-with-claude/prompt-caching#pricing)), so a five-minute rewrite is quoted at 0.625 of the one-hour row. A paid cold write is priced by the lifetimes its own usage names.
- **Nothing cached:** when Claude Code's report at a turn's end says the last request left nothing cached, the next send has no cache to read, so the guard treats it as a cold send from that request and no ping goes out. A ping timer does not act on that report while a turn is still running (see [Limits](#limits)). The report does not say why nothing was cached, so the guard's words claim no more than it knows: `Claude Code reports nothing cached after the last request`, then both prices the send can have. With prompt caching turned off no entry is ever written and each send pays ordinary input (half the one-hour write rate); if the send does write a cache, it pays the rewrite. The question promises no saving and no warming in that state, since with caching off the next send costs the same and keepwarm has nothing to hold, and `/cache-tax` shows `nothing cached` with both prices in place of `COLD`. The guard still asks on every send over 50,000 tokens there; `/cache-tax guard warn` shows the prices without asking.
- **Warming:** pings run only at a period shorter than the lifetime. On a five-minute cache the default 50 minutes sends none, Auto keepwarm does not arm after a cold write, and the band, the card and the question say why. A ping timer reads the report again as it fires and takes a shorter lifetime from it, so a turn still running that was answered on a five-minute cache gets no ping from the hour's schedule. The clock and the price shown follow that shorter lifetime, but a send is not let through on the lower price: until a report replaces the timer's finding, the guard's dollar floor and the limits ceiling are judged at the one-hour price, and the question and the card's `Guard:` row say so. That holds across a compaction, and across a restart that brings no report of its own. Until that timer or the turn's end, the row and the card show the lifetime the last turn reported.

These are Claude Code's figures and the mod's estimate from them, not a check of the server's cache.

## Limits

- Mods require Claude Code 2.1.287+. They are on by default, but local settings, safe mode or organization policy can prevent them from loading. See [mod controls](https://code.claude.com/docs/en/plugins/mods/overview#turn-mods-on-or-off).
- The 50-minute schedule needs a one-hour main cache. Included subscription usage has it by default. Other billing paths need [`promptCacheTtl`](https://code.claude.com/docs/en/prompt-caching#choose-the-ttl-yourself) set to `"1h"`. On a five-minute cache no ping goes out at that period; one under five minutes does, such as `/keepwarm 30m every 4m`, and the card's break-even line counts what those pings cost against one rewrite.
- The cache lifetime is Claude Code's report, and it starts with the first response of a process. Until then a resumed session is judged on Claude Code's resume fields, and on the one-hour clock where those name no lifetime: a five-minute session resumed inside its five minutes can still pass a cold send unasked until that first response, and one resumed more than an hour on is quoted at the one-hour price until then.
- A ping timer acts on a shorter lifetime it reads, not on a report that nothing is cached. If a response of a turn still running left nothing cached, a ping due before that turn ends still goes out and pays ordinary input or a cache write on the context, whichever its usage shows; that usage then stops the loop. 2.5.1 and earlier send the same ping.
- The mod learns a new lifetime at a turn's end and when a ping timer fires, and on a five-minute cache at the default 50-minute period it arms no timer. So a cache that goes from five minutes to one hour inside a turn (usage credits back to plan usage as a window resets) gets no ping until that turn ends: a tool that then runs past the ping period lets the one-hour cache lapse, where a version that always assumed one hour would have pinged. The other direction, one hour to five minutes, is caught by the timer's own read.
- One transcript-verified return at the default interval, Fable 5.1 on a subscription, 19 September 2026: `/keepwarm` armed at minute 42 of a break, the ping fired at minute 50 and read 157k, and the message sent at minute 62 read 156,886 tokens from cache and wrote 2,255. Claude Code's own cache countdown reset to 58 minutes after the ping, so the fork carried the one-hour TTL. One run, one configuration: it shows the ping kept that cache alive past the hour, not net savings for every setup. Claude Code documents forks in its non-main request bucket, normally five minutes. In this run, the fork still read the one-hour session prefix and reset the native countdown. That is observed behavior in one configuration, not proof that every provider handles the buckets identically.
- A ping that reads warm proves the cache was warm then. Prefix changes can invalidate the cache regardless of time. The exact effect depends on the model and when Claude Code applies the change; see [Claude Code's cache behavior](https://code.claude.com/docs/en/prompt-caching).
- Resume fields let the guard check the first ordinary send after resuming. If those fields are absent, the first turn seeds its clock and context.
- A `/keepwarm` typed while something else that decides the window is still waiting can lose to it. A turn's end, a `/clear` or resume still being seated, or the previous window running out can land while the command waits on the clock or the store, and replace or cancel its window. A command that is still running may say so in its reply (`superseded`, `on, but not as typed`, or `off: a window ran out`), but not always: a window that keeps its end can have its ping period put back to the default with no word of it, and with always on a window typed while a new conversation is being seated, or just after a turn ended, can be raised to always's window after its reply, even if the reply says that happens at the next turn. When two timer setups overlap, the one that comes back last sets the timer, whichever began first, so the row and `/keepwarm status` can show a ping sooner than the one scheduled and the cache can lapse before it. `/keepwarm status` shows the window that is in force. These are [#130](https://github.com/karanb192/cache-tax/issues/130), [#133](https://github.com/karanb192/cache-tax/issues/133) and [#134](https://github.com/karanb192/cache-tax/issues/134).
- On Team and Enterprise accounts a managed plugin seated above this mod handles the classic events and compaction and continues beneath it, so they never reach the mod. It then learns a `/clear` from the session's end, so keepwarm stops and the new conversation gets its own window; a resumed transcript's context from the engine's figures, with no time of its last response, so from an hour after that transcript's first launch the first message logs what a cold send would cost instead of refusing; and a compaction from a request over fewer than half the previous one's messages (a rewind takes a few off, a summary replaces tens), so a ping or a send between the compaction and that request still sees the old context. The summary written after a compaction is never scored as a cold write; a cold write the same turn paid before it still is, when the host reports usage per request. A window carried through an in-process resume moves to the new session's keys.
- The guard's token count is an upper bound: it is the context the engine reports for the last response, which on a resume includes that response's output, and the mod has no separate output count to subtract.
- The cold-write tally is per session and in memory; /clear empties it.
- The cause beside a cold write is Claude Code's likely cause for its latest cache miss as that turn ended. It is a report, not a check of the server's cache. A turn of several requests can miss more than once: the tokens and the price are the turn's, the cause is the last miss's.
- Context size is the engine's live window figure. A turn's own usage is its responses summed, which on a ten-step turn is ten reads of the context, so it is only the fallback where the host reports no live figure.

## Local development

From a local checkout, load it for one session:

    claude --plugin-dir .

To keep it installed, use the [marketplace commands](#install).

Sending a change? [CONTRIBUTING.md](CONTRIBUTING.md) says what evidence a PR needs.

## Prove it on your own session

The mock-clock tests prove the timer, the guard and the scoring, not that a fork hits the main cache. One ping proves that, and it costs a cache read plus the answer. In any warm session:

    > Reply with one word: ready
    > /keepwarm 1h every 1m

Watch the row above the prompt after a minute, or the status entry when Display is `status` or the session has no row. `last ping read 20k $0.01` reports the fork's readback. `keepwarm stopped: the ping read ... and wrote ...` means the readback did not meet the warm threshold; the loop has stopped. `API busy, ping retry 1 of 3` means a 429, 529 or 5xx is being retried; the loop stops if the API is still busy after three retries or a minute before the cache goes cold. `nothing to fork yet` means the process has no conversation to fork, as after a restart; the window waits for your next message. Any other API error, an interruption or an empty reply stops the loop with a reason. Older engines that return null show a combined cold-snapshot or API-failure message. Finish with `/keepwarm off`. This short check establishes a cache read, not retention across the default 50-minute interval.

## Tests and typecheck

Run from the repository root:

```sh
claude plugin validate .claude-plugin/plugin.json
claude plugin test .
```

The [878 tests](tests/register.test.ts) use a mock clock and engine. They cover:

- **Prices option:** a row replaces a listed model's price in the card and the guard and adds an unlisted model with no missing-row notice, a row for a regional Bedrock id stands as typed, a model it does not name keeps its built-in row, a row stands at every prompt length, a five-minute rewrite takes 0.625 of it, the card marks a price that is yours without printing it and names your models from a list-price one, a paid cold write stays marked after a model switch, a rate that is no exact binary number still meets a floor or a ceiling set at the price on screen, a floor typed to the estimate's last digit is met with nothing rounded first, the idle budget is met at the figure on screen (five pings of $0.09 against $0.45), a rewrite whose turn ends after a later turn on another model is priced at its own model's row, a model with no row of either kind says so, a resumed session is quoted at your row, and a value that does not parse, a negative, zero, missing, extra or quoted number, a row that is no array, a value that is no object, a model named under two spellings, a line break, a tab or any other character outside plain ASCII inside a model name and one bad row beside a good one each leave every built-in price standing with one line saying why.

- **Cache lifetime:** a five-minute cache asks at minute six at the five-minute price; the reported expiry decides to the second while it describes the last request, and a ping or a later request counts the lifetime from itself; reports change in both directions, an unreadable one is dropped whole, one that says nothing is cached is cold at once, an older read landing late brings neither its report nor its smaller context, a newer read with no readable report does not silence the older one, a startup read that lands after a resume says nothing about the next conversation, a conversation left and come back to during a read keeps that read out, a ping timer takes a shorter lifetime from the report it reads as it fires and nothing that would quiet the guard, and while only the timer has named five minutes the floor and the ceiling are judged at the one-hour price, across a compaction and a restart too, a cold send is judged on the last turn's report and not on one read at the send, a rewrite whose turn lands after the next one is scored once at its own lifetime, one whose turn waited on the store while the next turn ended leaves the later turn's model, keeps the live context size its late read brings, and opens a window only if no later turn's end was read first and its own lifetime could be held, without taking the window from a cold write that overtook it or replacing a /keepwarm typed after the turn ended, nor does that turn bring back an always switch the later turn read as off or renew over a window set since, and one read for a conversation that ended does not reach the next. On resume the engine's expired verdict inside the hour names the five-minute cache, and its rewrite estimate names none. No ping goes out at a period the cache does not live through, and a five-minute ping receipt is good for five minutes after a restart.
- **Nothing cached:** the question, the refusal with no one to ask, the guard warn line and the card say what Claude Code reported and give both prices (ordinary input if prompt caching is off, the rewrite if the send writes a cache), with no "went cold", no warm-turn figure, no saving and no promise of warming; the send button names no price; `guard test` asks with the same two prices; a report that changes while the question is open leaves the line after the answer saying what was asked, and a window armed meanwhile is the one the refusal promises; a model with no price row gets the sentence without figures; a request timed after the report, or a later report with a cache, brings the ordinary wording back.
- **Why a cold write happened:** the line and the card repeat the causes Claude Code reports for it (a changed model or effort, an expired cache, the server side, a name the mod does not list, unknown, none), with no cache report they say nothing, causes on a turn that paid no cold write are not shown, a causes field the mod cannot read does not cost the lifetime and the other way round, names that are not the engine's are dropped, a rewrite that another turn or the next turn's first response follows before its report is read names no cause (held at the usage read and at the store read before it), the card shows the latest write by its turn's place where two end in the same millisecond, and /clear starts the row afresh.
- **Auto keepwarm option:** off scores a paid cold write without arming keepwarm and says so in the refusal and the question; a window armed by hand is promised until its deadline and keeps pinging; always still renews for six hours.
- **Ping floor option:** cumulative spend stops a long break, a main turn resets it, re-arming cannot reset it, a recent cheap receipt survives an expensive outlier, a model switch is priced before the next ping, and an off command during the model read cancels that ping. A ping billed across a stop still counts, one finishing after a turn does not, and an errored turn keeps the skip. Existing skip, compaction, clear, unknown-context and disabled-limit coverage remains.
- **Headless prompts option:** opt-in for non-interactive SDK prompts, SDK dialog answers, interactive SDK and remote human guards, explicit refusal and dollar floors, resetting to default, and a prompt arriving while stored preferences are still loading.
- **Limits guard:** the 84/85/86% boundary, the overage spend limit ignored, the ceiling at and above the price, an unpriced model selected just before the send, a Fable or Mythos model sent with a note on the share it cannot see, held to the same reserve, named on a ceiling-only send too, and asked about under `no-fable`, every command setting all three, the ceiling deciding alone with no reading, a six-hour-old weekly figure, a five-hour figure past 30 minutes, a reset window and a newer empty reading, a window that was close still asking when its figure is old, when the usage lookup fails at the send, when a later read leaves it out or reports nothing, when the send that saw it was declined and when the rest of the reading is malformed or missing, until it resets, a late read adding a window and never replacing a newer figure, the read that begins last deciding, a figure one prompt read used by another whose lookup fails, `/clear` during a read, an entry already reset beside or after a running one, a window used past its limit, a reset that passes while a finished turn waits, a reset time reported a second or six minutes apart, the entries of one response in any order, a lower reading with an earlier or equal reset time beside an older close one, on the card and in the question, a slow usage read that leaves the cache clock alone, `/clear`, unattended prompts, Don't send, Headless prompts: send, a malformed stored record, a stored read that resolves after a newer command, newer figures held at the send, a reading dated by its request rather than the end of a long turn, a late usage read and a turn that finishes late, a conversation that changes while the model is read, a usage or model change during the refusal read, a failed refusal read, two prompts in flight on one refusal, a dismissal's single resend, deleted before it is sent and dropped if the conversation changed meanwhile, a failed or empty model lookup (no price on the question or its button), a close window that resets during the lookup, and a model switched while the clock is read under a dollar floor.
- **One setting for every pane:** a mode another pane stored used at the next cold send and on the card, a guard command here winning over a stored mode still being read, a failed read leaving the mode alone, a startup read that finishes after the read at a send, two reads in flight resolving in either order, a read begun while a guard command was still storing, a mode that changes while the model is read, a `guard limits` command that does not depend on the stored setting, and the headless opt-in waiting for the stored mode.
- **Guard:** the Send anyway / Don't send question, its dismissed fallback and the guard test, refuse once and resend, including from a new process and after an API error with no response, warn mode, a dollar floor (under it, at it, an unpriced model, a model switched since the last turn), slash commands, small contexts, prompts nobody typed, resume seeding and cold-write scoring.
- **Until a time:** a bare time today and tomorrow, dates over a month end, refused past, far, impossible and skipped ones, an hour the clocks repeat, a clock that jumps between the command's reads, a time refused at its last check leaving an older `/keepwarm off` and a finishing turn's window alone, an older time accepted while a newer one reads the clock, and a time overtaken by another command, or by a `/clear` and a resume, while it reads the clock.
- **Warming:** command defaults and refused windows and periods, always/off, always with its own window and the windows it refuses, always after `/clear`, always rolling from the last turn, idle resets, usage-based stopping, cold-window expiry and delayed timers after sleep.
- **The estimate in the arming reply:** the pings it counts are the pings that go out, over a whole window, part way into a break, after some of the budget is spent, when the limit ends them early (with the cache warm until the moment named and cold at it) and once the turn after a cold cache is in; a window the cache outlives by itself costs extra, up to the reported expiry; no figure with nothing cached, no context size, no price or no ping due, on a cold cache or one with under a second left, from a prompt on its way to a turn until that turn has ended and its usage read is back (a ping timer that fires in between settles nothing, whether it sends or not, and a usage read that fails leaves it open until the next turn that brings usage, whatever ping or aborted turn comes between; a turn read in while an earlier turn's end or a ping is still out settles nothing either), during a compaction, while a ping is out, after a model switch (also one that lands while the window is being stored, one to the same model under another context option, and one only looked up at a send that was declined; a warm ping after a switch brings none back, nor does a turn that was already running at the switch: a turn sent after it does), after a turn's end that finished while a later turn was running, with a model that cannot be read or is not named, in a session opened again before its first turn, or for an always window a failed ping stopped while the switch was being stored; the windows the next turn leaves under always and after a cold write with Auto keepwarm on, which is why nothing is counted from that turn; a used-up budget said with no forecast after it; a budget smaller than one ping; the limit turned off; amounts that add up as shown; a turn that ends, or an off that is typed, once the window's store write has begun and before it returns.
- **Overtaken commands:** a `/keepwarm` that an off, a newer window or a `/clear` overtakes while it is still arming says it was superseded and clears nothing a second time, an overtaken off says so and that always is off, an overtaken always names the setting alone, a window opened after an off survives the command the off overtook, a command whose window, or the one before it, runs out while it is armed says that none is open, a turn that renews always under a command leaves it naming its own window where that still ends when typed and saying it is not the one open where it does not, and the line after a paid cold write does not say keepwarm was armed when an off cancelled that window.
- **A cold session opened again:** the price in the terminal and Desktop rows with keepwarm off and no transcript line, in either order of the start events, in the status entry until a Desktop app attaches, and under Display `status`; kept through commands, a refused message and a subagent's request, taken off by a main request, a turn's end, `/clear`, another conversation (at once, with a slow store) or a compaction; after a model switch, the figure the guard then asks about, `n/a` for a model with no row, and nothing from another session's switch; tokens and price kept as a pair; a switch during the saved ping's read not letting a send pass as warm; left in place by a `/keepwarm off` during the saved ping's read; one price beside an open window; on screen before the send under `guard warn`; nothing for a small context, a warm resume, one a saved ping kept warm or a fresh start; and printed with a resend whose refusal came from another process, unless a compaction came first.
- **Session state:** isolated store keys, restored windows, legacy cleanup, clear/compaction resets and subagent isolation. A clear during an automatic window's clock or store wait cannot arm the next conversation or erase its manual window.
- **Prune:** only windows that ended more than 168 hours ago go, with exactly 168 hours, unreadable deadlines, `acked:` records, orphaned keys and global settings kept; a window renewed while an earlier one is being deleted keeps every key, one written again right after its delete keeps the keys beside it, a conversation resumed into while the prune reads its deadline is left alone, a `/keepwarm off` there does not wait on any of the prune's deletes, a window written while the ping period is being deleted keeps its warm-ping record, a ping period the current session is writing is left to it, as are a conversation it is still ending and one it has left with a write still out, a failed delete keeps that window's other keys and goes on, and nothing is removed when the keys cannot be listed or the command carries another word.
- **Compaction readiness:** preparing or skipping a summary leaves warming alone. After an applied compaction, a main response that reads or writes cache lets warming resume while the turn waits on tools or a user answer. Summary writes stay out of the cold-write tally; failed requests and stale responses after a clear, stop or newer compaction cannot restart pings.
- **Managed plugins above the mod:** `/clear`, resume, a restored window and compaction with the classic and compaction events continued beneath the user tier, the same events delivered twice or out of order without a second window, warning or reset, a window and a model change carried through an in-process resume, a transcript that turns old enough to be cold after its resume, a rewind told apart from a compaction, a summary write that is no cold write beside a cold write that is (a guarded send compacted before its first request, two compactions in one turn), an end of the old conversation that overlaps or outlasts the classic resume, and a `/keepwarm` run before the host reports the next conversation's id.
- **Pricing and display:** a row for every listed model in its dated, provider and display-name spellings, a Bedrock id at its endpoint's rate (global at list price, regional 10% over it from the 4.5 models on and not before, GovCloud 20% over it, the long-prompt tier included), a floor between the list price and the regional one asking on the regional id and sending on the global one, the card saying when a price is above list, a session resumed on a regional id quoted at the regional price, no borrowed row for a version the table does not list or an id under a prefix it does not name, a cold write with no price row counted apart from the dollar total, the Haiku 5.5 long-prompt tier priced per request, a long warm turn whose requests together write half the context kept apart from a cold write, guarded cache hits and large pastes left unscored, partial rewrites separated from new content, later reads that cannot hide a per-request miss, old receipts dropped across a held request or context read during clear, Opus 4 and 4.1 apart from Opus 4.5, output and uncached input costs, context counts, duration formatting and the read-only break-even figure.
- **Indicator:** terminal text icons without image elements, desktop SVGs, a session that starts with no surface gaining its row when the desktop app attaches or first asks to draw it and giving it up when the app leaves (with a slow attach, detach or roster read in either order, and with a draw that waited on what is beneath it while the app left, after a reload with named clients attached, with a theme change or a draw arriving while the row's settings are read, with the app leaving, returning and leaving again in that time, and with a settings read that fails, also after the app left and came back), a roster that cannot be read (a build without the call, a rejected read at the start or later, a read that fails after a newer attach or draw, a start held beneath whose read fails after a client joined or left), the other events of the session namespace handed on with their argument, answer and failure and with no roster read, an attach or detach handed beneath once and not again when it fails there, theme selection, warm/cold transitions, resume, compaction, clear, expiry, surveys, other mods' content and `NO_COLOR` fallback.
- **Display option:** `band` draws the row; `status` moves the text, including its cache-tax and state label, to the status entry and draws no row on a terminal or Desktop surface. Any other value, such as an old `off`, falls back to the row.
- **Row with keepwarm off:** absent without the option; in the terminal and on Desktop, no word on warm or cold before a report, warm until the millisecond the cache lapses and warm again after the next turn; the lapse moved by a later turn, a changed lifetime in both directions, a ping, a request in a running turn, before its response, and a turn's end, before its usage read is back; cold at the lapse with a ping still out past the window's end, also where that end falls between two refreshes of the armed row; the lapse kept through a `/keepwarm off` whose store deletes are still out, and the row handed over at once when that off closes an open window; cold before any report after a resume Claude Code calls expired, also while the stored ping receipt is still being read, and a restored five-minute ping receipt counted for its five minutes; cold at once when the guard throws a restored ping away after a model switch; one redraw at the lapse, and none after `/clear`, a move to another conversation or a compaction (one told by the event, one by a shorter transcript), or a `/clear` that lands while the row is being drawn; no request sent in any of them; a cold resume's price kept in its place; and nothing added to the status entry.
- **Preferences:** one read of the theme and `NO_COLOR` each time the session gains its row and none while it has no row, immediate theme updates, denied changes and the effective theme returned by the settings writer.
- **Fork failures:** a busy API is retried while the cache is warm, a retry that wakes too late is dropped, nothing to fork waits for the next turn, one ping is out at a time, a reply that lands after a request, `/clear` or compaction is discarded, and other failures and the null result returned by older releases stop without retrying.

The render tests check the element tree, not native terminal or desktop pixels. They do not validate server-side cache retention. See [the live check](#prove-it-on-your-own-session).

### Typecheck

Load this checkout with `claude --plugin-dir .` to generate declarations beside the plugin. Then, from the repository root:

```sh
npx -p typescript tsc -p .
```

Generated declarations live in `.claude-plugin/types/`. Keep them untracked.

## Reading the state from another mod

cache-tax adds a read-only `$.cacheTax.status()` to the mods API, so a status band can show keepwarm without parsing `/cache-tax`. It is experimental until 3.0: fields may change in a minor release. `cold` is the same estimate `/cache-tax` shows, not a check of the server's cache, and `cacheTtlMs` is the cache lifetime it rests on (300000 or 3600000), or null while nothing has named one and the one-hour clock stands in. It resolves to `{ keepwarm: 'on' | 'off' | 'stopped', leftMs, always, alwaysMs, autoWarm, guard, guardFloorUsd, guardLimits, cold, cacheTtlMs, stopped, coldWrites, pingSkipped, idlePingUsd }` (`guardLimits` is `{ reservePercent, ceilingUsd, fableAndMythos }` under `/cache-tax guard limits`, otherwise null; `guard` stays `refuse` there); the types are in `types/index.d.ts`. Where cache-tax is not installed there is no `$.cacheTax`, so a caller wraps the call in `try`/`catch`.

## More Claude Code mods

cache-tax is one of the [prompt cache mods for Claude Code](https://mods.aidojo.si/topics/prompt-cache/) listed in [Awesome Claude Code Mods](https://github.com/karanb192/awesome-claude-code-mods). Browse the full catalogue at [mods.aidojo.si](https://mods.aidojo.si/) to find a mod by task and see what it can access before you install it.
