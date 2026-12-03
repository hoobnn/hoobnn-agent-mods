import { atom, derive, read, update } from 'claude-code'
import type { Elements, EngineInterface, Register, RenderElement } from 'claude-code'

import type { Node, Snapshot } from '../types'
import { readConfig } from './config'
import type { Config } from './config'
import { m, setLang } from './i18n'
import { isPickerOpen, stackAbove, spaceBand, bandOrder } from './kit/band'
import { createCalls } from './kit/calls'
import { resolveLanguage } from './kit/lang'
import { keptRows, migrateStore, persist, switchArg } from './kit/prefs'
import type { Prefs } from './kit/prefs'
import { parseStatus, selectNodes } from './parse'

const snapshot = atom({ plugin: 'ts-band', key: 'snapshot' } as const, null)
// Set this session by `/ts` or session.start; null in a session resumed or
// cleared, which gets no session.start: `isHidden` is the `visible` row's then.
const hiddenSet = atom({ plugin: 'ts-band', key: 'isHidden' } as const, null as boolean | null)
// The `visible` row's, set in register.
let isRowHidden = false
const isHidden = derive([hiddenSet], set => set ?? isRowHidden)
// True while a picker is open above the band (see kit/band).
const isPicking = atom({ plugin: 'ts-band', key: 'isPicking' } as const, false)

function linkText(node: Node): string {
  if (node.link === 'derp') return node.via ? `DERP-${node.via}` : 'DERP'
  return m(node.link === 'direct' ? 'link.direct' : node.link === 'peer-relay' ? 'link.relay' : 'link.offline')
}

/** The kit's hold on this mod's store and `/config` rows. */
function prefsOf($: EngineInterface): Prefs {
  return {
    kept: key => $.store.get(key),
    forget: key => $.store.delete(key),
    write: (field, value) => $.config.set({ key: `ts-band.${field}`, value }),
  }
}

/** Reads into the snapshot sooner than the timer would, when it is older than this. */
const PROMPT_REFRESH_MS = 10_000
/** A shell command that changes this machine's tailnet: `tailscale up`, `…/Tailscale switch`. */
// Bash calls the model has made and not yet seen answered.
const calls = createCalls()
const TAILSCALE_CHANGE = /(?:^|[\s/;&|(])tailscale\s+(?:up|down|set|switch|login|logout)\b/i

/** After failed reads the next waits longer, doubling up to this. */
const MAX_BACKOFF_MS = 10 * 60_000

/**
 * Reads `tailscale status` on a timer into the snapshot, toasting nodes that
 * come up or go down. Returns a read to run now, skipped while one runs or,
 * unless forced, while the snapshot is fresh or failed reads wait.
 */
function startPolling($: EngineInterface, config: Config): (isForced?: boolean) => Promise<void> {
  // The first candidate that runs is kept for the session.
  let tailscale: string | null = null
  const status = async () => {
    for (const candidate of tailscale ? [tailscale] : config.tailscale) {
      try {
        const out = await $.process.run([candidate, 'status', '--json'], { timeoutMs: 10_000 })
        tailscale = candidate
        return out
      } catch {
        // Not found or hung: try the next location.
      }
    }
    throw new Error(`tailscale not found (tried ${config.tailscale.join(', ')})`)
  }

  // Failed reads in a row, and when the next may run: a missing CLI or a stopped
  // daemon is not tried again every tick.
  let failures = 0
  let retryAt = 0

  const refresh = async () => {
    const previous = await read($, snapshot)
    const checkedAt = await $.clock.now()
    let fresh: Snapshot
    try {
      const { exitCode, stdout, stderr } = await status()
      fresh =
        exitCode === 0
          ? { nodes: selectNodes(parseStatus(stdout), config.nodes), checkedAt, error: null }
          : { nodes: [], checkedAt, error: stderr.trim() || `exit ${exitCode}` }
    } catch (err) {
      fresh = { nodes: [], checkedAt, error: String(err) }
    }

    if (fresh.error) {
      failures += 1
      retryAt = checkedAt + Math.min(config.intervalMs * 2 ** failures, MAX_BACKOFF_MS)
      // The nodes last read stay on the band, marked as not current.
      fresh = { ...fresh, nodes: previous?.nodes ?? [] }
    } else {
      failures = 0
      retryAt = 0
    }

    if (previous && previous.nodes.length > 0 && !fresh.error) {
      // By id: names can repeat (two devices reporting one HostName).
      const was = new Map(previous.nodes.map(n => [n.id, n.isOnline]))
      for (const node of fresh.nodes) {
        if (was.has(node.id) && was.get(node.id) !== node.isOnline) {
          $.ui.toast(m(node.isOnline ? 'toast.up' : 'toast.down', { name: node.name }))
        }
      }
    }
    await update($, snapshot, () => fresh)
  }

  let isRunning = false
  const run = async (isForced = false) => {
    if (isRunning || (!isForced && (await $.clock.now()) < retryAt)) return
    isRunning = true
    try {
      await refresh()
    } finally {
      isRunning = false
    }
  }

  // Not awaited: session.start holds the first prompt until it settles.
  void run()
  $.clock.every(config.intervalMs, () => void run())
  return async (isForced = false) => {
    const snap = await read($, snapshot)
    if (!isForced && snap && (await $.clock.now()) - snap.checkedAt < PROMPT_REFRESH_MS) return
    await run(isForced)
  }
}

// Started once per load: at session.start where the session draws, else when the
// first surface attaches. Answers the read `refreshNow` makes.
let started: Promise<(isForced?: boolean) => Promise<void>> | null = null

async function start($: EngineInterface, config: Config): Promise<(isForced?: boolean) => Promise<void>> {
  const settings = (await $.settings.read().catch(() => ({}))) as { language?: unknown }
  const locale = await Promise.all([
    $.env.get('LC_ALL').catch(() => undefined),
    $.env.get('LC_MESSAGES').catch(() => undefined),
    $.env.get('LANG').catch(() => undefined),
  ])
  setLang(resolveLanguage(config.language, settings.language, locale))
  await $.command.register({ name: 'ts', description: m('cmd.description'), argumentHint: '[off|on]' })
  const kept = await keptRows(prefsOf($), STORE_MOVES)
  await update($, hiddenSet, () => !(kept.visible ?? config.isVisible))
  return startPolling($, config)
}

/** The start under way or made; one that failed is tried again by the next caller. */
function startOnce($: EngineInterface, config: Config): Promise<(isForced?: boolean) => Promise<void>> {
  started ??= start($, config).catch(err => {
    started = null
    throw err
  })
  return started
}

// Before 0.6 `/ts off` was kept in the store; it is the `visible` row now.
const STORE_MOVES = { isHidden: (kept: unknown) => ['visible', kept !== true] as const }

export const register: Register = (on, options) => {
  const config = readConfig(options)
  isRowHidden = !config.isVisible
  // Set in session.start: a read now, for each prompt the person sends.
  let refreshNow: (isForced?: boolean) => Promise<void> | void = () => {}

  on('session.start', async ($, e, next) => {
    // `-p` runs and the SDK draw no band: no tailscale to run for it.
    if (!e.isInteractive && (await $.session.surfaces()).length === 0) return next(e)
    refreshNow = await startOnce($, config)
    const result = await next(e)
    await migrateStore(prefsOf($), STORE_MOVES)
    return result
  })

  // The desktop app hosts its sessions headless and attaches once they are up.
  on('session.attach', async ($, e, next) => {
    if (!started) {
      refreshNow = await startOnce($, config)
      await migrateStore(prefsOf($), STORE_MOVES)
    }
    return next(e)
  })

  on('command.run', { command: 'ts' }, async ($, e) => {
    const was = await read($, isHidden)
    const hidden = await update($, hiddenSet, () => switchArg(e.args.trim().toLowerCase(), was))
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
    // A new round: the nodes as they are now, not as the last tick saw them.
    void refreshNow()
    return next(e)
  })

  // Claude ran `tailscale up`, `down`, `switch`…: the band shows what it did at once.
  // Read from the conversation's rows, not `tool.call`, which would keep Code Mode off.
  on('session.append', { door: 'response' }, async ($, e, next) => {
    const kept = await next(e)
    calls.started(e, 0)
    return kept
  })
  on('session.append', { door: 'tool-result' }, async ($, e, next) => {
    const kept = await next(e)
    for (const call of calls.ended(e, 0)) {
      if (call.tool === 'Bash' && !call.isDenied && TAILSCALE_CHANGE.test(String(call.input.command ?? ''))) void refreshNow(true)
    }
    return kept
  })

  // The band's rows in one order, and a blank row between the transcript and the band,
  // added by whichever mod's row is first (kit/band).
  on('ui.render', { component: 'AbovePromptList' }, async ($, e, next) => {
    const rows = bandOrder(e.props.rows)
    return spaceBand($.ui.resolve(e), await next({ ...e, props: { ...e.props, rows } }), { ...e.props, rows }, e.surface, 'ts-band')
  })

  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    const snap = await read($, snapshot)
    if (e.props.hasSurvey || snap === null || (await read($, isHidden)) || (await read($, isPicking))) return next(e)
    const ui = $.ui.resolve(e)
    return stackAbove(ui, drawNodes(ui, snap, config), await next(e), e.surface)
  })
}

/** The band's row: the nodes, with the error when the last read failed. */
function drawNodes(ui: Pick<Elements['terminal'], 'Box' | 'Text'>, snap: Snapshot, config: Config): RenderElement {
  const { Box, Text } = ui

  const error = snap.error ? (
    <Box>
      <Text color="red">{m('error.read')}</Text>
      <Text dimColor wrap="truncate-end">{snap.error}</Text>
    </Box>
  ) : null
  // Nothing read yet: the error alone. Nodes read before it stay, the error after them.
  if (error && snap.nodes.length === 0) return error
  const nodes = drawRow(ui, snap, config)
  if (!error) return nodes
  return (
    <Box flexDirection="row" flexWrap="wrap" columnGap={2}>
      {nodes}
      {error}
    </Box>
  )
}

/** The nodes' row: a short mark when every node shown is direct, else the nodes that need a look. */
function drawRow(ui: Pick<Elements['terminal'], 'Box' | 'Text'>, snap: Snapshot, config: Config): RenderElement {
  const { Box, Text } = ui

  const online = snap.nodes.filter(n => n.isOnline).length
  const shown = config.isOfflineHidden ? snap.nodes.filter(n => n.isOnline) : snap.nodes
  // Only what needs a look gets a place: nodes on a relay or DERP, and offline ones.
  const issues = shown.filter(n => !n.isOnline || n.link !== 'direct')
  const isAllUp = online === snap.nodes.length

  if (issues.length === 0 && snap.nodes.length > 0) {
    return (
      <Box flexDirection="row" columnGap={1}>
        <Text bold>TS</Text>
        <Text color={isAllUp ? 'green' : 'yellow'}>●</Text>
        <Text>{online}/{snap.nodes.length}</Text>
        <Text dimColor>{m('link.direct')}</Text>
      </Box>
    )
  }
  return (
    <Box flexDirection="row" flexWrap="wrap" columnGap={2}>
      <Text bold>TS {online}/{snap.nodes.length}</Text>
      {issues.map(node => (
        <Box key={node.id}>
          <Text color={node.isOnline ? 'yellow' : 'red'}>{node.isOnline ? '◐' : '○'} </Text>
          <Text dimColor={!node.isOnline}>{node.name} </Text>
          <Text dimColor>{linkText(node)}</Text>
        </Box>
      ))}
    </Box>
  )
}
