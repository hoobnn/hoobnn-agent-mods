import type { On, SessionMeasureInput } from 'claude-code'
import { type Engine, expect, mock, test } from 'claude-code/testing'

// claude-hud's modules read Node's globals as they load.
import '../hooks/shims/globals'

import { parseAnsi } from '../hooks/ansi'
import { addDays, addSample, forecastText, formatLeft, appendExtras, chimeWav, crossThresholds, dimSeparators, exhaustAt, extrasLine, growthOf, lastDays, paceAt, packRows, parseGitStatus, parseThresholds, sparkline, streak } from '../hooks/extras'
import { setLanguage } from '../hooks/hud/i18n/index'
import { configOverrides } from '../hooks/hud/git'
import { Parser } from '../hooks/hud/transcript'
import { truncateString } from '../hooks/hud/utils/truncate'
import { MESSAGES, m, money } from '../hooks/i18n'
import { rcSpans } from '../hooks/remote'
import { currentScoped, promptCacheOf, usageCacheOf } from '../hooks/stdin'
import { cleanSummary } from '../hooks/summary'
import { DEFAULT_CONFIG, mergeConfig } from '../hooks/hud/config'
import { applyPalette, applyTheme, findTheme, gradientAt, moodOf, THEMES } from '../hooks/themes'

const HOME = '/home/u'
const CWD = '/home/u/proj'
const CONFIG = JSON.stringify({
  language: 'zh-Hans',
  lineLayout: 'expanded',
  display: { showTools: true, showAgents: true, showTodos: true, contextValue: 'tokens', modelFormat: 'short' },
})
const TRANSCRIPT = `${HOME}/.claude/projects/-home-u-proj/sess-1.jsonl`
const LINES = [
  { type: 'user', timestamp: '2026-10-02T06:00:00Z', message: { role: 'user', content: 'hi' } },
  {
    type: 'assistant',
    timestamp: '2026-10-02T06:00:05Z',
    message: {
      id: 'm1',
      model: 'claude-opus-5-5',
      usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 100 },
      content: [
        { type: 'tool_use', id: 't1', name: 'Read', input: { file_path: `${CWD}/a.ts` } },
        { type: 'tool_use', id: 't2', name: 'Agent', input: { subagent_type: 'Explore', description: 'Map the repo' } },
      ],
    },
  },
].map(l => JSON.stringify(l)).join('\n') + '\n'

const SESSION_FILE = `${HOME}/.claude/sessions/4242.json`
const sessionEntry = (bridgeSessionId: string | null) => JSON.stringify({ pid: 4242, sessionId: 'sess-1', bridgeSessionId })
const FILES: Record<string, string> = {
  [`${HOME}/.claude/plugins/claude-hud/config.json`]: CONFIG,
  [TRANSCRIPT]: LINES,
  [`${HOME}/.claude/sessions/4141.json`]: JSON.stringify({ pid: 4141, sessionId: 'other', bridgeSessionId: 'session_other' }),
  [SESSION_FILE]: sessionEntry(null),
}
const DIRS = new Set([HOME, `${HOME}/.claude`, `${HOME}/.claude/sessions`, CWD])

let contextPercent = 23
// What `$.session.usage({ breakdown })` says of auto-compaction; null: no breakdown.
let compact: { rawMaxTokens: number; isAutoCompactEnabled: boolean; autoCompactThreshold?: number } | null = null
// Each command's description, as the mod registered it.
const registered: string[] = []
// The /config rows the plugin wrote, as `[key, value]`.
let rows: [string, unknown][] = []

function host(on: On, stored: Record<string, unknown> | null = {}) {
  rows = []
  on('config.set', ($, e) => {
    rows.push([e.key, e.value])
    return { value: e.value }
  })
  const clock = mock.clock(on, { now: Date.parse('2026-10-02T06:01:00Z') })
  // null: the test answers the store itself.
  if (stored) mock.store(on, stored)
  on('session.start', ($, e) => ({ cwd: e.cwd }))
  const stat = (path: string) => {
    if (path in FILES) return { kind: 'file' as const, size: FILES[path]!.length, mtimeMs: 1, isLink: false, realPath: path }
    if (DIRS.has(path)) return { kind: 'dir' as const, size: 0, mtimeMs: 1, isLink: false, realPath: path }
    return null
  }
  on('fs.stat', ($, e) => {
    const s = stat(e.path)
    return s ? { value: s } : { deny: 'ENOENT' }
  })
  on('fs.exists', ($, e) => ({ value: stat(e.path) !== null }))
  on('fs.read', ($, e) => (e.path in FILES ? { value: FILES[e.path]! } : { deny: 'ENOENT' }))
  on('fs.list', ($, e) => ({
    value: Object.keys(FILES)
      .filter(path => path.startsWith(`${e.path}/`) && !path.slice(e.path.length + 1).includes('/'))
      .map(path => ({ name: path.slice(e.path.length + 1), kind: 'file' as const, size: FILES[path]!.length, mtimeMs: 1, isLink: false })),
  }))
  on('fs.write', () => ({ value: undefined }))
  on('process.run', ($, e) => {
    const argv = e.argv.join(' ')
    let stdout = ''
    let exitCode = 0
    if (argv.startsWith('/usr/bin/env')) stdout = `HOME=${HOME}\0`
    else if (argv.startsWith('/usr/bin/uname')) stdout = 'Darwin\n'
    else if (argv.startsWith('/usr/sbin/sysctl')) stdout = '17179869184\n'
    else if (argv.startsWith('/bin/sh -c tail')) stdout = e.argv[4] === '1' ? FILES[TRANSCRIPT]! : ''
    else if (argv.includes('rev-parse --git-dir')) stdout = '.git\n.git\n/home/u/proj\n'
    else if (argv.startsWith('git')) {
      if (argv.includes('branch --show-current') || argv.includes('symbolic-ref')) stdout = 'main\n'
      else if (argv.includes('--porcelain=v2')) {
        stdout = '# branch.oid abc123\0# branch.head main\0' + '1 .M N... 100644 100644 100644 abc abc a.ts\0'
      } else if (argv.includes('status')) stdout = '## main\n M a.ts\n'
      else if (argv.includes('rev-parse')) stdout = 'main\n'
    } else exitCode = 1
    return { value: { exitCode, stdout, stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }
  })
  on('session.id', () => ({ value: 'sess-1' }))
  on('session.cwd', () => ({ value: CWD }))
  on('session.repo', () => ({ value: { root: CWD, remote: 'git@github.com:o/proj.git', internal: false, name: null } }))
  on('session.root', () => ({ value: CWD }))
  on('session.model', () => ({ value: 'claude-opus-5-5' }))
  on('session.usage', () => ({
    value: {
      startedAt: Date.parse('2026-10-02T06:00:00Z'),
      context: { tokens: 45_000, window: 200_000, percent: contextPercent, ...(compact ? { breakdown: compact as never } : {}) },
      rateLimits: [{ kind: 'five_hour', percentUsed: 25, resetsAt: '2026-10-02T09:00:00Z' }],
      cost: { usd: 1.23 },
    },
  }))
  on('session.info', () => ({ value: { transcriptPath: TRANSCRIPT } }))
  on('session.version', () => ({ value: { version: '2.1.287', base: '2.1.287', builtAt: '2026-10-01T00:00:00Z' } }))
  on('settings.read', () => ({ value: {} }))
  on('command.register', ($, e) => {
    registered.push(e.description ?? '')
    return { value: { command: e.name } }
  })
  on('session.surfaces', () => ({ value: [] }))
  on('session.attach', ($, e) => ({ clientId: e.clientId }))
  return clock
}

const BAND = {
  component: 'AbovePrompt',
  props: { hasSurvey: false, isCollapsed: false, isWorking: false, maxRows: 20, bodyColumns: 140, scroll: { offset: 0, bodyRows: 19 }, view: {} },
} as const

test('ansi spans keep colors and text', async () => {
  const spans = parseAnsi('\x1b[0m\x1b[36m[Opus]\x1b[0m \x1b[38;5;208mx\x1b[2my\x1b[0m')
  expect(spans).toEqual([
    { color: 'cyan', text: '[Opus]' },
    { text: ' ' },
    { color: 'ansi256(208)', text: 'x' },
    { color: 'ansi256(208)', dimColor: true, text: 'y' },
  ])
})

test('https links ride on spans, file links drop', async () => {
  const spans = parseAnsi('\x1b]8;;file:///p\x1b\\proj\x1b]8;;\x1b\\ \x1b[36m\x1b]8;;https://github.com/o/n/tree/main\x1b\\main\x1b]8;;\x1b\\\x1b[0m')
  expect(spans).toEqual([
    { text: 'proj ' },
    { color: 'cyan', href: 'https://github.com/o/n/tree/main', text: 'main' },
  ])
})

const SURFACES = ['terminal', 'desktop'] as const
const HINT = { component: 'PromptHint', props: { isDraft: false, isWorking: false, hint: '? for shortcuts' } } as const

test('band renders claude-hud lines from the session in the terminal', async ($, on) => {
  const clock = host(on)
  on('ui.render', ($, e) => {
    const { Box } = $.ui.resolve(e)
    return <Box key="core" />
  })
  await $.session.start({ cwd: CWD, surface: 'terminal', isInteractive: true })
  for (let i = 0; i < 30; i++) await clock.settle()
  {
    const ui = await $.ui.mount({ plugin: 'hud', surface: 'terminal', ...BAND })
    const shown = (await ui.findAll({ type: 'Text' })).map(t => t.text).join('')
    expect(/Opus 5\.5/.test(shown)).toBe(true)
    expect(/proj git:\(main\*\)/.test(shown)).toBe(true)
    expect(await ui.find({ type: 'Link' })).toBeDefined()
    expect(/45k\/200k/.test(shown)).toBe(true)
    expect(/25%/.test(shown)).toBe(true)
    expect(/◐ Read/.test(shown)).toBe(true)
    // Claude Code lists subagents itself: claude-hud's agent line stays off.
    expect(/Map the repo/.test(shown)).toBe(false)
    await ui.unmount()
  }
})

test('position below draws under the terminal prompt, and above it where no PromptHint is raised', { options: { position: 'below' } }, async ($, on) => {
  const clock = host(on)
  on('ui.render', ($, e) => {
    const { Text } = $.ui.resolve(e)
    return <Text key="core">? for shortcuts</Text>
  })
  await $.session.start({ cwd: CWD, surface: 'terminal', isInteractive: true })
  for (let i = 0; i < 30; i++) await clock.settle()
  const hint = await $.ui.mount({ plugin: 'hud', surface: 'terminal', ...HINT })
  const shown = (await hint.findAll({ type: 'Text' })).map(t => t.text).join('')
  expect(/Opus 5\.5/.test(shown)).toBe(true)
  expect(/for shortcuts/.test(shown)).toBe(true)
  await hint.unmount()
  const band = await $.ui.mount({ plugin: 'hud', surface: 'terminal', ...BAND })
  expect(await band.find({ type: 'Text', text: /Opus/ })).toBeUndefined()
  await band.unmount()
  // The desktop app raises no PromptHint: the HUD goes above its prompt.
  const remote = await $.ui.mount({ plugin: 'hud', surface: 'desktop', ...BAND })
  expect(await remote.find({ type: 'Text', text: '25%' })).toBeDefined()
  await remote.unmount()
})

test('a remote surface draws the readings as words; the desktop leaves the context to its side panel', async ($, on) => {
  const clock = host(on)
  on('ui.render', ($, e) => {
    const { Box } = $.ui.resolve(e)
    return <Box key="core" />
  })
  const texts = async (surface: 'desktop' | 'mobile') => {
    const ui = await $.ui.mount({ plugin: 'hud', surface, ...BAND })
    const all = (await ui.findAll({ type: 'Text' })).map(t => t.text)
    await ui.unmount()
    return all
  }
  // A terminal session with a phone attached: the phone's HUD has the context.
  await $.session.start({ cwd: CWD, surface: 'terminal', isInteractive: true })
  for (let i = 0; i < 30; i++) await clock.settle()
  let shown = await texts('mobile')
  expect(shown).toContain('45k/200k')
  expect(shown).toContain('25%')
  // Words only: no model, no bars, no padded rows.
  expect(shown.some(t => /Opus|[█░│]/.test(t))).toBe(false)

  await $.session.start({ cwd: CWD, surface: 'desktop', isInteractive: false })
  await $.session.attach({ surface: 'desktop', clientId: 'desktop-1', viewport: { columns: 98, rows: 52, isFullscreen: true } })
  for (let i = 0; i < 30; i++) await clock.settle()
  shown = await texts('desktop')
  expect(shown).not.toContain('45k/200k')
  expect(shown).toContain('25%')
  expect(shown.some(t => /Opus|◐ Read|[█░│⏱✎⚠]/.test(t))).toBe(false)
  // A tile per limit: its label, its value, and a bar the app stretches to the tile.
  const ui = await $.ui.mount({ plugin: 'hud', surface: 'desktop', ...BAND })
  const bars = await ui.findAll({ type: 'Svg' })
  expect(bars.length).toBeGreaterThan(0)
  expect(bars[0]!.props.source).toMatch(/preserveAspectRatio="none"/)
  expect(bars[0]!.props.width).toBeUndefined()
  expect(await ui.find({ type: 'Button', key: 'hud-detail' })).toBeDefined()
  await ui.unmount()
})

test('appItems picks the apps\' readings and their order, the terminal\'s rows untouched', { options: { appItems: 'cost, 5h, bogus' } }, async ($, on) => {
  const clock = host(on)
  on('ui.render', ($, e) => {
    const { Box } = $.ui.resolve(e)
    return <Box key="core" />
  })
  await $.session.start({ cwd: CWD, surface: 'terminal', isInteractive: true })
  for (let i = 0; i < 30; i++) await clock.settle()
  const ui = await $.ui.mount({ plugin: 'hud', surface: 'mobile', ...BAND })
  const texts = (await ui.findAll({ type: 'Text' })).map(t => t.text)
  await ui.unmount()
  // In the order given (the cost, then the 5-hour window); the context, not named, stays out.
  const cost = texts.indexOf('$1.23')
  expect(cost).toBeGreaterThanOrEqual(0)
  expect(texts.indexOf('25%')).toBeGreaterThan(cost)
  expect(texts).not.toContain('45k/200k')
  expect(await bandText($)).toContain('proj')
})

test('rc label links the bridge session and names attached clients by surface', async () => {
  setLanguage('zh-Hans')
  const phone = { id: 'p1', surface: 'mobile' }
  expect(rcSpans(null, [phone])).toEqual([])
  expect(rcSpans('session_x', [])).toEqual([
    { text: ' │ ' },
    { text: '⇄ 远程控制', color: 'green', href: 'https://claude.ai/code/session_x' },
  ])
  const attached = [phone, { id: 'w1', surface: 'desktop' }, { id: 'w2', surface: 'desktop' }]
  expect(rcSpans('session_x', attached).at(-1)).toEqual({ text: ' 已连接 手机 · 网页/桌面×2', color: 'cyan' })
  // The Claude app over Remote Control is known only by its messages.
  const bridge = { id: 'bridge', surface: 'bridge' }
  expect(rcSpans('session_x', [bridge]).at(-1)).toEqual({ text: ' 已连接', color: 'cyan' })
  expect(rcSpans('session_x', [bridge, phone]).at(-1)).toEqual({ text: ' 已连接 手机', color: 'cyan' })
})

test('rc state follows this session\'s entry in sessions/', async ($, on) => {
  const clock = host(on)
  on('ui.render', ($, e) => {
    const { Box } = $.ui.resolve(e)
    return <Box key="core" />
  })
  const shown = async () => {
    const ui = await $.ui.mount({ plugin: 'hud', surface: 'terminal', ...BAND })
    const links = await ui.findAll({ type: 'Link' })
    await ui.unmount()
    return links.map(l => l.props.href).find(href => /^https:\/\/claude\.ai\/code\//.test(String(href)))
  }
  try {
    await $.session.start({ cwd: CWD, surface: 'terminal', isInteractive: true })
    for (let i = 0; i < 30; i++) await clock.settle()
    expect(await shown()).toBeUndefined()
    FILES[SESSION_FILE] = sessionEntry('session_abc')
    await clock.advance(15_000)
    for (let i = 0; i < 30; i++) await clock.settle()
    expect(await shown()).toBe('https://claude.ai/code/session_abc')
  } finally {
    FILES[SESSION_FILE] = sessionEntry(null)
  }
})

test('thresholds fire once and re-arm after a drop', async () => {
  const t = parseThresholds('90, 80,abc,120')
  expect(t).toEqual([80, 90])
  const a = crossThresholds(85, t, [])
  expect(a).toEqual({ alert: 80, fired: [80] })
  expect(crossThresholds(86, t, a.fired).alert).toBe(null)
  expect(crossThresholds(95, t, a.fired)).toEqual({ alert: 90, fired: [80, 90] })
  // After /compact the percent falls well below: both re-arm.
  expect(crossThresholds(30, t, [80, 90]).fired).toEqual([])
})

test('forecast names the time a window runs out before its reset', async () => {
  const now = Date.parse('2026-10-02T06:00:00Z')
  const hour = 3600_000
  // 5h window, 2h in, 60% used: 100% at 3h20m in, before the reset at 5h.
  const resets = (now + 3 * hour) / 1000
  expect(exhaustAt(60, resets, 5 * hour, now)).toBe(now + (40 / 60) * 2 * hour)
  // 20% after 2h lasts to the reset.
  expect(exhaustAt(20, resets, 5 * hour, now)).toBe(null)
  expect(exhaustAt(5, resets, 5 * hour, now)).toBe(null)
  // The last hour's pace: 40% → 50% over 30 minutes runs out 2h30m on, before the reset at 3h.
  const min = 60_000
  let samples = addSample(undefined, 40, resets, now - 30 * min)
  samples = addSample(samples, 50, resets, now)
  expect(paceAt(samples, 50, resets, 5 * hour, now)).toBe(now + 150 * min)
  // Idle for the half hour: it lasts. Under ten minutes of readings: the window's average.
  expect(paceAt(addSample(addSample(undefined, 50, resets, now - 30 * min), 50, resets, now), 50, resets, 5 * hour, now)).toBe(null)
  expect(paceAt(addSample(undefined, 60, resets, now), 60, resets, 5 * hour, now)).toBe(exhaustAt(60, resets, 5 * hour, now))
  // A new window starts its readings over.
  expect(addSample(samples, 1, resets + 5 * 3600, now).points).toEqual([[now, 1]])
  // Shown as how long is left, to the minute.
  expect([formatLeft((3 * 24 + 4) * hour + 20 * min), formatLeft(48 * hour), formatLeft(2 * hour + 5 * min), formatLeft(40 * min), formatLeft(10_000)]).toEqual(['3d4h', '2d', '2h5m', '40m', '1m'])
})

test('forecast says how long before the reset a window runs out, in the user\'s wording when given', async () => {
  const hour = 3600_000
  const now = new Date(2026, 9, 2, 10, 0).getTime()
  const x = { label: 'Fable', inMs: 4 * hour, earlyMs: 18 * hour }
  expect(forecastText('', x, now, 'zh-Hans')).toBe('Fable 预计早于重置 18h 消耗完毕')
  expect(forecastText('', x, now, 'en')).toBe('Fable likely out 18h before reset')
  expect(forecastText('{label} {left} 后用完（早 {early}）', x, now, 'zh-Hans')).toBe('Fable 4h 后用完（早 18h）')
  // {at}: the clock time, with the weekday once it is another day.
  expect(forecastText('{at}', x, now, 'en')).toBe('14:00')
  expect(forecastText('{at}', { ...x, inMs: 30 * hour }, now, 'en')).toBe('Sat 16:00')
})

test('extras fit the width: low parts drop, the row joins the last line when it fits', async () => {
  const x = { summary: 'Fix login', exhaust: [], todayUsd: 3, budgetUsd: 10, week: { values: [1, 2, 0, 0, 0, 0, 3], streak: 1 }, git: null, gitDirtyWarn: 20, gitAheadWarn: 5 }
  const text = (row: { text: string }[]) => row.map(s => s.text).join('')
  expect(text(extrasLine(x))).toMatch(/Fix login │ .* │ /)
  // Too narrow for all three: the sparkline goes first, then the budget.
  const narrow = text(extrasLine({ ...x, columns: 60 }))
  expect(narrow).toMatch(/Fix login │ /)
  expect(narrow).not.toMatch(/▁/)
  expect(text(extrasLine({ ...x, columns: 12 }))).toBe('✎ Fix login')
  // A summary wider than a phone's band is cut to it, not wrapped onto a second row.
  expect(text(extrasLine({ ...x, summary: '界面测试：查看最近提交与 README 前三行', columns: 30 }))).toBe('✎ 界面测试：查看最近提交与 R…')
  expect(text(extrasLine({ ...x, summary: null, budgetUsd: 0, week: null, compactLeft: 42_000 }))).toMatch(/42k/)
  expect(text(extrasLine({ ...x, summary: null, budgetUsd: 0, week: null, coldCache: 120_000 }))).toMatch(/120k/)
  // A turn that grew the context past the threshold shows by how much, beside the recent turns.
  const log = [5_000, -40_000, 98_300].map((tokens, i) => ({ n: i + 1, durationMs: 1, usd: null, tokens }))
  expect(growthOf(log, 20_000)).toEqual({ last: 98_300, recent: [5_000, 0, 98_300] })
  expect(growthOf(log, 0)).toBeNull()
  expect(growthOf(log.slice(0, 2), 20_000)).toBeNull()
  expect(text(extrasLine({ ...x, summary: null, budgetUsd: 0, week: null, growth: growthOf(log, 20_000) }))).toMatch(/\+98k ▂▁█$/)
  const rows = [[{ text: 'a' }], [{ text: '◐ Read' }]]
  const extra = [{ text: '✎ x' }]
  expect(appendExtras(rows, extra, 80)).toEqual([[{ text: 'a' }], [{ text: '◐ Read' }, { text: ' │ ', dimColor: true }, { text: '✎ x' }]])
  expect(appendExtras(rows, extra, 8)).toEqual([...rows, extra])
  expect(dimSeparators([{ text: 'Opus │ proj', color: 'cyan' }])).toEqual([
    { text: 'Opus', color: 'cyan' },
    { text: ' │ ', dimColor: true },
    { text: 'proj', color: 'cyan' },
  ])
})

test('a tool_use logged again after its result stays finished, a TaskCreate counted once', async () => {
  const parser = new Parser()
  const at = '2026-10-26T05:00:00.000Z'
  const use = JSON.stringify({ type: 'assistant', timestamp: at, message: { id: 'm1', content: [
    { type: 'tool_use', id: 'b1', name: 'Bash', input: { command: 'ls' } },
    { type: 'tool_use', id: 't1', name: 'TaskCreate', input: { subject: '写测试' } },
  ] } })
  const result = JSON.stringify({ type: 'user', timestamp: at, message: { content: [{ type: 'tool_result', tool_use_id: 'b1' }] } })
  for (const line of [use, result, use]) parser.line(line)
  const data = parser.finish()
  expect(data.tools.map(tool => tool.status)).toEqual(['completed'])
  expect(data.todos).toHaveLength(1)
})

test('transcript: deleted tasks, late agent notices, zero-usage records and replayed blobs', async () => {
  const parser = new Parser()
  const at = '2026-10-29T05:00:00.000Z'
  const later = '2026-10-29T05:01:00.000Z'
  const line = (entry: object) => parser.line(JSON.stringify({ timestamp: at, ...entry }))
  const usage = (input: number) => ({ input_tokens: input, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 1 })
  line({ type: 'assistant', message: { id: 'm1', usage: usage(5000), content: [
    { type: 'tool_use', id: 'c1', name: 'TaskCreate', input: { subject: 'a' } },
    { type: 'tool_use', id: 'c2', name: 'TaskCreate', input: { subject: 'b' } },
    { type: 'tool_use', id: 'c3', name: 'TaskCreate', input: { subject: 'c' } },
    { type: 'tool_use', id: 'g1', name: 'Agent', input: { subagent_type: 'Explore', run_in_background: true } },
  ] } })
  line({ type: 'user', toolUseResult: { agentId: 'a42', isAsync: true }, message: { content: [{ type: 'tool_result', tool_use_id: 'g1' }] } })
  line({ type: 'assistant', message: { id: 'm2', usage: usage(6000), content: [
    { type: 'tool_use', id: 'u1', name: 'TaskUpdate', input: { taskId: '2', status: 'deleted' } },
    { type: 'tool_use', id: 'u2', name: 'TaskUpdate', input: { taskId: '3', status: 'completed' } },
  ] } })
  // A gateway's thinking-block record: all-zero usage keeps the last real context size.
  line({ type: 'assistant', message: { id: 'm3', usage: usage(0), content: [] } })
  // A replayed request blob re-lists an earlier tool_use; it must not start it again.
  line({ type: 'api-request-blob', message: { content: [{ type: 'tool_use', id: 'x1', name: 'Bash', input: { command: 'ls' } }] } })
  parser.line(JSON.stringify({ type: 'attachment', timestamp: later, attachment: { type: 'queued_command', prompt: '<task-notification><task-id>a42</task-id></task-notification>' } }))
  const data = parser.finish()
  expect(data.todos).toEqual([{ content: 'a', status: 'pending' }, { content: 'c', status: 'completed' }])
  expect(data.contextTokens).toBe(6000)
  expect(data.tools).toHaveLength(0)
  expect(data.agents.map(agent => [agent.status, agent.endTime?.toISOString()])).toEqual([['completed', later]])
})

test('git: a repo\'s own filter drivers are switched off, global ones kept', async () => {
  const listed = ['local', 'filter.evil.clean\nsh -c x', 'global', 'filter.lfs.clean\ngit-lfs clean', ''].join('\0')
  const args = configOverrides(listed)
  expect(args).toEqual(['-c', 'core.fsmonitor=false', '-c', 'filter.evil.clean=', '-c', 'filter.evil.process=', '-c', 'filter.evil.required=false'])
  expect(configOverrides(null)).toEqual(['-c', 'core.fsmonitor=false'])
})

test('labels cut on grapheme boundaries; cost and session tokens can be placed', async () => {
  expect(truncateString('ab👨‍👩‍👧cd', 5, '…')).toBe('ab…')
  expect(mergeConfig({ elementOrder: ['cost', 'sessionTokens', 'context'] } as never).elementOrder).toEqual(['cost', 'sessionTokens', 'context'])
  expect(DEFAULT_CONFIG.elementOrder).not.toContain('cost')
})

test('short rows pack side by side where they fit; the first row stays alone', async () => {
  const row = (text: string) => [{ text }]
  const rows = [row('[Opus 5.5] │ proj │ ⏱ 51m'), row('上下文 ███░░░░░░░ 340k/1.0M'), row('5h: 5% (4h 4m) | 7d: 13% (4d 11h) | Fable: 3% (4d 11h)'), row('缓存 至 13:56')]
  const packed = packRows(rows, 100).map(r => r.map(s => s.text).join(''))
  expect(packed).toEqual([
    '[Opus 5.5] │ proj │ ⏱ 51m',
    '上下文 ███░░░░░░░ 340k/1.0M │ 5h: 5% (4h 4m) | 7d: 13% (4d 11h) | Fable: 3% (4d 11h)',
    '缓存 至 13:56',
  ])
  expect(packRows(rows, undefined)).toBe(rows)
})

test('the prompt cache follows Claude Code\'s own reading, else the transcript\'s', async () => {
  const now = Date.parse('2026-10-02T09:00:00Z')
  const meta = { cachingObserved: false, ttl: '5m', hitRatio: 0.8 }
  // Warm: its expiry in milliseconds becomes the statusline's seconds.
  expect(promptCacheOf({ isWarm: true, expiresAt: now + 240_000, ttl: '1h' }, meta, undefined, now)).toEqual({
    caching_observed: true, warm: true, ttl: '1h', expires_at: Math.floor((now + 240_000) / 1000), hit_ratio: 0.8,
  })
  // Cold: it expired, so the band can warn of the re-cache.
  expect(promptCacheOf({ isWarm: false, expiresAt: now - 1000, ttl: '5m' }, meta, undefined, now)).toMatchObject({ caching_observed: true, warm: false })
  // Nothing ever cached: no expired cache to warn of.
  expect(promptCacheOf({ isWarm: false, ttl: '5m' }, meta, undefined, now)).toMatchObject({ caching_observed: false, warm: false, expires_at: null })
  // A build without the reading: the transcript's clock from the last request.
  expect(promptCacheOf(undefined, { ...meta, cachingObserved: true }, now - 60_000, now)).toMatchObject({ caching_observed: true, warm: true, ttl: '5m', expires_at: Math.floor((now - 60_000) / 1000) + 300 })
})

test('history helpers: sparkline, streak, git counts, summary', async () => {
  expect(sparkline([0, 1, 2, 4])).toBe('▁▃▅█')
  const today = '2026-10-02'
  const days = { [addDays(today, -2)]: 1, [addDays(today, -1)]: 2, [today]: 0.5, [addDays(today, -4)]: 3 }
  expect(streak(days, today)).toBe(3)
  expect(streak({ [addDays(today, -1)]: 1 }, today)).toBe(1)
  expect(lastDays(days, today, 3)).toEqual([1, 2, 0.5])
  expect(addDays('2026-03-01', -1)).toBe('2026-02-28')
  expect(parseGitStatus('# branch.oid x\n# branch.ab +3 -1\n1 .M a\n? b\n')).toEqual({ dirty: 2, ahead: 3 })
  // -z, as claude-hud reads it: a rename's original path is a record of its own.
  expect(parseGitStatus('# branch.ab +1 -0\0' + '2 R. N... 100644 100644 100644 a b R100 new\0old\0? c\0')).toEqual({ dirty: 2, ahead: 1 })
  expect(cleanSummary('“修复登录页的跳转 bug。”\n')).toBe('修复登录页的跳转 bug')
  expect(cleanSummary('« Corriger la redirection »')).toBe('Corriger la redirection')
  expect(cleanSummary('  \n')).toBe(null)
  // Cut by columns: a CJK character takes two.
  expect(cleanSummary('一二三四五六七八九十', 10)).toBe('一二三四…')
  setLanguage('zh-Hans')
  expect(chimeWav().startsWith('UklGR')).toBe(true)
  const line = extrasLine({
    summary: null,
    exhaust: [],
    todayUsd: 12,
    budgetUsd: 10,
    week: null,
    git: { dirty: 25, ahead: 1 },
    gitDirtyWarn: 20,
    gitAheadWarn: 5,
  })
  expect(line.map(s => s.text).join('')).toBe('今日 $12.00/$10.00 ▓▓▓▓▓▓▓▓ │ ⚠ 25 个改动未提交')
  expect(line.find(s => s.text.startsWith('▓'))?.color).toBe('red')
})

const DONE = { answer: 'ok', durationMs: 90_000, isAborted: false, turnId: 't1', reason: 'answer' } as const

test('a long turn toasts, notifies and chimes, then the summary joins the HUD', { options: { notifyAfterSeconds: 60 } }, async ($, on) => {
  const clock = host(on)
  on('ui.render', ($, e) => {
    const { Box } = $.ui.resolve(e)
    return <Box key="core" />
  })
  const toasts: string[] = []
  const notified: string[] = []
  let chimes = 0
  on('ui.toast', ($, e) => {
    toasts.push(e.text)
    return { value: undefined }
  })
  const keys: (string | undefined)[] = []
  const cancelled: string[] = []
  on('ui.notify', ($, e) => {
    notified.push(e.text)
    keys.push(e.key)
    return { value: { isSent: true, channel: 'iterm2' } }
  })
  on('ui.cancelNotify', ($, e) => {
    cancelled.push(e.key)
    return { value: { isSent: true } }
  })
  on('audio.play', () => {
    chimes++
    return { value: undefined }
  })
  on('model.fork', () => ({
    value: { isAnswered: true, text: '给 HUD 加提醒与摘要', usage: { input_tokens: 1, output_tokens: 1, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 } },
  }))
  on('turn.complete', ($, e) => ({ text: e.answer }))
  on('prompt.submit', ($, e) => ({ text: e.text }))
  await $.session.start({ cwd: CWD, surface: 'terminal', isInteractive: true })
  for (let i = 0; i < 30; i++) await clock.settle()

  await $.turn.complete({ ...DONE, durationMs: 5_000 })
  expect(toasts.length).toBe(0)
  await $.turn.complete(DONE)
  for (let i = 0; i < 30; i++) await clock.settle()
  expect(toasts).toEqual(['✓ 本轮完成，用时 1m30s'])
  expect(notified).toEqual(['✓ 本轮完成，用时 1m30s'])
  expect(keys).toEqual(['turn-done'])
  expect(chimes).toBe(1)
  // The summary lands, then the debounced refresh draws it.
  await clock.advance(1_000)
  for (let i = 0; i < 30; i++) await clock.settle()

  const ui = await $.ui.mount({ plugin: 'hud', surface: 'terminal', ...BAND })
  expect(await ui.find({ type: 'Text', text: '✎ 给 HUD 加提醒与摘要' })).toBeDefined()
  await ui.unmount()

  // The person typing again takes the notification back, once.
  expect(cancelled).toEqual([])
  await $.prompt.submit({ origin: { kind: 'composer' }, wait: false, text: 'next' })
  await $.prompt.submit({ origin: { kind: 'composer' }, wait: false, text: 'again' })
  for (let i = 0; i < 30; i++) await clock.settle()
  expect(cancelled).toEqual(['turn-done'])
})

test('context crossing a threshold toasts once', { options: { contextAlerts: '80,90' } }, async ($, on) => {
  contextPercent = 85
  try {
    const clock = host(on)
    const toasts: string[] = []
    on('ui.toast', ($, e) => {
      toasts.push(e.text)
      return { value: undefined }
    })
    await $.session.start({ cwd: CWD, surface: 'terminal', isInteractive: true })
    for (let i = 0; i < 30; i++) await clock.settle()
    await clock.advance(15_000)
    for (let i = 0; i < 30; i++) await clock.settle()
    expect(toasts).toEqual(['上下文已用 80%，可以考虑 /compact'])
  } finally {
    contextPercent = 23
  }
})

// Claude Code's own cache of its usage endpoint, as .claude.json keeps it.
const claudeJson = (fetchedAtMs: number, fablePercent: number, resetsAt = '2027-01-01T00:00:00.754523+00:00') =>
  JSON.stringify({
    numStartups: 3,
    cachedUsageUtilization: {
      fetchedAtMs,
      utilization: {
        five_hour: { utilization: 25, resets_at: '2026-10-02T09:00:00.1+00:00' },
        seven_day_opus: { utilization: 12, resets_at: resetsAt },
        seven_day_sonnet: null,
        limits: [
          { kind: 'session', percent: 25, resets_at: '2026-10-02T09:00:00+00:00', scope: null },
          { kind: 'weekly_scoped', percent: fablePercent, resets_at: resetsAt, scope: { model: { id: null, display_name: 'Fable' }, surface: null } },
        ],
      },
    },
  })

test('model-scoped weekly windows come from Claude Code\'s usage cache', async () => {
  const now = Date.parse('2026-10-02T06:00:00Z')
  const cache = usageCacheOf(claudeJson(now - 60_000, 33))
  expect(currentScoped(cache, now)).toEqual([
    { display_name: 'Fable', utilization: 33, resets_at: '2027-01-01T00:00:00.754Z' },
    { display_name: 'Opus', utilization: 12, resets_at: '2027-01-01T00:00:00.754Z' },
  ])
  // Over an hour old, Claude Code itself no longer trusts it; a window past its reset is gone.
  expect(currentScoped(cache, now + 2 * 3600_000)).toEqual([])
  expect(currentScoped(usageCacheOf(claudeJson(now, 33, '2026-10-01T00:00:00Z')), now)).toEqual([])
  expect(usageCacheOf('{"numStartups":1}')).toBe(null)
  expect(usageCacheOf('not json')).toBe(null)
})

test('the Fable window shows beside the 5-hour one and toasts at a threshold', { options: { usageAlerts: '30' } }, async ($, on) => {
  const path = `${HOME}/.claude.json`
  FILES[path] = claudeJson(Date.now(), 33)
  try {
    const clock = host(on)
    const toasts: string[] = []
    on('ui.toast', ($, e) => {
      toasts.push(e.text)
      return { value: undefined }
    })
    on('ui.render', ($, e) => {
      const { Box } = $.ui.resolve(e)
      return <Box key="core" />
    })
    await $.session.start({ cwd: CWD, surface: 'terminal', isInteractive: true })
    for (let i = 0; i < 30; i++) await clock.settle()
    const ui = await $.ui.mount({ plugin: 'hud', surface: 'terminal', ...BAND })
    const shown = (await ui.findAll({ type: 'Text' })).map(t => t.text).join('')
    expect(/Fable[^│]*33%/.test(shown)).toBe(true)
    expect(toasts).toEqual(['Fable 周额度已用 30%'])
    await ui.unmount()
  } finally {
    delete FILES[path]
  }
})

test('a phone\'s narrow band sheds the duration and an unused model limit', async ($, on) => {
  const path = `${HOME}/.claude.json`
  const config = `${HOME}/.claude/plugins/claude-hud/config.json`
  FILES[path] = claudeJson(Date.now(), 0)
  FILES[config] = JSON.stringify({ ...JSON.parse(CONFIG), display: { ...JSON.parse(CONFIG).display, showDuration: true } })
  try {
    const clock = host(on)
    on('ui.render', ($, e) => {
      const { Box } = $.ui.resolve(e)
      return <Box key="core" />
    })
    await $.session.start({ cwd: CWD, surface: 'terminal', isInteractive: true })
    const drawn = async (bodyColumns: number) => {
      const band = { ...BAND, props: { ...BAND.props, bodyColumns } }
      // The first draw learns the width; the pass it schedules draws to it.
      await (await $.ui.mount({ plugin: 'hud', surface: 'terminal', ...band })).unmount()
      await clock.advance(1000)
      for (let i = 0; i < 30; i++) await clock.settle()
      const ui = await $.ui.mount({ plugin: 'hud', surface: 'terminal', ...band })
      const shown = (await ui.findAll({ type: 'Text' })).map(t => t.text).join('')
      await ui.unmount()
      return shown
    }
    const wide = await drawn(140)
    expect(wide).toContain('Fable')
    expect(wide).toContain('⏱')
    const narrow = await drawn(46)
    expect(narrow).not.toContain('Fable')
    expect(narrow).not.toContain('⏱')
    expect(narrow).toContain('25%')
  } finally {
    delete FILES[path]
    FILES[config] = CONFIG
  }
})

test('detail pane lists tool time and the spend history', async ($, on) => {
  const today = new Date(Date.parse('2026-10-02T06:01:00Z'))
  const day = (n: number) => addDays(`${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, '0')}-${String(today.getDate()).padStart(2, '0')}`, n)
  const clock = host(on, { history: { [day(-1)]: 2, [day(-2)]: 1 } })
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('ui.panes', () => ({ value: [] }))
  on('turn.start', ($, e) => ({ turnId: e.turnId }))
  on('turn.complete', ($, e) => ({ text: e.answer }))
  await $.session.start({ cwd: CWD, surface: 'terminal', isInteractive: true })
  for (let i = 0; i < 30; i++) await clock.settle()
  await $.session.append({ message: { type: 'assistant', role: 'assistant', content: [{ type: 'tool_use', id: 'u1', name: 'Bash', input: { command: 'ls' } }] }, door: 'response', origin: { kind: 'model', model: 'm' }, uuid: 'u1-use' } as never)
  await $.session.append({ message: { type: 'user', role: 'user', content: [{ type: 'tool_result', tool_use_id: 'u1', content: 'ok' }] }, door: 'tool-result', origin: { kind: 'tool', tool: 'Bash' }, uuid: 'u1-result' } as never)
  // A Code Mode script, the Poll waiting on it, and its calls once it has run: counted, not timed.
  for (const [id, name] of [['s1', 'REPL'], ['p1', 'Poll'], ['repl_1', 'Bash'], ['repl_2', 'Grep']] as const) {
    await $.session.append({ message: { type: 'assistant', role: 'assistant', content: [{ type: 'tool_use', id, name, input: {} }] }, door: 'response', origin: { kind: 'model', model: 'm' }, uuid: `${id}-use` } as never)
    await $.session.append({ message: { type: 'user', role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: '' }] }, door: 'tool-result', origin: { kind: 'tool', tool: name }, uuid: `${id}-result` } as never)
  }
  await $.turn.start({ text: 'hi', turnId: 't1' })
  await $.turn.complete(DONE)
  const opened = await $.command.run({
    origin: { kind: 'composer' },
    presentation: { isFullscreen: false, columns: 120 },
    command: 'hud',
    args: 'detail',
  })
  expect(opened.text).toBe('HUD 详情面板已打开（/hud detail 关闭）')
  for (const surface of SURFACES) {
    const pane = await $.ui.mount({
      plugin: 'hud',
      surface,
      component: 'Pane',
      requestId: 'hud-detail',
      props: { title: 'HUD 详情', isFocused: false, bodyColumns: 80, placement: 'dock', scroll: { offset: 0, bodyRows: 30 }, view: {} },
    })
    expect(await pane.find({ type: 'Text', text: 'Bash' })).toBeDefined()
    const shown = (await pane.findAll({ type: 'Text' })).map(t => t.text).join('')
    expect(shown).toContain('REPL×1 内含调用 2 个')
    expect(/Bash×1 共 \S+ 均 \S+ · 脚本内 ×1/.test(shown)).toBe(true)
    expect(shown).toContain('Grep脚本内 ×1')
    expect(shown).not.toContain('Poll')
    expect(/连续 2 天/.test(shown)).toBe(true)
    expect(shown).toContain('最近几轮')
    expect(/#1 · .* · 上下文 \+0/.test(shown)).toBe(true)
    await pane.unmount()
  }
})

test('alerts and the turn-done toast are off by default', async ($, on) => {
  contextPercent = 95
  try {
    const clock = host(on)
    const toasts: string[] = []
    on('ui.toast', ($, e) => {
      toasts.push(e.text)
      return { value: undefined }
    })
    on('turn.complete', ($, e) => ({ text: e.answer }))
    await $.session.start({ cwd: CWD, surface: 'terminal', isInteractive: true })
    for (let i = 0; i < 30; i++) await clock.settle()
    await $.turn.complete({ ...DONE, durationMs: 600_000 })
    for (let i = 0; i < 30; i++) await clock.settle()
    expect(toasts).toEqual([])
  } finally {
    contextPercent = 23
  }
})

test('every locale carries every message with the same placeholders', async () => {
  const holes = (text: unknown) =>
    [...new Set(Object.values(typeof text === 'string' ? { other: text } : (text as object)).flatMap(v => String(v).match(/\{\w+\}/g) ?? []))].sort()
  for (const [lang, messages] of Object.entries(MESSAGES)) {
    for (const [key, text] of Object.entries(MESSAGES.en)) {
      expect([lang, key, holes((messages as Record<string, unknown>)[key])]).toEqual([lang, key, holes(text)])
    }
  }
})

test('plurals, money and percent spacing follow the language', async () => {
  expect(m('git.dirty', { n: 1 }, 'en')).toBe('1 uncommitted change')
  expect(m('git.dirty', { n: 21 }, 'ru')).toBe('21 незакоммиченное изменение')
  expect(m('git.dirty', { n: 22 }, 'ru')).toBe('22 незакоммиченных изменения')
  expect(m('git.dirty', { n: 25 }, 'ru')).toBe('25 незакоммиченных изменений')
  expect(m('streak', { n: 3 }, 'de')).toBe('3 Tage in Folge')
  expect(m('alert.fiveHour', { p: 80 }, 'fr')).toBe('Limite de 5 heures utilisée à 80\u00a0%')
  expect(money(3.2, 'en')).toBe('$3.20')
  expect(money(3.2, 'de')).toBe('3,20\u00a0$')
  expect(money(3.2, 'ja')).toBe('$3.20')
})

test('the band follows claude-hud\'s language', async ($, on) => {
  const config = FILES[`${HOME}/.claude/plugins/claude-hud/config.json`]!
  FILES[`${HOME}/.claude/plugins/claude-hud/config.json`] = config.replace('"zh-Hans"', '"de"')
  try {
    const clock = host(on)
    on('ui.render', ($, e) => {
      const { Box } = $.ui.resolve(e)
      return <Box key="core" />
    })
    registered.length = 0
    await $.session.start({ cwd: CWD, surface: 'terminal', isInteractive: true })
    for (let i = 0; i < 30; i++) await clock.settle()
    expect(registered[0]).toBe('claude-hud-Leiste ein- oder ausblenden; detail öffnet den Detailbereich; theme wechselt das Design')
    const ui = await $.ui.mount({ plugin: 'hud', surface: 'terminal', ...BAND })
    const shown = (await ui.findAll({ type: 'Text' })).map(t => t.text).join('')
    expect(/Kontext/.test(shown)).toBe(true)
    await ui.unmount()
  } finally {
    FILES[`${HOME}/.claude/plugins/claude-hud/config.json`] = config
    setLanguage('zh-Hans')
  }
})

test('showAgents brings claude-hud\'s subagent lines back', { options: { showAgents: true } }, async ($, on) => {
  const clock = host(on)
  on('ui.render', ($, e) => {
    const { Box } = $.ui.resolve(e)
    return <Box key="core" />
  })
  await $.session.start({ cwd: CWD, surface: 'terminal', isInteractive: true })
  for (let i = 0; i < 30; i++) await clock.settle()
  const ui = await $.ui.mount({ plugin: 'hud', surface: 'terminal', ...BAND })
  const shown = (await ui.findAll({ type: 'Text' })).map(t => t.text).join('')
  expect(/Map the repo/.test(shown)).toBe(true)
  await ui.unmount()
})

const COMMAND = { origin: { kind: 'composer' }, presentation: { isFullscreen: false, columns: 120 }, command: 'hud' } as const

async function bandText($: Engine): Promise<string> {
  const ui = await $.ui.mount({ plugin: 'hud', surface: 'terminal', ...BAND })
  const shown = (await ui.findAll({ type: 'Text' })).map(t => t.text).join('')
  await ui.unmount()
  return shown
}

test('the theme option swaps glyphs and palette, and the anime mascot joins', { options: { theme: 'sakura' } }, async ($, on) => {
  const clock = host(on)
  on('ui.render', ($, e) => {
    const { Box } = $.ui.resolve(e)
    return <Box key="core" />
  })
  await $.session.start({ cwd: CWD, surface: 'terminal', isInteractive: true })
  for (let i = 0; i < 30; i++) await clock.settle()
  const ui = await $.ui.mount({ plugin: 'hud', surface: 'terminal', ...BAND })
  const shown = (await ui.findAll({ type: 'Text' })).map(t => t.text).join('')
  expect(/🌸Opus 5\.5/.test(shown) || /🌸 Opus 5\.5/.test(shown)).toBe(true)
  expect(/🍡 main\*/.test(shown)).toBe(true)
  expect(/git:\(/.test(shown)).toBe(false)
  expect(/💗 上下文/.test(shown)).toBe(true)
  expect(/ ✿ /.test(shown)).toBe(true)
  // A tool is running in the transcript: the mascot is busy.
  expect(shown.includes('(๑•̀ㅂ•́)و✧')).toBe(true)
  await ui.unmount()
})

test('/hud theme lists, switches, and writes the theme row', async ($, on) => {
  const clock = host(on)
  on('ui.render', ($, e) => {
    const { Box } = $.ui.resolve(e)
    return <Box key="core" />
  })
  await $.session.start({ cwd: CWD, surface: 'terminal', isInteractive: true })
  for (let i = 0; i < 30; i++) await clock.settle()
  expect(/proj git:\(main\*\)/.test(await bandText($))).toBe(true)
  const listed = await $.command.run({ ...COMMAND, args: 'theme' })
  expect(listed.text!.startsWith('HUD 主题（当前 classic）')).toBe(true)
  expect(listed.text!.includes('powerline*')).toBe(true)
  const unknown = await $.command.run({ ...COMMAND, args: 'theme nope' })
  expect(unknown.text!.startsWith('没有名为 nope 的主题')).toBe(true)
  const set = await $.command.run({ ...COMMAND, args: 'theme emoji' })
  expect(set.text!.startsWith('HUD 主题：emoji')).toBe(true)
  await clock.advance(1_000)
  for (let i = 0; i < 30; i++) await clock.settle()
  const emoji = await bandText($)
  expect(/🤖 Opus/.test(emoji) && /📂 proj 🌿 main/.test(emoji) && /⏳ Read/.test(emoji)).toBe(true)
  await $.command.run({ ...COMMAND, args: 'theme next' })
  await $.command.run({ ...COMMAND, args: 'theme reset' })
  expect(rows).toEqual([['hud.theme', 'emoji'], ['hud.theme', 'sakura'], ['hud.theme', 'classic']])
  await clock.advance(1_000)
  for (let i = 0; i < 30; i++) await clock.settle()
  expect(/proj git:\(main\*\)/.test(await bandText($))).toBe(true)
})

test('a theme an older version kept in the store moves to the theme row', { options: { theme: 'neon' } }, async ($, on) => {
  const clock = host(on, { theme: 'mecha' })
  on('ui.render', ($, e) => {
    const { Box } = $.ui.resolve(e)
    return <Box key="core" />
  })
  await $.session.start({ cwd: CWD, surface: 'terminal', isInteractive: true })
  for (let i = 0; i < 30; i++) await clock.settle()
  expect(rows).toEqual([['hud.theme', 'mecha']])
  const shown = await bandText($)
  expect(/◢UNIT·Opus 5\.5/.test(shown) || /◢ UNIT·Opus 5\.5/.test(shown)).toBe(true)
  expect(/ ┃ /.test(shown)).toBe(true)
})

test('/hud off hides the HUD where it was typed, and writes that side\'s row; all takes both', async ($, on) => {
  const clock = host(on)
  on('ui.render', ($, e) => {
    const { Box } = $.ui.resolve(e)
    return <Box key="core" />
  })
  const appShows = async () => {
    const ui = await $.ui.mount({ plugin: 'hud', surface: 'desktop', ...BAND })
    const shown = (await ui.findAll({ type: 'Text' })).some(t => t.text === '25%')
    await ui.unmount()
    return shown
  }
  await $.session.start({ cwd: CWD, surface: 'terminal', isInteractive: true })
  for (let i = 0; i < 30; i++) await clock.settle()
  expect((await $.command.run({ ...COMMAND, args: 'off' })).text).toBe(m('cmd.hidden', { where: m('where.terminal') }))
  expect(await bandText($)).not.toContain('proj')
  // The desktop app attached to the same session keeps its HUD.
  expect(await appShows()).toBe(true)
  await $.command.run({ ...COMMAND, args: 'off' })
  await $.command.run({ ...COMMAND, args: '' })
  expect(rows).toEqual([['hud.visible', false], ['hud.visible', true]])
  // From the phone over Remote Control: the apps' side.
  expect((await $.command.run({ ...COMMAND, origin: { kind: 'bridge' }, args: 'off' })).text).toBe(m('cmd.hidden', { where: m('where.app') }))
  expect(await appShows()).toBe(false)
  expect(await bandText($)).toContain('proj')
  rows = []
  expect((await $.command.run({ ...COMMAND, args: 'on all' })).text).toBe(m('cmd.shown', { where: m('where.all') }))
  expect(rows).toEqual([['hud.visibleApp', true]])
  expect(await appShows()).toBe(true)
})

test('powerline puts segments on backgrounds joined by caps, two cells wider', async () => {
  const theme = findTheme('powerline')!
  const [row] = applyTheme([[{ text: 'a', color: 'cyan' }, { text: ' │ ', dimColor: true }, { text: 'bc' }]], theme)
  expect(row!.map(s => s.text).join('')).toBe(' a \ue0b0 bc \ue0b0')
  expect(row![0]!.backgroundColor).toBe('#313244')
  expect(row![3]).toEqual({ text: '\ue0b0', color: '#313244', backgroundColor: '#45475a' })
  expect(row![row!.length - 1]).toEqual({ text: '\ue0b0', color: '#45475a' })
  // The rule between the HUD's parts stays bare.
  expect(applyTheme([[{ text: '────', dimColor: true }]], theme)).toEqual([[{ text: '────', dimColor: true }]])
})

test('gradient bars keep warning colors; moods follow the gauges', async () => {
  const theme = findTheme('rainbow')!
  const [calm] = applyTheme([[{ text: 'x' }, { text: '███', color: '#38ef7d' }, { text: '░', dimColor: true }]], theme)
  expect(calm!.slice(1, 4).map(s => s.color)).toEqual([gradientAt(theme.gradient!, 0), gradientAt(theme.gradient!, 1 / 3), gradientAt(theme.gradient!, 2 / 3)])
  const hot = [{ text: 'x' }, { text: '███', color: '#ff0844' }]
  expect(applyTheme([hot], theme)[0]!.slice(0, 2)).toEqual(hot)
  expect(gradientAt(['#000000', '#ffffff'], 0.5)).toBe('#808080')
  expect([moodOf(10, 0, false), moodOf(10, 0, true), moodOf(75, 0, false), moodOf(90, 0, true), moodOf(10, 100, false)])
    .toEqual(['calm', 'busy', 'worried', 'panic', 'out'])
  expect(new Set(THEMES.map(t => t.name)).size).toBe(THEMES.length)
  // No emoji that needs U+FE0F, which the renderer misjudges.
  expect(THEMES.some(t => JSON.stringify(t).includes('\ufe0f'))).toBe(false)
})

test('the palette fills claude-hud\'s default colors and leaves the person\'s own', async () => {
  const neon = findTheme('neon')!
  const themed = applyPalette(mergeConfig({}), neon)
  expect([themed.colors.model, themed.colors.custom, themed.colors.label, themed.colors.barFilled]).toEqual(['#00e5ff', '#ff9e00', '#5c6b8a', '▰'])
  const own = applyPalette(mergeConfig({ colors: { ...DEFAULT_CONFIG.colors, model: 'red', barFilled: '#' } }), neon)
  expect([own.colors.model, own.colors.barFilled, own.colors.project]).toEqual(['red', '#', '#ff2bd6'])
  expect(applyPalette(mergeConfig({}), findTheme('classic')!).colors).toEqual(mergeConfig({}).colors)
})

test('the mascot leaves a narrow extras row before the warning does', async () => {
  setLanguage('en')
  try {
    const row = extrasLine({
      summary: null, exhaust: [], todayUsd: null, budgetUsd: 0, week: null,
      git: { dirty: 30, ahead: 0 }, gitDirtyWarn: 20, gitAheadWarn: 0, columns: 26, mascot: '(◕‿◕)♡',
    })
    expect(row.map(s => s.text).join('')).toBe('⚠ 30 uncommitted changes')
  } finally {
    setLanguage('zh-Hans')
  }
})

test('the context counts against the auto-compact window, as /context does, alerts too', { options: { contextAlerts: '80' } }, async ($, on) => {
  const clock = host(on)
  on('session.measure', ($, e) => ({ changed: e.changed }))
  on('turn.start', ($, e) => ({ turnId: e.turnId }))
  const toasts: string[] = []
  on('ui.toast', ($, e) => {
    toasts.push(e.text)
    return { value: undefined }
  })
  on('ui.render', ($, e) => {
    const { Box } = $.ui.resolve(e)
    return <Box key="core" />
  })
  compact = { rawMaxTokens: 90_000, isAutoCompactEnabled: true, autoCompactThreshold: 80_000 }
  try {
    await $.session.start({ cwd: CWD, surface: 'terminal', isInteractive: true })
    for (let i = 0; i < 30; i++) await clock.settle()
    expect(await bandText($)).toContain('45k/90k')
    // 40% of the model's window, 89% of the one that compacts.
    await $.session.measure({ ...MEASURE, context: { tokens: 80_000, window: 200_000, percent: 40 } })
    expect(toasts).toEqual(['上下文已用 80%，可以考虑 /compact'])
    // Auto-compaction off: the model's window again, read at the next turn.
    compact = { rawMaxTokens: 90_000, isAutoCompactEnabled: false }
    await $.turn.start({ text: 'hi', turnId: 't1' })
    await clock.advance(15_000)
    for (let i = 0; i < 30; i++) await clock.settle()
    expect(await bandText($)).toContain('45k/200k')
  } finally {
    compact = null
  }
})

const MEASURE: SessionMeasureInput = { context: { tokens: 45_000, window: 200_000, percent: 23 }, rateLimits: [], changed: ['context'] }

test('a pushed measurement crossing a threshold toasts at once, and only once', { options: { contextAlerts: '80,90', usageAlerts: '75' } }, async ($, on) => {
  const clock = host(on)
  const toasts: string[] = []
  on('ui.toast', ($, e) => {
    toasts.push(e.text)
    return { value: undefined }
  })
  on('session.measure', ($, e) => ({ changed: e.changed }))
  await $.session.start({ cwd: CWD, surface: 'terminal', isInteractive: true })
  for (let i = 0; i < 30; i++) await clock.settle()
  expect(toasts).toEqual([])
  await $.session.measure({ ...MEASURE, context: { ...MEASURE.context, percent: 91 } })
  await $.session.measure({
    ...MEASURE,
    context: { ...MEASURE.context, percent: 92 },
    rateLimits: [{ kind: 'five_hour', percentUsed: 76 }, { kind: 'seven_day', percentUsed: 40 }],
    changed: ['context', 'rateLimits'],
  })
  expect(toasts).toEqual(['上下文已用 90%，可以考虑 /compact', m('alert.fiveHour', { p: 75 })])
})

test('a Remote Control delivery marks the bridge client and passes through untouched', async ($, on) => {
  FILES[SESSION_FILE] = sessionEntry('session_abc')
  try {
    const clock = host(on)
    on('ui.render', ($, e) => {
      const { Box } = $.ui.resolve(e)
      return <Box key="core" />
    })
    on('session.receive', ($, e) => ({ text: e.text }))
    await $.session.start({ cwd: CWD, surface: 'terminal', isInteractive: true })
    for (let i = 0; i < 30; i++) await clock.settle()
    const peer = await $.session.receive({ origin: { kind: 'scheduled-trigger' }, text: 'tick' })
    expect(peer.text).toBe('tick')
    await clock.advance(1_000)
    for (let i = 0; i < 30; i++) await clock.settle()
    expect(await bandText($)).not.toContain('已连接')
    const got = await $.session.receive({ origin: { kind: 'bridge' }, text: 'from phone' })
    expect(got.text).toBe('from phone')
    await clock.advance(1_000)
    for (let i = 0; i < 30; i++) await clock.settle()
    expect(await bandText($)).toContain('远程控制 已连接')
  } finally {
    FILES[SESSION_FILE] = sessionEntry(null)
  }
})

test('/hud theme with no name asks, and the answer switches like /hud theme <name>', async ($, on) => {
  const clock = host(on)
  let asked: { question: string; options: string[] } | null = null
  let answer: string | null = 'kawaii'
  on('tool.call', { tool: 'AskUserQuestion' }, ($, e) => {
    const q = (e as unknown as { questions: { question: string; options: { label: string }[] }[] }).questions[0]!
    asked = { question: q.question, options: q.options.map(o => o.label) }
    if (answer === null) return { deny: 'dismissed' }
    return { result: { questions: [], answers: { [q.question]: answer } }, text: answer }
  })
  await $.session.start({ cwd: CWD, surface: 'terminal', isInteractive: true })
  for (let i = 0; i < 30; i++) await clock.settle()
  const set = await $.command.run({ ...COMMAND, args: 'theme' })
  expect(asked!.question.startsWith('换哪套 HUD 主题？')).toBe(true)
  expect(asked!.options).toEqual([1, 2, 3, 4].map(i => THEMES[i]!.name))
  expect(set.text!.startsWith('HUD 主题：kawaii')).toBe(true)
  expect(rows).toEqual([['hud.theme', 'kawaii']])
  answer = 'nope'
  expect((await $.command.run({ ...COMMAND, args: 'theme' })).text!.startsWith('没有名为 nope 的主题')).toBe(true)
  answer = null
  expect((await $.command.run({ ...COMMAND, args: 'theme' })).text!.startsWith('HUD 主题（当前 kawaii）')).toBe(true)
})

test('the footer button hides and shows the HUD, keeping the modes beneath it', { options: { footerButton: true } }, async ($, on) => {
  const clock = host(on)
  on('ui.render', ($, e) => {
    const { Box, Text } = $.ui.resolve(e)
    return e.component === 'SessionMode' ? <Text key="mode">focus</Text> : <Box key="core" />
  })
  await $.session.start({ cwd: CWD, surface: 'terminal', isInteractive: true })
  for (let i = 0; i < 30; i++) await clock.settle()
  const footer = await $.ui.mount({ plugin: 'hud', surface: 'terminal', component: 'SessionMode', props: { modes: ['focus'] } })
  expect(await footer.find({ type: 'Button', key: 'hud-toggle' })).toBeDefined()
  expect(await footer.find({ type: 'Text', text: 'focus' })).toBeDefined()
  await footer.press({ key: 'hud-toggle' })
  expect(await bandText($)).not.toContain('proj')
  await footer.press({ key: 'hud-toggle' })
  expect(rows).toEqual([['hud.visible', false], ['hud.visible', true]])
  await footer.unmount()
})

test('the footer button is off by default, leaving the footer to the engine', async ($, on) => {
  host(on)
  on('ui.render', ($, e) => {
    const { Text } = $.ui.resolve(e)
    return <Text key="mode">focus</Text>
  })
  await $.session.start({ cwd: CWD, surface: 'terminal', isInteractive: true })
  const footer = await $.ui.mount({ plugin: 'hud', surface: 'terminal', component: 'SessionMode', props: { modes: ['focus'] } })
  expect(await footer.find({ type: 'Button', key: 'hud-toggle' })).toBeUndefined()
  await footer.unmount()
})

test('on Windows the band finds the home, the transcript and its lines without /usr/bin or /bin/sh', async ($, on) => {
  const home = 'C:/Users/u'
  const cwd = 'C:\\Users\\u\\proj'
  const transcript = `${home}/.claude/projects/C--Users-u-proj/sess-1.jsonl`
  const files: Record<string, string> = { [`${home}/.claude/plugins/claude-hud/config.json`]: CONFIG, [transcript]: LINES }
  const clock = mock.clock(on, { now: Date.parse('2026-10-02T06:01:00Z') })
  mock.store(on, {})
  mock.env(on, { USERPROFILE: 'C:\\Users\\u', OS: 'Windows_NT', TEMP: 'C:\\Users\\u\\AppData\\Local\\Temp' })
  on('config.set', ($, e) => ({ value: e.value }))
  on('session.start', ($, e) => ({ cwd: e.cwd }))
  // On Windows the engine hands `C:\...`; on POSIX it reads `C:/...` against its own cwd. The drive path, with `/`.
  const drive = (path: string) => {
    const slashed = path.replace(/\\/g, '/')
    return slashed.includes('C:/') ? slashed.slice(slashed.indexOf('C:/')) : slashed
  }
  const isNetwork = (path: string) => /^[\\/][\\/]/.test(path)
  const stat = (path: string) =>
    drive(path) in files ? { kind: 'file' as const, size: files[drive(path)]!.length, mtimeMs: 1, isLink: false, realPath: path } : null
  on('fs.exists', ($, e) => (isNetwork(e.path) ? { deny: 'a network location' } : { value: stat(e.path) !== null }))
  on('fs.stat', ($, e) => {
    const s = isNetwork(e.path) ? null : stat(e.path)
    return s ? { value: s } : { deny: 'ENOENT' }
  })
  on('fs.read', ($, e) => (drive(e.path) in files ? { value: files[drive(e.path)]! } : { deny: 'ENOENT' }))
  on('fs.list', () => ({ value: [] }))
  on('fs.write', () => ({ value: undefined }))
  const ran: string[] = []
  on('process.run', ($, e) => {
    ran.push(e.argv[0]!)
    if (e.argv[0]!.startsWith('/')) return { deny: 'ENOENT' }
    let stdout = ''
    if (e.argv[0] === 'powershell.exe' && drive(e.init?.env?.HUD_TAIL_PATH ?? '') === transcript && e.init?.env?.HUD_TAIL_AT === '0') {
      stdout = btoa(String.fromCharCode(...new TextEncoder().encode(LINES)))
    }
    return { value: { exitCode: stdout ? 0 : 1, stdout, stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }
  })
  on('session.id', () => ({ value: 'sess-1' }))
  on('session.cwd', () => ({ value: cwd }))
  on('session.repo', () => ({ value: null }))
  on('session.root', () => ({ value: cwd }))
  on('session.model', () => ({ value: 'claude-opus-5-5' }))
  on('session.usage', () => ({
    value: { startedAt: Date.parse('2026-10-02T06:00:00Z'), context: { tokens: 45_000, window: 200_000, percent: 23 }, rateLimits: [], cost: { usd: 1.23 } },
  }))
  on('session.info', () => ({ value: { transcriptPath: 'C:\\Users\\u\\.claude\\projects\\C--Users-u-proj\\sess-1.jsonl' } }))
  on('session.version', () => ({ value: { version: '2.1.318', base: '2.1.318', builtAt: '2026-10-01T00:00:00Z' } }))
  on('settings.read', () => ({ value: {} }))
  on('command.register', ($, e) => ({ value: { command: e.name } }))
  on('session.surfaces', () => ({ value: [] }))
  on('ui.render', ($, e) => {
    const { Box } = $.ui.resolve(e)
    return <Box key="core" />
  })
  await $.session.start({ cwd, surface: 'terminal', isInteractive: true })
  for (let i = 0; i < 30; i++) await clock.settle()
  const ui = await $.ui.mount({ plugin: 'hud', surface: 'terminal', ...BAND })
  const shown = (await ui.findAll({ type: 'Text' })).map(t => t.text).join('')
  expect(/Opus 5\.5/.test(shown)).toBe(true)
  expect(/45k\/200k/.test(shown)).toBe(true)
  // The transcript's lines came through PowerShell: the Read tool is listed.
  expect(/◐ Read/.test(shown)).toBe(true)
  expect(ran.some(cmd => cmd.startsWith('/usr/') || cmd === '/bin/sh')).toBe(false)
  await ui.unmount()
})
