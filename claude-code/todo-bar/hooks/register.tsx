// The task list's progress above the prompt, read from the calls the model
// already makes (TodoWrite, TaskCreate, TaskUpdate) once they have run: no tool
// of its own, nothing in the prompt, no call refused, no tokens.
import { atom, derive, read, update } from 'claude-code'
import type { Elements, EngineInterface, Register, RenderElement } from 'claude-code'

import type { Agent, Board } from '../types'
import { addTask, bar, countAgent, countCall, elapsed, formatDuration, fromTodos, progress, updateTask } from './board'
import { readConfig } from './config'
import type { Config } from './config'
import { m, setLang } from './i18n'
import { createFold, isPickerOpen, stackAbove, spaceBand, bandOrder } from './kit/band'
import { PLUMBING, createCalls, resultOf } from './kit/calls'
import { resolveLanguage } from './kit/lang'
import { persist, switchArg } from './kit/prefs'
import type { Prefs } from './kit/prefs'

const board = atom({ plugin: 'todo-bar', key: 'board' } as const, null as Board | null)
// Set this session by `/todos` or session.start; null in a session resumed or
// cleared, which gets no session.start: `isHidden` is the `visible` row's then.
const hiddenSet = atom({ plugin: 'todo-bar', key: 'isHidden' } as const, null as boolean | null)
// The `visible` row's, set in register.
let isRowHidden = false
const isHidden = derive([hiddenSet], set => set ?? isRowHidden)
// True while a picker is open above the band (see kit/band).
const isPicking = atom({ plugin: 'todo-bar', key: 'isPicking' } as const, false)
// The main thread's subagents still at work, oldest first.
const agents = atom({ plugin: 'todo-bar', key: 'agents' } as const, [] as Agent[])
// The clock as the band last read it: moved on while a task runs, so its time keeps up.
const tick = atom({ plugin: 'todo-bar', key: 'tick' } as const, 0)
// The band collapsed on every surface it draws on (ctrl+x ctrl+a): the clock's tick waits.
const fold = createFold()

/** How long a finished list shows its time before the band folds away. */
export const FINISH_MS = 8000
// Each session's board is kept in the store, so a resumed session finds it; the newest few sessions.
const SAVED = 'board:'
const KEEP_SESSIONS = 20
const TOOLS = new Set(['TodoWrite', 'TaskCreate', 'TaskUpdate'])
// Calls the model has made and not yet seen answered.
const calls = createCalls()
// The main thread's Agent calls whose subagent has not started yet, oldest first.
const spawning: { callId: string; description: string; type: string }[] = []
const AGENT_TOOLS = new Set(['Agent', 'Task'])
const MAX_SPAWNING = 20
const MARK = { pending: '○', in_progress: '●', completed: '✓' } as const
/** How often the running task's time is redrawn. */
const TICK_MS = 30_000
/** Where an agent's loop no longer runs. */
const DONE = new Set(['completed', 'failed', 'killed'])
/** Subagent rows under the running task; the rest are counted on one more. */
const AGENT_ROWS = 3

/** When an agent started, as Claude Code's list says (`startTime`), never ahead of `now`; `now` where it does not say. */
function startOf(startTime: unknown, now: number): number {
  return typeof startTime === 'number' && Number.isFinite(startTime) && startTime > 0 ? Math.min(startTime, now) : now
}

/** The subagents' tokens, read again from Claude Code's list as the band's clock ticks. */
async function noteAgents($: EngineInterface): Promise<void> {
  const listed = await $.agent.list().catch(() => null)
  if (!listed) return
  const tokens = new Map(listed.map(a => [a.id, a.tokenCount]))
  const was = await read($, agents)
  if (!was.some(a => typeof tokens.get(a.id) === 'number' && tokens.get(a.id) !== a.tokens)) return
  await update($, agents, list => list.map(a => (typeof tokens.get(a.id) === 'number' ? { ...a, tokens: tokens.get(a.id) } : a)))
}

/** 812, 12.3k, 1.2M: a token count in a few cells. */
function formatTokens(n: number): string {
  if (n < 1000) return String(n)
  if (n < 1_000_000) return `${(n / 1000).toFixed(n < 10_000 ? 1 : 0)}k`
  return `${(n / 1_000_000).toFixed(1)}M`
}

/** The kit's hold on this mod's store and `/config` rows. */
function prefsOf($: EngineInterface): Prefs {
  return {
    kept: key => $.store.get(key),
    forget: key => $.store.delete(key),
    write: (field, value) => $.config.set({ key: `todo-bar.${field}`, value }),
  }
}

/** Sets the board, keeps it for a resume, and folds a finished one after FINISH_MS. */
async function setBoard($: EngineInterface, next: Board | null): Promise<void> {
  const was = await read($, board)
  await update($, board, () => next)
  const key = SAVED + (await $.session.id())
  if (next === null) await $.store.delete(key)
  else {
    await $.store.set(key, next)
    const keys = (await $.store.keys()).filter(k => k.startsWith(SAVED))
    for (const old of keys.slice(0, Math.max(0, keys.length - KEEP_SESSIONS))) await $.store.delete(old)
  }
  const doneAt = next?.doneAt ?? null
  if (doneAt !== null && was?.doneAt !== doneAt) {
    $.clock.after(FINISH_MS, async () => {
      const now = await read($, board)
      if (now?.doneAt === doneAt && !now.isFolded) await update($, board, () => ({ ...now, isFolded: true }))
    })
  }
}

/** `/todos` alone: every task with its mark, how long it ran and the tool calls it took. */
async function listing($: EngineInterface): Promise<string> {
  const now = await read($, board)
  if (!now) return m('cmd.none')
  const { done, total } = progress(now)
  const at = await $.clock.now()
  const line = (i: Board['items'][number]) => {
    const ran = elapsed(i, at)
    const facts = [
      ran === null ? '' : formatDuration(ran),
      i.calls ? m('cmd.calls', { n: i.calls }) : '',
      i.agents ? m('cmd.agents', { n: i.agents }) : '',
    ].filter(Boolean)
    return `${MARK[i.status]} ${i.title}${facts.length > 0 ? `  ${facts.join(' · ')}` : ''}`
  }
  return [m('cmd.header', { done, total }), ...now.items.map(line)].join('\n')
}

export const register: Register = (on, options) => {
  const config = readConfig(options)
  isRowHidden = !config.isVisible

  on('session.start', async ($, e, next) => {
    const settings = (await $.settings.read().catch(() => ({}))) as { language?: unknown }
    const locale = await Promise.all([
      $.env.get('LC_ALL').catch(() => undefined),
      $.env.get('LC_MESSAGES').catch(() => undefined),
      $.env.get('LANG').catch(() => undefined),
    ])
    setLang(resolveLanguage(config.language, settings.language, locale))
    await $.command.register({ name: 'todos', description: m('cmd.description'), argumentHint: '[off|on]' })
    await update($, hiddenSet, () => !config.isVisible)
    // A reload keeps the session's state; a resumed session finds its board in the store.
    if ((await read($, board)) === null) {
      const kept = (await $.store.get(SAVED + (await $.session.id()))) as Board | undefined
      if (kept && Array.isArray(kept.items)) await update($, board, () => (kept.doneAt !== null ? { ...kept, isFolded: true } : kept))
    }
    await update($, tick, () => 0)
    $.clock.every(TICK_MS, async () => {
      const now = await read($, board)
      const isBusy = now && now.doneAt === null && now.items.some(i => i.status === 'in_progress')
      if (fold.isFolded()) return
      const working = await read($, agents)
      if (isBusy || working.length > 0) {
        if (working.length > 0) await noteAgents($)
        const at = await $.clock.now()
        await update($, tick, () => at)
      }
    })
    return next(e)
  })

  // A subagent the main thread starts: a row under the running task, which counts it.
  // Heard at SubagentStart (`agent.spawn` would keep Code Mode off), named by the main
  // thread's Agent call it answers. A Code Mode script's Agent call comes as a row only
  // once the script has run, so a start no call is waiting for is named by the engine's
  // list, where the main loop started it; a subagent's own subagent, a plugin's and a
  // workflow's (no list names those) get no row.
  on('classic.SubagentStart', async ($, e, next) => {
    const done = await next(e)
    if (!e.agent_id) return done
    const id = e.agent_id
    const at = spawning.findIndex(s => s.type === e.agent_type)
    const call = spawning.splice(at === -1 ? 0 : at, 1)[0]
    const listed = ((await $.agent.list().catch(() => null)) ?? []).find(a => a.id === id)
    const description = call?.description ?? (listed && listed.parentId === undefined && listed.spawnedBy === undefined ? listed.description : undefined)
    if (description === undefined) return done
    const now = await $.clock.now()
    const agent = { id, title: oneLine(description) || e.agent_type, type: e.agent_type, startedAt: startOf(listed?.startTime, now), tool: null, calls: 0 }
    await update($, agents, list => [...list.filter(a => a.id !== id), agent])
    const was = await read($, board)
    if (was && was.doneAt === null) {
      const counted = countAgent(was)
      if (counted !== was) await setBoard($, counted)
    }
    return done
  })

  // A subagent's row ends with its turn. At the main turn's end, a row whose agent
  // the engine no longer runs (killed, interrupted, ended across a reload) goes too.
  on('turn.complete', async ($, e, next) => {
    if (e.agentId !== undefined) {
      const id = e.agentId
      if ((await read($, agents)).some(a => a.id === id)) await update($, agents, list => list.filter(a => a.id !== id))
    } else if ((await read($, agents)).length > 0) {
      const listed = await $.agent.list().catch(() => null)
      if (listed) {
        const live = new Set(listed.filter(a => !DONE.has(a.status)).map(a => a.id))
        await update($, agents, list => list.filter(a => live.has(a.id)))
      }
    }
    return next(e)
  })

  // Calls read from the conversation's rows (kit/calls), not `tool.call`, which would keep Code Mode off.
  // A subagent's call names the tool on its row, as it starts.
  on('session.append', { door: 'response' }, async ($, e, next) => {
    const kept = await next(e)
    for (const call of calls.started(e, 0)) {
      const id = call.agentId
      if (id === undefined && AGENT_TOOLS.has(call.tool) && !call.isSynthetic) {
        spawning.push({ callId: call.id, description: String(call.input.description ?? ''), type: String(call.input.subagent_type ?? 'general-purpose') })
        spawning.splice(0, Math.max(0, spawning.length - MAX_SPAWNING))
      }
      if (id === undefined || PLUMBING.has(call.tool)) continue
      if ((await read($, agents)).some(a => a.id === id)) {
        await update($, agents, list => list.map(a => (a.id === id ? { ...a, tool: call.tool, calls: a.calls + 1 } : a)))
      }
    }
    return kept
  })

  // The main thread's list, once the call has run; a refused or failed call changes nothing.
  on('session.append', { door: 'tool-result' }, async ($, e, next) => {
    const kept = await next(e)
    for (const call of calls.ended(e, 0)) {
      // An Agent call that failed or was refused starts no subagent: no start may claim it.
      if (call.isError && AGENT_TOOLS.has(call.tool)) {
        const at = spawning.findIndex(s => s.callId === call.id)
        if (at !== -1) spawning.splice(at, 1)
      }
      if (call.agentId !== undefined || call.isDenied || PLUMBING.has(call.tool)) continue
      // Another tool's call counts toward the running task; the count is saved with the board's next change.
      if (!TOOLS.has(call.tool)) {
        const was = await read($, board)
        if (was && was.doneAt === null) {
          const counted = countCall(was)
          if (counted !== was) await update($, board, () => counted)
        }
        continue
      }
      if (call.isError) continue
      const input = call.input
      if (call.tool === 'TodoWrite') {
        await setBoard($, fromTodos(await read($, board), input.todos, await $.clock.now()))
      } else if (call.tool === 'TaskCreate') {
        // The new task's id is in what the tool stored, which the session has a tick later.
        $.clock.after(0, async () => {
          const task = resultOf(await $.session.messages(), call.id) as { task?: { id?: unknown } } | undefined
          const id = task?.task?.id
          if (typeof id !== 'string') return
          const made = { id, subject: String(input.subject ?? ''), activeForm: typeof input.activeForm === 'string' ? input.activeForm : undefined }
          await setBoard($, addTask(await read($, board), made, await $.clock.now()))
        })
      } else if (typeof input.taskId === 'string') {
        const change = {
          taskId: input.taskId,
          status: typeof input.status === 'string' ? input.status : undefined,
          subject: typeof input.subject === 'string' ? input.subject : undefined,
          activeForm: typeof input.activeForm === 'string' ? input.activeForm : undefined,
        }
        const was = await read($, board)
        const changed = updateTask(was, change, await $.clock.now())
        if (changed !== was) await setBoard($, changed)
      }
    }
    return kept
  })

  on('command.run', { command: 'todos' }, async ($, e) => {
    const arg = e.args.trim().toLowerCase()
    if (arg !== 'off' && arg !== 'on') return { text: await listing($) }
    const was = await read($, isHidden)
    const hidden = await update($, hiddenSet, () => switchArg(arg, was))
    if (hidden !== was) await persist(prefsOf($), 'visible', !hidden)
    return { text: m(hidden ? 'cmd.hidden' : 'cmd.shown') }
  })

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
  on('prompt.submit', async ($, e, next) => {
    if (await read($, isPicking)) await update($, isPicking, () => false)
    return next(e)
  })

  // The band's rows in one order, and a blank row between the transcript and the band,
  // added by whichever mod's row is first (kit/band).
  on('ui.render', { component: 'AbovePromptList' }, async ($, e, next) => {
    const rows = bandOrder(e.props.rows)
    return spaceBand($.ui.resolve(e), await next({ ...e, props: { ...e.props, rows } }), { ...e.props, rows }, e.surface, 'todo-bar')
  })

  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    // The desktop app draws the plan and the running tasks itself, beside the transcript.
    if (e.surface === 'desktop') return next(e)
    fold.note(e.surface, e.props.isCollapsed)
    if (e.props.hasSurvey || (await read($, isHidden)) || (await read($, isPicking))) return next(e)
    const now = await read($, board)
    const running = config.hasAgents ? await read($, agents) : []
    // No list to show (none was written, as in Code Mode, or it folded away): the subagents at work alone.
    const isListed = now !== null && !now.isFolded
    if (!isListed && running.length === 0) return next(e)
    const ui = $.ui.resolve(e)
    // Two cells in, as kit/band indents the band.
    await read($, tick)
    // A press on a subagent's type shows its transcript, as picking it from the tasks list does.
    const view = (agentId: string) => void $.ui.view({ agentId })
    const at = await $.clock.now()
    const drawn = isListed ? drawBoard(ui, now, running, e.props.bodyColumns - 2, config, at, view) : <ui.Box flexDirection="column">{drawAgents(ui, running, at, view, false)}</ui.Box>
    return stackAbove(ui, drawn, await next(e), e.surface)
  })
}

const oneLine = (s: string) => s.replace(/\s+/g, ' ').trim()

/** The band: the running task, a bar, the count; its subagents at work; then what comes next. Finished: a check and the time it took. */
function drawBoard(
  ui: Pick<Elements['terminal'], 'Box' | 'Text' | 'Button'>,
  now: Board,
  running: Agent[],
  columns: number,
  config: Config,
  at: number,
  view: (agentId: string) => void,
): RenderElement {
  const { Box, Button, Text } = ui
  const { done, total, current, isRunning, next } = progress(now)
  const pct = total === 0 ? 0 : Math.round((done / total) * 100)
  const count = `${done}/${total} ${String(pct).padStart(3)}%`
  const width = Math.max(8, Math.min(30, Math.floor(columns * 0.3)))
  const { filled, empty } = bar(done, total, width)

  if (now.doneAt !== null) {
    return (
      <Box flexDirection="row" columnGap={1}>
        <Text color="success" bold>✓</Text>
        <Text color="success">{m('band.done')}</Text>
        <Text color="success">{filled}</Text>
        <Text>{`${done}/${total}`}</Text>
        <Text dimColor>{m('band.took', { d: formatDuration(now.doneAt - now.startedAt) })}</Text>
      </Box>
    )
  }
  const label = current ? (isRunning ? current.active : current.title) : ''
  // The running task's time from its first minute; yellow once it passes slowMinutes.
  const ran = isRunning && current ? elapsed(current, at) : null
  const isSlow = ran !== null && config.slowMinutes > 0 && ran >= config.slowMinutes * 60_000
  return (
    <Box flexDirection="column">
      <Box flexDirection="row" columnGap={1}>
        <Text color={isRunning ? 'ide' : undefined} dimColor={!isRunning}>{isRunning ? MARK.in_progress : MARK.pending}</Text>
        <Box flexGrow={1} flexShrink={1}>
          <Text wrap="truncate-end" dimColor={!isRunning}>{label}</Text>
        </Box>
        {ran !== null && ran >= 60_000 ? (
          <Box flexShrink={0}>
            <Text color={isSlow ? 'warning' : undefined} dimColor={!isSlow}>{formatDuration(ran)}</Text>
          </Box>
        ) : null}
        <Box flexShrink={0}>
          <Text>
            <Text color="ide">{filled}</Text>
            <Text dimColor>{empty}</Text>
          </Text>
        </Box>
        <Box flexShrink={0}>
          <Text>{count}</Text>
        </Box>
      </Box>
      {drawAgents(ui, running, at, view, true)}
      {config.hasNext && next.length > 0 ? (
        <Box paddingLeft={2}>
          <Text dimColor wrap="truncate-end">{m('band.next') + next.slice(0, 2).map(i => i.title).join(' · ')}</Text>
        </Box>
      ) : null}
    </Box>
  )
}

/** The subagents at work, a row each, the rest counted on one more: under the running task (`isUnder`), or alone. */
function drawAgents(
  ui: Pick<Elements['terminal'], 'Box' | 'Text' | 'Button'>,
  running: Agent[],
  at: number,
  view: (agentId: string) => void,
  isUnder: boolean,
): RenderElement[] {
  const { Box, Button, Text } = ui
  const indent = isUnder ? 2 : 0
  const mark = isUnder ? '↳' : MARK.in_progress
  const rows: RenderElement[] = running.slice(0, running.length > AGENT_ROWS ? AGENT_ROWS - 1 : AGENT_ROWS).map(a => {
    const ran = at - a.startedAt
    return (
      <Box key={a.id} flexDirection="row" columnGap={1} paddingLeft={indent}>
        <Text color="merged">{mark}</Text>
        <Box flexShrink={0}>
          <Button key={`view-${a.id}`} plain onPress={() => view(a.id)}>
            <Text color="merged">{a.type}</Text>
          </Button>
        </Box>
        <Box flexGrow={1} flexShrink={1}>
          <Text wrap="truncate-end">{a.title}</Text>
        </Box>
        {a.tool ? (
          <Box flexShrink={0}>
            <Text dimColor>{a.tool}</Text>
          </Box>
        ) : null}
        {a.tokens ? (
          <Box flexShrink={0}>
            <Text dimColor>{`${formatTokens(a.tokens)} tokens`}</Text>
          </Box>
        ) : null}
        {ran >= 60_000 ? (
          <Box flexShrink={0}>
            <Text dimColor>{formatDuration(ran)}</Text>
          </Box>
        ) : null}
      </Box>
    )
  })
  if (running.length > AGENT_ROWS) {
    rows.push(
      <Box key="more-agents" paddingLeft={indent}>
        <Text dimColor>{`${mark} ${m('band.moreAgents', { n: running.length - (AGENT_ROWS - 1) })}`}</Text>
      </Box>,
    )
  }
  return rows
}
