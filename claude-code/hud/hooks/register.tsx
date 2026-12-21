// claude-hud as a mod. claude-hud's own source (hooks/hud, MIT, see
// LICENSE.claude-hud) renders the lines; this module wires the engine's
// events to it and draws its output above or below the prompt. The work sits
// beside it: stdin.ts builds the statusline's stdin, render.ts runs a pass,
// remote.ts follows Remote Control, draw.tsx draws. Whatever calls `$` stays
// in this file (the engine follows `$` only within the hooks module's own
// file); the other modules get closures over it (`Io`, `SessionApi`).
import './shims/globals.js'

import { atom, derive, read, update } from 'claude-code'
import type { EngineInterface, Register } from 'claude-code'

import type { Desk, DockPet, Fired, Hidden, HudLine, Remote, Side, StepInfo, ToolStats, TurnCost } from '../types'
import { readConfig } from './config.js'
import { drawDesk, drawPane, drawRows } from './draw.js'
import { getContextUsage } from './hud/stdin.js'
import { addSample, appendExtras, chimeWav, crossThresholds, deskOf, exhaustAt, extrasLine, formatDuration, growthOf, lastDays, localDay, paceAt, pruneHistory, streak } from './extras.js'
import type { ExtrasInput, Samples } from './extras.js'
import { loadConfig, setConfigPatch } from './hud/config.js'
import { setLanguage } from './hud/i18n/index.js'
import { setTranscriptProvider } from './hud/transcript.js'
import type { StdinData } from './hud/types.js'
import { FIVE_HOUR_WINDOW_MS, SEVEN_DAY_WINDOW_MS } from './hud/usage-pace.js'
import { m, summaryPrompt } from './i18n.js'
import { isPickerOpen, bandOrder } from './kit/band.js'
import { PLUMBING, createCalls } from './kit/calls.js'
import { cellWidth, dockFits, drawPet } from './kit/pet.js'
import { keptRows, migrateStore, persist, switchArg } from './kit/prefs.js'
import type { Prefs } from './kit/prefs.js'
import { fitColumns, isNarrow, live, useTheme } from './live.js'
import { BRIDGE, remoteControl } from './remote.js'
import { gitCounts, renderHud } from './render.js'
import { factsSummary, type Io, runWithFacts, setIo } from './shims/host.js'
import { contextPercent, loadHostFacts, type SessionApi } from './stdin.js'
import { cleanSummary } from './summary.js'
import { applyPalette, applyTheme, findTheme, moodOf, THEMES } from './themes.js'
import type { Theme } from './themes.js'
import { transcriptData } from './transcript-feed.js'

const lines = atom({ plugin: 'hud', key: 'lines' } as const, [] as HudLine[])
// The same readings for a surface that draws in its own type (see deskOf).
const desk = atom({ plugin: 'hud', key: 'desk' } as const, { gauges: [], notes: [] } as Desk)
// Set per side this session by `/hud`, the footer button or session.start; null in a session
// resumed or cleared, which gets no session.start: each side follows its row then.
const hiddenSet = atom({ plugin: 'hud', key: 'hidden' } as const, { terminal: null, app: null } as Hidden)
// The `visible` and `visibleApp` rows', set in register.
const rowHidden: Record<Side, boolean> = { terminal: false, app: false }
const isHidden = derive([hiddenSet], set => ({ terminal: set.terminal ?? rowHidden.terminal, app: set.app ?? rowHidden.app }))
/** Each side's `/config` row. */
const VISIBLE_ROW: Record<Side, string> = { terminal: 'visible', app: 'visibleApp' }
/** The terminal, or an app drawing in its own type (Claude Desktop, a phone, VS Code). */
const sideOf = (surface: string): Side => (surface === 'terminal' ? 'terminal' : 'app')
// Session state, so a reload keeps what earlier requests reported.
const steps = atom({ plugin: 'hud', key: 'step' } as const, {
  model: null,
  effort: null,
  apiDurationMs: 0,
  currentUsage: null,
  lastRequestAt: null,
} as StepInfo)
// Remote clients attached to the session (a phone, the web), with their surface.
const remotes = atom({ plugin: 'hud', key: 'remotes' } as const, [] as Remote[])
const summary = atom({ plugin: 'hud', key: 'summary' } as const, null as string | null)
const turns = atom({ plugin: 'hud', key: 'turns' } as const, 0)
const fired = atom({ plugin: 'hud', key: 'fired' } as const, { context: [], fiveHour: [], sevenDay: [] } as Fired)
const history = atom({ plugin: 'hud', key: 'history' } as const, {} as Record<string, number>)
const tools = atom({ plugin: 'hud', key: 'tools' } as const, {} as ToolStats)
// Calls the model has made and not yet seen answered.
const calls = createCalls()
const turnLog = atom({ plugin: 'hud', key: 'turnLog' } as const, [] as TurnCost[])
const turnStart = atom({ plugin: 'hud', key: 'turnStart' } as const, null as { usd: number | null; tokens: number | null } | null)
/** Turns `/hud detail` lists. */
const TURN_LOG_SIZE = 8
// The turn-done notification's key: the next one replaces it, and the person's next prompt takes it back.
const NOTIFY_KEY = 'turn-done'
// spinner's pet, and whether it stands beside the HUD's rows (below the prompt only).
const petDock = atom({ plugin: 'spinner', key: 'dock' } as const, null as DockPet | null)
const isPetDocked = atom({ plugin: 'hud', key: 'dock' } as const, false)
const petPats = atom({ plugin: 'hud', key: 'petPats' } as const, 0)
// True while a picker is open above the band (see kit/band.tsx).
const isPicking = atom({ plugin: 'hud', key: 'isPicking' } as const, false)

const PANE = 'hud-detail'
// Days of spend the store keeps; the HUD draws the last 7.
const HISTORY_DAYS = 60

// Code Mode's Poll only waits on a script: no tool of the turn's, so no place in the tools line.
setTranscriptProvider(async path => {
  const data = transcriptData(path)
  return data && { ...data, tools: data.tools.filter(t => t.name !== 'Poll') }
})

// Events (tool calls, model requests, turn ends) drive the live updates; the
// tick only keeps minute-grained clocks (duration, resets, cache) current.
const TICK_MS = 15_000
const DEBOUNCE_MS = 250
const RC_POLL_MS = 3_000

/** The kit's hold on this mod's store and `/config` rows. */
function prefsOf($: EngineInterface): Prefs {
  return {
    kept: key => $.store.get(key),
    forget: key => $.store.delete(key),
    write: (field, value) => $.config.set({ key: `hud.${field}`, value }),
  }
}

/** Marks the message-only client present when `origin` came over the bridge; true if that is news. */
async function sawBridge($: EngineInterface, origin: { kind: string }): Promise<boolean> {
  if (origin.kind !== 'bridge') return false
  if ((await read($, remotes)).some(r => r.surface === BRIDGE)) return false
  await update($, remotes, rs => [...rs.filter(r => r.surface !== BRIDGE), { id: BRIDGE, surface: BRIDGE }])
  return true
}

type Gauges = { context?: number; fiveHour?: number; sevenDay?: number }

/** The window the context fills before auto-compaction, and the token count it runs at (null: off). */
type Compaction = { window: number; at: number | null }
// Read once per model and window, and again each turn (a `/config` change moves it).
let compaction: (Compaction & { key: string }) | null = null

/**
 * Where auto-compaction stands, for a model's window of `window` tokens. `/context` and the
 * status line's percentage count against its window, which may be smaller than the model's;
 * with auto-compaction off, against the model's.
 */
async function compactionOf($: EngineInterface, window: number): Promise<Compaction> {
  const key = `${await $.session.model()}:${window}`
  if (compaction?.key !== key) {
    const b = (await $.session.usage({ breakdown: 'summary' }).catch(() => null))?.context.breakdown
    compaction = b?.isAutoCompactEnabled ? { key, window: Math.min(window, b.rawMaxTokens), at: b.autoCompactThreshold ?? null } : { key, window, at: null }
  }
  return compaction
}

/** Toasts once per threshold a gauge crosses; re-armed once it drops back. */
async function alert($: EngineInterface, gauges: Gauges, contextAlerts: number[], usageAlerts: number[]): Promise<void> {
  const was = await read($, fired)
  const context = crossThresholds(gauges.context, contextAlerts, was.context)
  const fiveHour = crossThresholds(gauges.fiveHour, usageAlerts, was.fiveHour)
  const sevenDay = crossThresholds(gauges.sevenDay, usageAlerts, was.sevenDay)
  if (context.alert !== null) $.ui.toast(m('alert.context', { p: context.alert }))
  if (fiveHour.alert !== null) $.ui.toast(m('alert.fiveHour', { p: fiveHour.alert }))
  if (sevenDay.alert !== null) $.ui.toast(m('alert.sevenDay', { p: sevenDay.alert }))
  const now = { ...was, context: context.fired, fiveHour: fiveHour.fired, sevenDay: sevenDay.fired }
  if (JSON.stringify(now) !== JSON.stringify(was)) await update($, fired, () => now)
}

/** The same for the model-scoped weekly windows (Fable's), which `session.measure` does not carry. */
async function alertScoped($: EngineInterface, windows: readonly { name: string; percent: number }[], usageAlerts: number[]): Promise<void> {
  if (usageAlerts.length === 0 || windows.length === 0) return
  const was = await read($, fired)
  const scoped = { ...was.scoped }
  for (const { name, percent } of windows) {
    const crossed = crossThresholds(percent, usageAlerts, scoped[name] ?? [])
    if (crossed.alert !== null) $.ui.toast(m('alert.scoped', { name, p: crossed.alert }))
    scoped[name] = crossed.fired
  }
  if (JSON.stringify(scoped) !== JSON.stringify(was.scoped ?? {})) await update($, fired, f => ({ ...f, scoped }))
}

/** The gauges a usage reading carries (`$.session.usage()`, or a pushed `session.measure`). */
async function gaugesOf($: EngineInterface, usage: { context: { tokens?: number; window: number; percent?: number }; rateLimits: readonly { kind: string; percentUsed: number }[] }): Promise<Gauges> {
  const percent = (kind: string) => usage.rateLimits.find(r => r.kind === kind)?.percentUsed
  const { window } = await compactionOf($, usage.context.window)
  return { context: contextPercent(usage.context, window), fiveHour: percent('five_hour'), sevenDay: percent('seven_day') }
}

/** The context the next message re-caches, once a cache this session used has expired and holds at least `min` tokens. */
function coldCacheOf(stdin: StdinData, min: number): number | null {
  const cache = stdin.prompt_cache
  const tokens = live.recacheTokens ?? stdin.context_window?.total_input_tokens ?? 0
  return min > 0 && cache?.caching_observed && !cache.warm && tokens >= min ? tokens : null
}

/** Draws `picked` (the redraw scheduled) and writes the theme row. */
async function setTheme($: EngineInterface, picked: Theme, schedule: () => void): Promise<{ text: string }> {
  useTheme(picked)
  schedule()
  await persist(prefsOf($), 'theme', picked.name)
  return { text: m('theme.set', { name: `${picked.name} ${picked.sample}` }) }
}

/**
 * `/hud [off|on]`: the HUD hidden or shown on `sides` (no verb toggles: hidden on all of
 * them, it shows), each side's row written when it changed.
 */
async function setHidden($: EngineInterface, verb: string, sides: readonly Side[], schedule: () => void): Promise<boolean> {
  const was = await read($, isHidden)
  const hidden = switchArg(verb, sides.every(side => was[side]))
  await update($, hiddenSet, set => {
    const next = { ...set }
    for (const side of sides) next[side] = hidden
    return next
  })
  for (const side of sides) {
    if (was[side] !== hidden) await persist(prefsOf($), VISIBLE_ROW[side], !hidden)
  }
  schedule()
  return hidden
}

/** `/hud detail` and the apps' button: the details pane opened, or closed when it is open; true when it opened. */
async function toggleDetail($: EngineInterface): Promise<boolean> {
  if ((await $.ui.panes()).some(p => p.id === PANE)) {
    await $.ui.close({ id: PANE })
    return false
  }
  await $.ui.open({ id: PANE, title: m('pane.title') })
  return true
}

// Before 0.8 a theme picked with `/hud theme` was kept in the store; it is the `theme` row now.
const STORE_MOVES = { theme: (kept: unknown) => (findTheme(kept) ? (['theme', findTheme(kept)!.name] as const) : null) }

export const register: Register = (on, options) => {
  const config = readConfig(options)
  rowHidden.terminal = !config.isVisible
  rowHidden.app = !config.isVisibleApp
  useTheme(config.theme)
  live.narrowColumns = config.narrowColumns
  // A session the desktop app hosts: no terminal, the desktop attached. Its side panel
  // draws the context, so the desktop's HUD leaves it out.
  let isHeadless = false
  let isDesktop = false
  setConfigPatch(hud => {
    const themed = applyPalette(hud, live.theme)
    // Claude Code lists running subagents itself, with their time and tokens; claude-hud's
    // agent lines would repeat them, so they show only when asked for.
    const display = config.hasAgents ? themed.display : { ...themed.display, showAgents: false }
    // A phone's few columns: every element a row of its own, so the lesser ones go.
    return {
      ...themed,
      display: isNarrow()
        ? { ...display, showSessionName: false, showDuration: false, showPromptCache: false, toolsMaxVisible: display.toolsMaxVisible === 0 ? 2 : Math.min(display.toolsMaxVisible, 2) }
        : display,
    }
  })
  let isSummarizing = false
  // The turn-done notification still out, awaited before it is taken back.
  let notice: Promise<unknown> | null = null
  // Set in session.start: everything that outlives one dispatch calls the
  // engine through these closures.
  let refresh: () => Promise<void> = async () => {}
  let after: (ms: number, fn: () => void) => void = () => {}
  let isRunning = false
  let isQueued = false
  let isScheduled = false
  let isStarted = false
  // The 5-hour window's readings this session: its forecast follows the last hour's pace.
  let fiveHour: Samples | undefined

  const schedule = () => {
    // A draw can come before session.start: nothing to schedule on yet, and
    // session.start refreshes anyway.
    if (isScheduled || !isStarted) return
    isScheduled = true
    after(DEBOUNCE_MS, () => {
      isScheduled = false
      void refresh()
    })
  }

  on('session.start', async ($, e, next) => {
    isHeadless = !e.isInteractive
    // After a reload the desktop is attached already and says so again to nobody.
    isDesktop = isHeadless && (await $.session.surfaces()).includes('desktop')
    const io: Io = {
      stat: path => $.fs.stat(path, { resolve: true }),
      read: path => $.fs.read(path),
      list: path => $.fs.list(path),
      write: (path, text) => $.fs.write(path, text),
      run: (argv, init) => $.process.run(argv, init),
    }
    const session: SessionApi = {
      info: async () => {
        const [id, cwd, root, model, usage, version, settings, step, repo, info] = await Promise.all([
          $.session.id(),
          $.session.cwd(),
          $.session.root(),
          $.session.model(),
          $.session.usage(),
          $.session.version(),
          $.settings.read().catch(() => ({})),
          read($, steps),
          $.session.repo().catch(() => null),
          $.session.info().catch(() => null),
        ])
        const { window: compactWindow } = await compactionOf($, usage.context.window)
        return { id, cwd, root, model, usage, version, settings: settings as Record<string, unknown>, step, repo, compactWindow, transcriptPath: info?.transcriptPath ?? '' }
      },
      // A value from before 0.4.3 (bare ids) is dropped rather than misread.
      remotes: async () => (await read($, remotes)).filter(r => typeof r === 'object' && r !== null),
    }
    setIo(io)
    after = (ms, fn) => void $.clock.after(ms, fn)
    isStarted = true
    refresh = async () => {
      if (isRunning) {
        isQueued = true
        return
      }
      isRunning = true
      const started = Date.now()
      try {
        const { rows, stdin, todayUsd } = await renderHud(io, session)
        const tokens = stdin.context_window?.total_input_tokens ?? 0
        const compactAt = compaction?.at
        const compactLeft =
          config.compactWarnPercent > 0 && compactAt && tokens >= (compactAt * config.compactWarnPercent) / 100 ? compactAt - tokens : null
        const pet = config.position === 'below' ? await read($, petDock) : null
        const now = await $.clock.now()
        if (todayUsd !== null) await recordSpend(now, todayUsd)
        const days = await read($, history)
        const today = localDay(now)
        const limits = stdin.rate_limits
        const five = limits?.five_hour
        if (five && typeof five.used_percentage === 'number' && five.resets_at) {
          fiveHour = addSample(fiveHour, five.used_percentage, five.resets_at, now)
        }
        const scoped = (stdin.model_scoped ?? []).flatMap(w =>
          w.display_name && typeof w.utilization === 'number'
            ? [{ name: w.display_name, percent: w.utilization, resetsAt: w.resets_at ? Math.floor(Date.parse(w.resets_at) / 1000) : null }]
            : [],
        )
        await alertScoped($, scoped, config.usageAlerts)
        // The 7-day window keeps the pace since it began: an hour of work says little about a week.
        const exhaust = config.hasForecast
          ? [
              { label: m('limit.fiveHour'), resetsAt: five?.resets_at, at: paceAt(fiveHour, five?.used_percentage, five?.resets_at, FIVE_HOUR_WINDOW_MS, now) },
              { label: m('limit.sevenDay'), resetsAt: limits?.seven_day?.resets_at, at: exhaustAt(limits?.seven_day?.used_percentage, limits?.seven_day?.resets_at, SEVEN_DAY_WINDOW_MS, now) },
              ...scoped.map(w => ({ label: m('limit.scoped', { name: w.name }), resetsAt: w.resetsAt, at: exhaustAt(w.percent, w.resetsAt, SEVEN_DAY_WINDOW_MS, now) })),
            ].flatMap(({ label, resetsAt, at }) => (at === null || !resetsAt ? [] : [{ label, inMs: at - now, earlyMs: resetsAt * 1000 - at }]))
          : []
        const extrasInput: ExtrasInput = {
          summary: await read($, summary),
          exhaust,
          forecastFormat: config.forecastFormat,
          now,
          todayUsd,
          budgetUsd: config.budgetUsd,
          week: config.hasHistory ? { values: lastDays(days, today, 7), streak: streak(days, today) } : null,
          compactLeft,
          coldCache: coldCacheOf(stdin, config.coldCacheTokens),
          growth: growthOf(await read($, turnLog), config.turnGrowthTokens),
          git: config.gitDirtyWarn > 0 || config.gitAheadWarn > 0 ? await gitCounts(io, stdin.cwd ?? '') : null,
          gitDirtyWarn: config.gitDirtyWarn,
          gitAheadWarn: config.gitAheadWarn,
          columns: fitColumns(),
          style: live.theme.extras,
          // spinner's pet stands in for the theme's mascot below the prompt.
          mascot: config.hasMascot && live.theme.mascot && !pet ? live.theme.mascot[mood(stdin)] : null,
        }
        const extra = extrasLine(extrasInput)
        const all = applyTheme(appendExtras(rows, extra, fitColumns()), live.theme)
        // The pet moves in beside the rows when it fits, and out when it does not.
        const widest = Math.max(0, ...all.map(row => row.reduce((sum, span) => sum + cellWidth(span.text), 0)))
        const wasDocked = await read($, isPetDocked)
        const isDocked = pet !== null && !(await read($, isHidden)).terminal && live.columns !== undefined && dockFits(widest, live.columns, pet.width, wasDocked)
        if (isDocked !== wasDocked) await update($, isPetDocked, () => isDocked)
        live.lastLines = all.map(row => row.map(span => span.text).join(''))
        live.lastError = null
        await update($, lines, () => all)
        const cache = stdin.prompt_cache
        const ttlSeconds = cache?.ttl === '1h' ? 3600 : 300
        // claude-hud's own reading: Claude Code's percent, else the request's tokens.
        const used = getContextUsage(stdin)
        await update($, desk, () =>
          deskOf({
            ...extrasInput,
            items: config.appItems,
            context: !isDesktop && used.size > 0 && used.tokens > 0 ? used : null,
            limits: [
              ...(typeof five?.used_percentage === 'number' ? [{ item: '5h' as const, label: m('limit.fiveHour'), percent: five.used_percentage, resetsAt: five.resets_at ? five.resets_at * 1000 : null }] : []),
              ...(typeof limits?.seven_day?.used_percentage === 'number'
                ? [{ item: '7d' as const, label: m('limit.sevenDay'), percent: limits.seven_day.used_percentage, resetsAt: limits.seven_day.resets_at ? limits.seven_day.resets_at * 1000 : null }]
                : []),
              ...scoped.map(w => ({ item: 'model' as const, label: m('limit.scoped', { name: w.name }), percent: w.percent, resetsAt: w.resetsAt === null ? null : w.resetsAt * 1000 })),
            ],
            cache: cache?.warm && typeof cache.expires_at === 'number' ? { until: cache.expires_at * 1000, warnMs: Math.max(60, ttlSeconds / 5) * 1000 } : null,
            durationMs: stdin.cost?.total_duration_ms ?? null,
            costUsd: stdin.cost?.total_cost_usd ?? null,
            now,
          }),
        )
      } catch (err) {
        live.lastError = err instanceof Error ? `${err.message}\n${err.stack ?? ''}` : String(err)
      } finally {
        live.refreshMs = Date.now() - started
        isRunning = false
      }
      if (isQueued) {
        isQueued = false
        void refresh()
      }
    }

    // The mascot's mood: the quota, the context, whether a tool is running.
    const mood = (stdin: StdinData) => {
      const limits = stdin.rate_limits
      const usage = Math.max(limits?.five_hour?.used_percentage ?? 0, limits?.seven_day?.used_percentage ?? 0)
      const tools = live.transcriptPath ? transcriptData(live.transcriptPath)?.tools ?? [] : []
      return moodOf(stdin.context_window?.used_percentage, usage, tools.some(t => t.status === 'running'))
    }
    // Today's spend into the history, and the store, which other sessions share.
    const recordSpend = async (now: number, todayUsd: number) => {
      const today = localDay(now)
      const usd = Math.round(todayUsd * 100) / 100
      if ((await read($, history))[today] === usd) return
      const stored = ((await $.store.get('history')) ?? {}) as Record<string, number>
      const merged = pruneHistory({ ...stored, [today]: usd }, today, HISTORY_DAYS)
      await $.store.set('history', merged)
      await update($, history, () => merged)
    }

    const kept = await $.store.get('history')
    if (kept && typeof kept === 'object') {
      const today = localDay(await $.clock.now())
      await update($, history, () => pruneHistory(kept as Record<string, number>, today, HISTORY_DAYS))
    }

    const keptTheme = findTheme((await keptRows(prefsOf($), STORE_MOVES)).theme)
    if (keptTheme) useTheme(keptTheme)
    await update($, hiddenSet, () => ({ terminal: !config.isVisible, app: !config.isVisibleApp }))

    // Each name a literal, as `$.env.get` asks; Windows has no /usr/bin/env to list them all.
    const [HOME, USERPROFILE, CLAUDE_CONFIG_DIR, TMPDIR, TEMP, OS, COLUMNS, DEBUG, LANG, LC_ALL, LC_TIME] = await Promise.all(
      [
        $.env.get('HOME'),
        $.env.get('USERPROFILE'),
        $.env.get('CLAUDE_CONFIG_DIR'),
        $.env.get('TMPDIR'),
        $.env.get('TEMP'),
        $.env.get('OS'),
        $.env.get('COLUMNS'),
        $.env.get('DEBUG'),
        $.env.get('LANG'),
        $.env.get('LC_ALL'),
        $.env.get('LC_TIME'),
      ].map(value => value.catch(() => undefined)),
    )
    const hostEnv = { HOME, USERPROFILE, CLAUDE_CONFIG_DIR, TMPDIR, TEMP, OS, COLUMNS, DEBUG, LANG, LC_ALL, LC_TIME }
    await loadHostFacts(io, config.extraCmd, hostEnv)
    // claude-hud sets its language in each pass; the command's description is read before the first.
    await runWithFacts(async () => setLanguage((await loadConfig()).language))
    await $.command.register({ name: 'hud', description: m('cmd.description'), argumentHint: '[off|on [all] | detail | debug | theme [name|next|reset]]', immediate: true })
    // Usage the session already had (a resumed one): alerts now, not after the first measurement.
    const usage = await $.session.usage().catch(() => null)
    if (usage) {
      await alert($, await gaugesOf($, usage), config.contextAlerts, config.usageAlerts)
    }
    $.clock.every(TICK_MS, () => void refresh())
    void refresh()
    // Remote Control turns on and off outside the turn's events (`/remote-control`,
    // `--remote-control` connecting): a cheap read of the session file, a redraw on a change.
    $.clock.every(RC_POLL_MS, async () => {
      const bridge = await remoteControl(io, await $.session.id()).catch(() => live.bridgeSessionId)
      if (bridge !== live.bridgeSessionId) {
        // A new bridge, or none: whoever wrote over the old one is not known to be there.
        await update($, remotes, all => all.filter(r => r.surface !== BRIDGE))
        schedule()
      }
    })

    const result = await next(e)
    await migrateStore(prefsOf($), STORE_MOVES)
    return result
  })

  on('command.run', { command: 'hud' }, async ($, e) => {
    const [verb = '', arg = ''] = e.args.trim().toLowerCase().split(/\s+/)
    if (verb === 'theme') {
      const list = THEMES.map(t => `${t.name}${t.isNerdFont ? '*' : ''} ${t.sample}`).join(' · ')
      const names = THEMES.map(t => t.name).join(', ')
      const at = THEMES.indexOf(live.theme)
      if (!arg) {
        // The engine's dialog offers the next four; "Other" takes any name. Dismissed, or no one to ask (-p): the list.
        const offered = [1, 2, 3, 4].map(i => THEMES[(at + i) % THEMES.length]!.name)
        const answer = await $.ui.ask(m('theme.ask', { name: live.theme.name, list: names }), { options: offered, header: 'HUD theme' }).catch(() => null)
        if (answer === null) return { text: m('theme.list', { name: live.theme.name, list }) }
        const asked = findTheme(answer.trim().split(/\s+/)[0]?.toLowerCase())
        if (!asked) return { text: m('theme.unknown', { name: answer.trim(), list: names }) }
        return setTheme($, asked, schedule)
      }
      // `reset`: the option's default, claude-hud's own look.
      const picked = arg === 'next' ? THEMES[(at + 1) % THEMES.length] : arg === 'reset' ? THEMES[0] : findTheme(arg)
      if (!picked) return { text: m('theme.unknown', { name: arg, list: names }) }
      return setTheme($, picked, schedule)
    }
    if (verb === 'detail') return { text: m((await toggleDetail($)) ? 'pane.opened' : 'pane.closed') }
    // Diagnostics: the stdin the mod built, its last pass and error.
    if (verb === 'debug') {
      const report = { lines: live.lastLines, stdin: live.lastStdin, bridgeSessionId: live.bridgeSessionId, sessionFile: live.sessionFile, error: live.lastError, refreshMs: live.refreshMs, columns: live.columns, facts: factsSummary() }
      return { text: JSON.stringify(report, null, 2) }
    }
    // Where it was typed: Enter at a terminal's prompt, else an app (the desktop's own
    // session, a phone over Remote Control). `all` takes both.
    const here: Side = e.origin.kind === 'composer' && !isHeadless ? 'terminal' : 'app'
    const isAll = verb === 'all' || arg === 'all'
    const sides: Side[] = isAll ? ['terminal', 'app'] : [here]
    const hidden = await setHidden($, verb === 'all' ? '' : verb, sides, schedule)
    const where = m(isAll ? 'where.all' : here === 'terminal' ? 'where.terminal' : 'where.app')

    return { text: m(hidden ? 'cmd.hidden' : 'cmd.shown', { where }) }
  })

  // A button in the prompt footer: what `/hud` alone does. Mode labels other plugins add stay beside it.
  if (config.hasFooterButton) {
    on('ui.render', { component: 'SessionMode' }, async ($, e, next) => {
      // Its own side's switch: pressed in the desktop app, the terminal's HUD stays.
      const side = sideOf(e.surface)
      const hidden = (await read($, isHidden))[side]
      const below = await next(e)
      const { Box, Button } = $.ui.resolve(e)
      return (
        <Box flexDirection="row" alignItems="center" gap={1}>
          <Button key="hud-toggle" plain dimColor={hidden} label="HUD" onPress={() => setHidden($, '', [side], schedule)} />
          {below}
        </Box>
      )
    })
  }

  on('session.attach', async ($, e, next) => {
    if (e.surface === 'desktop' && isHeadless) isDesktop = true
    if (e.surface !== 'terminal') {
      await update($, remotes, all => [...all.filter(r => r.id !== e.clientId), { id: e.clientId, surface: e.surface }])
    }
    schedule()

    return next(e)
  })

  // Remote Control's clients are seen by what they send.
  on('prompt.submit', async ($, e, next) => {
    if (await read($, isPicking)) await update($, isPicking, () => false)
    if (await sawBridge($, e.origin)) schedule()
    // The person is back and typing: the last turn's notification has said its piece.
    if (notice && e.origin.kind === 'composer') {
      const sent = notice
      notice = null
      void sent.then(() => $.ui.cancelNotify(NOTIFY_KEY)).catch(() => {})
    }
    return next(e)
  })
  on('command.run', async ($, e, next) => {
    if (await sawBridge($, e.origin)) schedule()
    if (e.command !== 'model') return next(e)
    // /model: the last step's model is the old one; the session's is shown until the next step.
    const result = await next(e)
    await update($, steps, step => ({ ...step, model: null }))
    schedule()
    return result
  })

  // Remote Control's prompts reach the session as deliveries before they are a prompt.
  on('session.receive', async ($, e, next) => {
    if (await sawBridge($, e.origin)) schedule()
    return next(e)
  })

  // Usage pushed by the engine: the alerts at once, and the gauges redrawn.
  on('session.measure', async ($, e, next) => {
    await alert($, await gaugesOf($, e), config.contextAlerts, config.usageAlerts)
    schedule()
    return next(e)
  })

  // A compaction empties the context: the gauge drops now, not at the next tick.
  on('session.compact', async ($, e, next) => {
    const result = await next(e)
    if (e.agentId === undefined) schedule()
    return result
  })

  // spinner's pet came, went or changed: whether it fits is decided again.
  on('state.set', { plugin: 'spinner', key: 'dock' }, async ($, e, next) => {
    const result = await next(e)
    schedule()
    return result
  })

  // A click on the pet drawn here: spinner counts it as a pat.
  on('ui.message', async ($, e, next) => {
    if ((e.data as { pat?: unknown } | null)?.pat === true) await update($, petPats, n => n + 1)
    return next(e)
  })

  on('session.detach', async ($, e, next) => {
    await update($, remotes, all => all.filter(r => r.id !== e.clientId))
    schedule()

    return next(e)
  })

  // Tool time and errors, read from the conversation's rows (kit/calls): a `tool.call` hook would stand in every call's way.
  on('session.append', { door: 'response' }, async ($, e, next) => {
    const kept = await next(e)
    if (calls.started(e, Date.now()).length > 0) schedule()

    return kept
  })

  on('session.append', { door: 'tool-result' }, async ($, e, next) => {
    const kept = await next(e)
    // A Code Mode script (REPL) is counted, the Poll waiting on it is not.
    const ended = calls.ended(e, Date.now()).filter(call => call.tool === 'REPL' || !PLUMBING.has(call.tool))
    if (ended.length === 0) return kept
    await update($, tools, all => {
      const next_ = { ...all }
      for (const call of ended) {
        const was = next_[call.tool] ?? { count: 0, totalMs: 0, errors: 0 }
        // A script's own time is not known: it is dispatched at once and read later. Its calls
        // come once it has run, seconds late: counted as the script's, with no time of their own.
        const isUntimed = call.isSynthetic || call.tool === 'REPL'
        next_[call.tool] = {
          count: was.count + 1,
          totalMs: was.totalMs + (isUntimed ? 0 : call.endedAt - call.at),
          errors: was.errors + (call.isError ? 1 : 0),
          ...(call.isSynthetic || was.scripted ? { scripted: (was.scripted ?? 0) + (call.isSynthetic ? 1 : 0) } : {}),
        }
      }
      return next_
    })
    schedule()

    return kept
  })

  on('turn.step', async function* ($, e, next) {
    const started = Date.now()
    const result = yield* next(e)
    const elapsed = Date.now() - started
    const usage = result.usage
    await update($, steps, step =>
      e.agentId
        ? { ...step, apiDurationMs: step.apiDurationMs + elapsed }
        : {
            model: e.model,
            effort: e.effort === undefined ? step.effort : String(e.effort),
            apiDurationMs: step.apiDurationMs + elapsed,
            currentUsage: usage
              ? {
                  input_tokens: usage.input_tokens,
                  output_tokens: usage.output_tokens,
                  cache_creation_input_tokens: usage.cache_creation_input_tokens,
                  cache_read_input_tokens: usage.cache_read_input_tokens,
                }
              : step.currentUsage,
            // The request's start is when the main thread's prompt cache was last used.
            lastRequestAt: started,
          },
    )
    schedule()

    return result
  })

  // What the main loop's turn about to run starts from, for its row in `/hud detail`.
  on('turn.start', async ($, e, next) => {
    if (e.agentId !== undefined) return next(e)
    compaction = null
    const usage = await $.session.usage().catch(() => null)
    await update($, turnStart, () => ({ usd: usage?.cost?.usd ?? null, tokens: usage?.context.tokens ?? null }))
    return next(e)
  })

  on('turn.complete', async ($, e, next) => {
    schedule()
    if (e.agentId !== undefined) return next(e)
    const start = await read($, turnStart)
    if (start) {
      const usage = await $.session.usage().catch(() => null)
      const usd = usage?.cost?.usd
      const tokens = usage?.context.tokens
      await update($, turnStart, () => null)
      await update($, turnLog, log => [
        ...log.slice(-(TURN_LOG_SIZE - 1)),
        {
          n: (log[log.length - 1]?.n ?? 0) + 1,
          durationMs: e.durationMs,
          usd: usd !== undefined && start.usd !== null ? usd - start.usd : null,
          tokens: tokens !== undefined && start.tokens !== null ? tokens - start.tokens : null,
        },
      ])
    }
    if (e.isAborted) return next(e)

    if (config.notifyMs > 0 && e.durationMs >= config.notifyMs && e.reason === 'answer') {
      $.ui.toast(m('turn.done', { d: formatDuration(e.durationMs) }))
      // And by the person's own notification channel, for when they have looked away.
      // Keyed, so a client holds one at a time: the next long turn's replaces it.
      notice = $.ui.notify(m('turn.done', { d: formatDuration(e.durationMs) }), { title: 'Claude Code', key: NOTIFY_KEY }).catch(() => {})
      if (config.hasChime) void $.audio.play({ base64: chimeWav(), mime: 'audio/wav' }).catch(() => {})
    }
    const count = await update($, turns, n => n + 1)
    // While the model keeps a task list with work left, the list already says what it is doing
    // (Claude Code draws it, and so does the todos line): no fork, and an older line steps aside.
    const todos = live.transcriptPath ? transcriptData(live.transcriptPath)?.todos ?? [] : []
    const hasPlan = todos.some(t => t.status !== 'completed')
    if (hasPlan && (await read($, summary)) !== null) {
      await update($, summary, () => null)
      schedule()
    }
    if (config.summaryEvery > 0 && !hasPlan && !isSummarizing && (count === 1 || count % config.summaryEvery === 0)) {
      isSummarizing = true
      // Not awaited: the fork reads the conversation from the prompt cache while the person reads the answer.
      void $.model
        .fork({ prompt: summaryPrompt() })
        .then(async reply => {
          const line = reply.isAnswered ? cleanSummary(reply.text) : null
          if (line) {
            await update($, summary, () => line)
            schedule()
          }
        })
        .catch(() => {})
        .finally(() => {
          isSummarizing = false
        })
    }

    return next(e)
  })

  const trackWidth = (columns: number | undefined) => {
    if (columns && columns !== live.columns) {
      live.columns = columns
      schedule()
    }
  }

  // A picker (`/` commands, `@` files) opens above the band: the band steps aside meanwhile.
  on('prompt.edit', async ($, e, next) => {
    const box = await next(e)
    const isOpen = isPickerOpen(box.text, box.cursor)
    if ((await read($, isPicking)) !== isOpen) await update($, isPicking, () => isOpen)
    return box
  })
  // A change no key made (a history recall, a clear, a fill) opens or closes one too.
  on('prompt.change', async ($, e, next) => {
    const isOpen = isPickerOpen(e.text, e.cursor)
    if ((await read($, isPicking)) !== isOpen) await update($, isPicking, () => isOpen)
    return next(e)
  })

  // The band's rows in one order (kit/band).
  on('ui.render', { component: 'AbovePromptList' }, async ($, e, next) => {
    const rows = bandOrder(e.props.rows)
    return next({ ...e, props: { ...e.props, rows } })
  })

  // Above the prompt; on a remote surface too when the HUD sits below it, as the desktop
  // app raises no PromptHint (nor does the phone or the editor).
  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    if (config.position !== 'above' && e.surface === 'terminal') return next(e)
    // Two cells in, as the engine indents the lines under the prompt. Below a terminal's
    // prompt the terminal's width is the one the rows are fitted to.
    if (config.position === 'above' || isHeadless) trackWidth(e.props.bodyColumns - 2)
    if (e.props.hasSurvey || (await read($, isHidden))[sideOf(e.surface)] || (await read($, isPicking))) return next(e)
    // A remote surface draws in its own type: the readings as words, not the terminal's rows.
    if (e.surface !== 'terminal') {
      const shown = await read($, desk)
      if (shown.gauges.length === 0 && shown.notes.length === 0) return next(e)
      const ui = $.ui.resolve(e)
      // The phone draws no pane: no button that opens one there.
      const onDetail = e.surface === 'mobile' ? undefined : () => void toggleDetail($)
      return drawDesk({ ...ui, Svg: 'Svg' in ui ? ui.Svg : undefined }, shown, await next(e), onDetail)
    }
    const rows = await read($, lines)
    if (rows.length === 0) return next(e)

    return drawRows($.ui.resolve(e), rows, await next(e), 2)
  })

  if (config.position === 'below') {
    // Under the prompt, where the statusline sat: the HUD, then the engine's hint line.
    on('ui.render', { component: 'PromptHint' }, async ($, e, next) => {
      if (e.surface !== 'terminal') return next(e)
      // The engine sets the hint line two cells in from either side, and the rows with it.
      trackWidth(e.viewport ? e.viewport.columns - 4 : undefined)
      const rows = await read($, lines)
      if (rows.length === 0 || (await read($, isHidden)).terminal) {
        return next(e)
      }
      const ui = $.ui.resolve(e)
      const pet = (await read($, isPetDocked)) ? await read($, petDock) : null
      if (!pet || !('Client' in ui)) return drawRows(ui, rows, await next(e))

      const { Box } = ui
      return (
        <Box flexDirection="row">
          <Box flexDirection="column" flexGrow={1} flexShrink={0}>
            {drawRows(ui, rows, await next(e))}
          </Box>
          {drawPet(ui, pet, 'pet')}
        </Box>
      )
    })
  }

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    // Read so the pane redraws with the HUD: the transcript's agents and todos change with it.
    await read($, lines)
    const transcript = live.transcriptPath ? transcriptData(live.transcriptPath) : null
    const now = await $.clock.now()
    return drawPane($.ui.resolve(e), {
      tools: await read($, tools),
      turns: await read($, turnLog),
      agents: transcript?.agents ?? [],
      todos: transcript?.todos ?? [],
      history: await read($, history),
      today: localDay(now),
      budgetUsd: config.budgetUsd,
      now: Date.now(),
    })
  })
}
