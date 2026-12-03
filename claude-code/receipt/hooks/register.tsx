// What the last turn did, in a band above the prompt once it ends, and a toast
// when the main thread goes in circles. Read from the turn's own tool calls
// once they have run: no tool of its own, nothing in the prompt, no tokens.
import { atom, derive, read, update } from 'claude-code'
import type { Elements, EngineInterface, Register, RenderElement } from 'claude-code'

import type { Receipt, Step } from '../types'
import { readConfig } from './config'
import { m, setLang } from './i18n'
import { isPickerOpen, stackAbove, spaceBand, bandOrder } from './kit/band'
import { PLUMBING, createCalls, resultOf } from './kit/calls'
import { resolveLanguage } from './kit/lang'
import { persist, switchArg } from './kit/prefs'
import type { Prefs } from './kit/prefs'
import { EDITS, NO_WATCH, addCall, finish, formatDuration, isEmpty, isReadOnlyCommand, newReceipt, totals, watchCall } from './ledger'
import type { Alert } from './ledger'

const receipt = atom({ plugin: 'receipt', key: 'receipt' } as const, null as Receipt | null)
const watch = atom({ plugin: 'receipt', key: 'watch' } as const, NO_WATCH)
// Calls the model has made and not yet seen answered.
const calls = createCalls()
// The band shows between turns, for a turn that used a tool.
const isShown = atom({ plugin: 'receipt', key: 'isShown' } as const, false)
// Set this session by `/receipt` or session.start; null in a session resumed or
// cleared, which gets no session.start: `isHidden` is the `visible` row's then.
const hiddenSet = atom({ plugin: 'receipt', key: 'isHidden' } as const, null as boolean | null)
// The `visible` row's, set in register.
let isRowHidden = false
const isHidden = derive([hiddenSet], set => set ?? isRowHidden)
// True while a picker is open above the band (see kit/band).
const isPicking = atom({ plugin: 'receipt', key: 'isPicking' } as const, false)
// The replay pane: the edit it shows, and whether it is open (the band steps aside meanwhile).
const replayAt = atom({ plugin: 'receipt', key: 'replayAt' } as const, 0)
const isReplaying = atom({ plugin: 'receipt', key: 'isReplaying' } as const, false)

const PANE = 'receipt-replay'
// Rows the pane takes besides the diff: the header, the file, the buttons and the gaps.
const PANE_CHROME = 6

const SEP = ' · '

/** The kit's hold on this mod's store and `/config` rows. */
function prefsOf($: EngineInterface): Prefs {
  return {
    kept: key => $.store.get(key),
    forget: key => $.store.delete(key),
    write: (field, value) => $.config.set({ key: `receipt.${field}`, value }),
  }
}

function alertText(alert: Alert): string {
  return alert.kind === 'repeat' ? m('alert.repeat', { n: alert.n, label: alert.label }) : m('alert.flip', { n: alert.n, path: alert.path })
}

/** The receipt's headline: how the turn went and how long it took (so far, while it runs). */
function headline(r: Receipt, now: number): string {
  if (r.durationMs === null) return m('band.running', { d: formatDuration(now - r.startedAt) })
  const d = formatDuration(r.durationMs)
  return r.reason === 'aborted' ? m('band.aborted', { d }) : r.reason === 'answer' ? m('band.answer', { d }) : m('band.error', { d })
}

type Segment = { text: string; color?: string }

/** The counts after the headline, each only when it has something to say; a count may be several segments. */
function counts(r: Receipt, flagUnverified: boolean): Segment[][] {
  const parts: Segment[][] = []
  if (r.files.length > 0) {
    const { added, removed } = totals(r)
    const lines: Segment[] = []
    if (added > 0) lines.push({ text: `+${added}`, color: 'green' })
    if (removed > 0) lines.push({ text: `${added > 0 ? ' ' : ''}−${removed}`, color: 'red' })
    parts.push([{ text: `${m('band.edited', { n: r.files.length })}${lines.length > 0 ? ' ' : ''}` }, ...lines])
  }
  if (r.commands > 0) parts.push([{ text: m('band.commands', { n: r.commands }) }])
  if (r.failed.length > 0) parts.push([{ text: m('band.failed', { n: r.failed.length }), color: 'red' }])
  if (r.reads > 0) parts.push([{ text: m('band.reads', { n: r.reads }) }])
  if (r.agents > 0) parts.push([{ text: m('band.agents', { n: r.agents }) }])
  if (r.warnings.length > 0) parts.push([{ text: `⚠ ${r.warnings.length}`, color: 'yellow' }])
  if (flagUnverified && r.isUnverified) parts.push([{ text: m('band.unverified'), color: 'yellow' }])
  return parts
}

const plain = (part: Segment[]) => part.map(s => s.text).join('')

/** `/receipt` alone: the headline, then every file, failed command and warning. */
async function listing($: EngineInterface, flagUnverified: boolean): Promise<string> {
  const r = await read($, receipt)
  if (!r) return m('cmd.none')
  const lines = [[headline(r, await $.clock.now()), ...counts(r, flagUnverified).map(plain)].join(SEP)]
  if (r.files.length > 0) {
    lines.push('', m('list.files'))
    for (const f of r.files) lines.push(`  ${f.path}  +${f.added} −${f.removed}${f.isNew ? `  ${m('list.new')}` : ''}`)
  }
  if (r.failed.length > 0) lines.push('', m('list.failed'), ...r.failed.map(c => `  ✗ ${c}`))
  if (r.warnings.length > 0) lines.push('', m('list.warnings'), ...r.warnings.map(w => `  ⚠ ${w}`))
  if (flagUnverified && r.isUnverified) lines.push('', `⚠ ${m('list.unverified')}`)
  if ((r.steps ?? []).length > 0) lines.push('', m('list.replay'))
  return lines.join('\n')
}

/** Opens the replay on the turn's first edit; false when the last turn changed no file. */
async function openReplay($: EngineInterface): Promise<boolean> {
  const r = await read($, receipt)
  if (!r || (r.steps ?? []).length === 0) return false
  await update($, replayAt, () => 0)
  // A band Button pressed holds the keys: the band steps aside first, so the pane can take them.
  await update($, isReplaying, () => true)
  await $.clock.sleep(150)
  try {
    await $.ui.open({ id: PANE, title: m('replay.title'), focus: true, closeOnEscape: true })
  } catch (err) {
    await update($, isReplaying, () => false)
    throw err
  }
  return true
}

export const register: Register = (on, options) => {
  const config = readConfig(options)
  isRowHidden = !config.isVisible
  const rules = { repeatFailures: config.repeatFailures, flipFlops: config.flipFlops }

  on('session.start', async ($, e, next) => {
    const settings = (await $.settings.read().catch(() => ({}))) as { language?: unknown }
    const locale = await Promise.all([
      $.env.get('LC_ALL').catch(() => undefined),
      $.env.get('LC_MESSAGES').catch(() => undefined),
      $.env.get('LANG').catch(() => undefined),
    ])
    setLang(resolveLanguage(config.language, settings.language, locale))
    await $.command.register({ name: 'receipt', description: m('cmd.description'), argumentHint: '[replay|off|on]' })
    await update($, hiddenSet, () => !config.isVisible)
    return next(e)
  })

  // Only the main loop raises turn.start: a new receipt, and the last one leaves the band.
  on('turn.start', async ($, e, next) => {
    const now = await $.clock.now()
    await update($, receipt, () => newReceipt(e.turnId, now))
    await update($, watch, () => NO_WATCH)
    await update($, isShown, () => false)
    return next(e)
  })

  // Every call of the turn once it has run, its subagents' included; a refused call did nothing.
  // Read from the conversation's rows (kit/calls), not `tool.call`, which would keep Code Mode off.
  on('session.append', { door: 'response' }, async ($, e, next) => {
    const kept = await next(e)
    calls.started(e, 0)
    return kept
  })

  on('session.append', { door: 'tool-result' }, async ($, e, next) => {
    const kept = await next(e)
    const ended = calls.ended(e, 0).filter(call => !call.isDenied && !PLUMBING.has(call.tool))
    if (ended.length === 0) return kept
    // What an edit stored (its patch) the session has a tick later; the calls go in in order.
    $.clock.after(0, async () => {
      const needs = ended.some(call => EDITS.has(call.tool) && !call.isError)
      const messages = needs ? await $.session.messages().catch(() => []) : []
      const cwd = await $.session.cwd().catch(() => '')
      for (const ran of ended) {
        const was = await read($, receipt)
        // A Code Mode script's calls can come once its turn has ended (it awaited a
        // background subagent), before the next turn starts: they are that turn's.
        if (!was || (was.durationMs !== null && !ran.isSynthetic)) continue
        const command = ran.input.command
        const call = {
          tool: ran.tool,
          input: ran.input,
          result: EDITS.has(ran.tool) ? resultOf(messages, ran.id) : ran.text,
          isError: ran.isError,
          ...(typeof command === 'string' && isReadOnlyCommand(command) ? { isReadOnly: true } : {}),
        }
        const isMain = ran.agentId === undefined
        let next_ = addCall(was, call, cwd, isMain)
        if (isMain) {
          const seen = watchCall(await read($, watch), call, rules, cwd)
          await update($, watch, () => seen.watch)
          if (seen.alert) {
            const text = alertText(seen.alert)
            next_ = { ...next_, warnings: [...next_.warnings, text] }
            $.ui.toast(`⚠ ${text}`, { timeoutMs: 8000 })
          }
        }
        await update($, receipt, () => next_)
        if (next_.durationMs !== null) await update($, isShown, () => !isEmpty(next_))
      }
    })
    return kept
  })

  on('turn.complete', async ($, e, next) => {
    if (e.agentId !== undefined) return next(e)
    const was = await read($, receipt)
    if (was && was.durationMs === null) {
      const done = finish(was, e.durationMs, e.reason)
      await update($, receipt, () => done)
      await update($, isShown, () => !isEmpty(done))
    }
    return next(e)
  })

  on('command.run', { command: 'receipt' }, async ($, e) => {
    const arg = e.args.trim().toLowerCase()
    if (arg === 'replay') {
      if (!(await openReplay($))) return { text: m('cmd.noEdits') }
      return { text: m('cmd.replaying', { n: ((await read($, receipt))?.steps ?? []).length }) }
    }
    if (arg !== 'off' && arg !== 'on') return { text: await listing($, config.flagUnverified) }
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
    return spaceBand($.ui.resolve(e), await next({ ...e, props: { ...e.props, rows } }), { ...e.props, rows }, e.surface, 'receipt')
  })

  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    const r = await read($, receipt)
    if (e.props.hasSurvey || r === null || !(await read($, isShown)) || (await read($, isHidden)) || (await read($, isPicking))) return next(e)
    if (await read($, isReplaying)) return next(e)
    const ui = $.ui.resolve(e)
    return stackAbove(ui, drawReceipt(ui, r, config.flagUnverified, () => void openReplay($)), await next(e), e.surface)
  })

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const steps = (await read($, receipt))?.steps ?? []
    const total = steps.length
    const k = Math.max(0, Math.min(await read($, replayAt), total - 1))
    const go = (to: number) => void update($, replayAt, () => Math.max(0, Math.min(to, total - 1)))
    const close = () => void $.ui.close({ id: PANE })
    const rows = Math.max(4, Math.min(30, e.props.scroll.bodyRows - PANE_CHROME))
    return drawReplay($.ui.resolve(e), steps, k, rows, e.props.bodyColumns, { go, close })
  })

  // However the pane closes (its button, Escape, the person's close mark), the band comes back.
  on('ui.close', async ($, e, next) => {
    if (e.id === PANE) await update($, isReplaying, () => false)
    return next(e)
  })
}

const DIFF_COLOR: Record<string, string> = { '+': 'green', '-': 'red' }

/** One edit: where it stands among the turn's, its file and counts, its diff, and the buttons that move. */
function drawReplay(
  ui: Pick<Elements['terminal'], 'Box' | 'Text' | 'Button'>,
  steps: Step[],
  k: number,
  rows: number,
  columns: number,
  act: { go: (to: number) => void; close: () => void },
): RenderElement {
  const { Box, Text, Button } = ui
  const step = steps[k]
  if (!step) return <Text dimColor>{m('cmd.noEdits')}</Text>
  const shown = step.lines.slice(0, rows)
  const more = step.lines.length - shown.length + step.more
  // A strip of the steps, the one shown inverted, while they fit on a row.
  const strip = steps.length > 1 && steps.length * 4 <= columns ? steps : []
  return (
    <Box flexDirection="column">
      <Box flexDirection="row" columnGap={2}>
        <Text bold color="magenta">{`▶ ${m('replay.step', { k: k + 1, n: steps.length })}`}</Text>
        {strip.length > 0 ? (
          <Text>
            {strip.map((_, i) => (
              <Text key={String(i)} inverse={i === k} dimColor={i !== k}>{` ${i + 1} `}</Text>
            ))}
          </Text>
        ) : null}
      </Box>
      <Box flexDirection="row" columnGap={1}>
        <Box flexShrink={1}>
          <Text bold color="cyan" wrap="truncate-start">{step.path}</Text>
        </Box>
        <Box flexShrink={0}>
          <Text>
            <Text dimColor>{`${step.tool}${step.isNew ? ` · ${m('list.new')}` : ''} `}</Text>
            <Text color="green">{`+${step.added}`}</Text>
            <Text> </Text>
            <Text color="red">{`−${step.removed}`}</Text>
          </Text>
        </Box>
      </Box>
      <Box flexDirection="column" marginTop={1}>
        {shown.length === 0 ? <Text dimColor>{m('replay.empty')}</Text> : null}
        {shown.map((line, i) =>
          line.startsWith('@') ? (
            <Text key={String(i)} dimColor>{line === '@' ? '⋯' : `⋯ ${m('replay.line', { n: line.slice(1) })}`}</Text>
          ) : (
            <Text key={String(i)} color={DIFF_COLOR[line[0] ?? '']} dimColor={!DIFF_COLOR[line[0] ?? '']} wrap="truncate-end">
              {`${line[0] ?? ' '} ${line.slice(1)}`}
            </Text>
          ),
        )}
        {more > 0 ? <Text dimColor>{m('replay.more', { n: more })}</Text> : null}
      </Box>
      <Box flexDirection="row" columnGap={2} marginTop={1}>
        <Button key="prev" label={`◀ ${m('replay.prev')}`} hotkey="p" dimColor={k === 0} onPress={() => act.go(k - 1)} />
        <Button key="next" label={`${m('replay.next')} ▶`} hotkey="n" autoFocus variant="primary" onPress={() => act.go(k + 1)} />
        <Button key="close" label={m('replay.close')} hotkey="c" role="dismiss" onPress={act.close} />
      </Box>
    </Box>
  )
}

/** One row: a mark for how the turn ended, the headline, the counts, then a button to replay the edits. */
function drawReceipt(ui: Pick<Elements['terminal'], 'Box' | 'Text' | 'Button'>, r: Receipt, flagUnverified: boolean, replay: () => void): RenderElement {
  const { Box, Text, Button } = ui
  // A turn that answered: the engine's own line right above already says how long it took.
  const head = r.reason === 'answer' && r.durationMs !== null ? '' : headline(r, 0)
  const mark = r.reason === 'answer' ? { glyph: '✓', color: 'green' } : r.reason === 'aborted' ? { glyph: '◼', color: 'yellow' } : { glyph: '✗', color: 'red' }
  return (
    <Box flexDirection="row" columnGap={1}>
      <Text color={mark.color} bold>{mark.glyph}</Text>
      <Box flexGrow={1} flexShrink={1}>
        <Text wrap="truncate-end">
          {head ? <Text dimColor>{head}</Text> : null}
          {counts(r, flagUnverified).map((p, i) => (
            <Text key={String(i)}>
              {head || i > 0 ? <Text dimColor>{SEP}</Text> : null}
              {p.map((seg, j) => (
                <Text key={String(j)} color={seg.color}>{seg.text}</Text>
              ))}
            </Text>
          ))}
        </Text>
      </Box>
      {(r.steps ?? []).length > 0 ? (
        <Box flexShrink={0}>
          <Button key="replay" plain label={`↺ ${m('band.replay')}`} hotkey="r" dimColor onPress={replay} />
        </Box>
      ) : null}
    </Box>
  )
}
