import type { On, SessionMessage } from 'claude-code'
import { expect, mock, test } from 'claude-code/testing'
import type { Engine, TestBody } from 'claude-code/testing'

import { MESSAGES } from '../hooks/i18n'
import { NO_WATCH, addCall, changeOf, isCheck, isReadOnlyCommand, labelOf, newReceipt, stepOf, totals, watchCall } from '../hooks/ledger'

const CWD = '/repo'
const START = { cwd: CWD, surface: 'terminal', isInteractive: true } as const
const RUN = { origin: { kind: 'composer' }, presentation: { isFullscreen: false, columns: 120 } } as const
const BAND = {
  component: 'AbovePrompt',
  props: { hasSurvey: false, isCollapsed: false, isWorking: false, maxRows: 10, bodyColumns: 140, scroll: { offset: 0, bodyRows: 9 }, view: {} },
} as const
const DONE = { answer: 'ok', durationMs: 133_000, isAborted: false, turnId: 't1', reason: 'answer' } as const
const RULES = { repeatFailures: 3, flipFlops: 2 }

// The /config rows the plugin wrote, and the toasts, in order.
let rows: [string, unknown][] = []
let toasts: string[] = []
// Commands the host fails, by command line.
let failing = new Set<string>()
// Panes opened, by id.
let panes: string[] = []
// What the transcript stored for each main-thread call, as `$.session.messages()` reads it.
let kept: SessionMessage[] = []
let hostClock: { settle: () => Promise<void> } | null = null
let callId = 0

/** What a tool stores for a call, as Claude Code's own do. */
function resultFor(tool: string, input: Record<string, unknown>): unknown {
  if (tool === 'Edit') return { filePath: input.file_path, structuredPatch: [{ lines: ['-a', '+b', '+c'] }], gitDiff: undefined }
  if (tool === 'Write') return { type: 'create', filePath: input.file_path, content: 'x\ny\nz', structuredPatch: [] }
  return 'ok'
}

/**
 * The model calls a tool and it is answered, as the conversation keeps the two rows. A
 * subagent's transcript stores no result: its edits count from their arguments.
 */
async function call($: Engine, e: unknown): Promise<void> {
  const { tool, agentId, ...input } = e as { tool: string; agentId?: string } & Record<string, unknown>
  const id = `u${++callId}`
  const loop = agentId !== undefined ? { agentId } : {}
  await $.session.append({ message: { type: 'assistant', role: 'assistant', content: [{ type: 'tool_use', id, name: tool, input }] }, door: 'response', origin: { kind: 'model', model: 'm' }, uuid: `${id}-use`, ...loop } as never)
  const isError = tool === 'Bash' && failing.has(String(input.command))
  if (agentId === undefined && !isError) kept.push({ role: 'assistant', text: '', toolUses: [{ tool_use_id: id, tool, input, result: resultFor(tool, input), text: 'ok' }] })
  const content = isError ? 'exit 1' : 'ok'
  await $.session.append({ message: { type: 'user', role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content, ...(isError ? { is_error: true } : {}) }] }, door: 'tool-result', origin: { kind: 'tool', tool }, uuid: `${id}-result`, ...loop } as never)
  await hostClock?.settle()
}

/** A Code Mode script's call, as its rows come once the script has run: an id of its own, no text, nothing stored. */
async function scripted($: Engine, e: unknown): Promise<void> {
  const { tool, ...input } = e as { tool: string } & Record<string, unknown>
  const id = `repl_${++callId}`
  await $.session.append({ message: { type: 'assistant', role: 'assistant', content: [{ type: 'tool_use', id, name: tool, input }] }, door: 'response', origin: { kind: 'model', model: 'm' }, uuid: `${id}-use` } as never)
  await $.session.append({ message: { type: 'user', role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: '' }] }, door: 'tool-result', origin: { kind: 'tool', tool }, uuid: `${id}-result` } as never)
  await hostClock?.settle()
}

function host(on: On) {
  rows = []
  toasts = []
  failing = new Set()
  panes = []
  const clock = mock.clock(on, { now: 1_000_000 })
  mock.store(on, {})
  mock.env(on, { LANG: 'zh_CN.UTF-8' })
  on('command.register', ($, e) => ({ value: { command: e.name } }))
  on('config.set', ($, e) => {
    rows.push([e.key, e.value])
    return { value: e.value }
  })
  on('ui.toast', ($, e) => {
    toasts.push(e.text)
    return { value: undefined }
  })
  on('ui.open', ($, e) => {
    panes.push(e.id)
    return { value: { isPlaced: true } }
  })
  on('session.cwd', () => ({ value: CWD }))
  on('session.start', ($, e) => ({ cwd: e.cwd }))
  on('turn.start', ($, e) => ({ turnId: e.turnId }))
  on('turn.complete', ($, e) => ({ text: e.answer }))
  kept = []
  on('session.messages', () => ({ value: kept as never }))
  on('ui.render', ($, e) => {
    const { Box } = $.ui.resolve(e)
    return <Box key="core" />
  })
  hostClock = clock
  return { clock }
}

async function band($: Parameters<TestBody>[0]): Promise<string> {
  const ui = await $.ui.mount({ plugin: 'receipt', surface: 'terminal', ...BAND })
  const texts = (await ui.findAll({ type: 'Text' })) as { text?: string }[]
  await ui.unmount()
  // The mark, then the row's outer Text (the nested ones repeat its pieces).
  return texts.slice(0, 2).map(t => t.text ?? '').join('')
}

const edit = (file: string, from: string, to: string) => ({ tool: 'Edit', file_path: `${CWD}/${file}`, old_string: from, new_string: to }) as never
const bash = (command: string) => ({ tool: 'Bash', command }) as never

test('ledger helpers', async () => {
  const call = { tool: 'Edit', input: { file_path: '/repo/src/a.ts' }, result: { gitDiff: { additions: 4, deletions: 1 } }, isError: false }
  expect(changeOf(call, '/repo')).toEqual({ path: 'src/a.ts', added: 4, removed: 1, isNew: false })
  let r = addCall(newReceipt('t', 0), call, '/repo', true)
  r = addCall(r, call, '/repo', true)
  r = addCall(r, { tool: 'Bash', input: { command: 'npm  test' }, result: '', isError: true }, '/repo', true)
  r = addCall(r, { tool: 'Agent', input: {}, result: {}, isError: false }, '/repo', true)
  expect(r.files).toEqual([{ path: 'src/a.ts', added: 8, removed: 2, isNew: false }])
  expect(totals(r)).toEqual({ added: 8, removed: 2 })
  expect(r.failed).toEqual(['npm test'])
  expect(r.agents).toBe(1)
  // A failing call re-run after an edit is iteration, not a loop.
  const fail = { tool: 'Bash', input: { command: 'npm test' }, result: '', isError: true }
  let w = watchCall(NO_WATCH, fail, RULES, '/repo').watch
  w = watchCall(w, fail, RULES, '/repo').watch
  w = watchCall(w, call, RULES, '/repo').watch
  expect(watchCall(w, fail, RULES, '/repo').alert).toBeNull()
  // So is one after a shell command that changed something; a read-only one changes nothing.
  const sed = { tool: 'Bash', input: { command: "sed -i '' s/a/b/ x" }, result: '', isError: false }
  const cat = { ...sed, input: { command: 'cat x' }, isReadOnly: true }
  w = watchCall(watchCall(NO_WATCH, fail, RULES, '/repo').watch, fail, RULES, '/repo').watch
  expect(watchCall(watchCall(w, sed, RULES, '/repo').watch, fail, RULES, '/repo').alert).toBeNull()
  expect(watchCall(watchCall(w, cat, RULES, '/repo').watch, fail, RULES, '/repo').alert?.kind).toBe('repeat')
  expect(labelOf({ tool: 'Bash', input: { command: 'x'.repeat(200) } }, '/repo').length).toBe(80)
  // Which shell commands only read, by their words; one not known changed something.
  for (const c of ['cat x', 'ls -la 2>&1', 'git status && git diff', 'grep -n a b | head -5', "sed -n '1,5p' x", 'FOO=1 rg x >/dev/null', 'grep -i a b', 'rg -i x | head']) expect(isReadOnlyCommand(c)).toBe(true)
  for (const c of ["sed -i '' s/a/b/ x", 'echo x > f', 'npm test', 'cat a >> b', 'ls && rm x', 'cat x | sed -i s/a/b/ y', "perl -pi -e 's/a/b/' x", '']) expect(isReadOnlyCommand(c)).toBe(false)
  // An edit nothing was stored for (a Code Mode script's, a subagent's) counts from its arguments.
  expect(changeOf({ tool: 'Edit', input: { file_path: '/repo/a.ts', old_string: 'a\nb', new_string: 'c' }, result: undefined, isError: false }, '/repo')).toEqual({ path: 'a.ts', added: 1, removed: 2, isNew: false })
  expect(changeOf({ tool: 'Write', input: { file_path: '/repo/b.ts', content: 'x\ny\n' }, result: undefined, isError: false }, '/repo')).toEqual({ path: 'b.ts', added: 2, removed: 0, isNew: false })
  const swap = { tool: 'Edit', input: { file_path: '/repo/a.ts', old_string: 'a\nb', new_string: 'c' }, result: undefined, isError: false }
  expect(stepOf(swap, changeOf(swap, '/repo')!).lines).toEqual(['@', '-a', '-b', '+c'])
  for (const table of Object.values(MESSAGES)) expect(Object.keys(table).sort()).toEqual(Object.keys(MESSAGES.en).sort())
})

test('a turn ends with its receipt above the prompt; the next turn clears it', async ($, on) => {
  const { clock } = host(on)
  await $.session.start(START)
  await clock.settle()
  await $.turn.start({ text: 'go', turnId: 't1' })
  await call($, { tool: 'Read', file_path: `${CWD}/a.ts` } as never)
  await call($, edit('src/a.ts', 'a', 'b'))
  await call($, { tool: 'Write', file_path: `${CWD}/src/new.ts`, content: 'x\ny\nz' } as never)
  failing.add('npm test')
  await call($, bash('npm test'))
  await call($, bash('ls'))
  // A subagent's edit counts toward the turn.
  await call($, { ...(edit('src/b.ts', 'a', 'b') as object), agentId: 'a1' } as never)
  expect(await band($)).toBe('')
  await $.turn.complete(DONE)
  // The subagent's edit came after the test: the turn ends unverified. Its transcript stores
  // no patch, so it counts from its arguments: one line for one.
  expect(await band($)).toBe('✓改动 3 个文件 +6 −2 · 命令 2 · 1 失败 · 读取 1 · 未验证')
  const listed = (await $.command.run({ ...RUN, command: 'receipt', args: '' })).text
  expect(listed).toContain('  src/new.ts  +3 −0  新建')
  expect(listed).toContain('失败的命令\n  ✗ npm test')
  expect(listed).toContain('⚠ 最后一次改代码之后没有跑过测试、构建或检查。')
  await $.turn.start({ text: 'again', turnId: 't2' })
  expect(await band($)).toBe('')
})

test('a Code Mode script\'s calls that come after its turn ended count on that turn\'s receipt', async ($, on) => {
  const { clock } = host(on)
  await $.session.start(START)
  await clock.settle()
  await $.turn.start({ text: 'go', turnId: 't1' })
  await call($, { tool: 'REPL', code: '...' } as never)
  await $.turn.complete(DONE)
  expect(await band($)).toBe('')
  // The script awaited a background subagent: its rows come before the next turn starts.
  await scripted($, edit('src/a.ts', 'a', 'b'))
  await scripted($, bash('npm test'))
  expect(await band($)).toBe('✓改动 1 个文件 +1 −1 · 命令 1')
  // Another call that late is not the turn's.
  await call($, bash('ls'))
  expect(await band($)).toBe('✓改动 1 个文件 +1 −1 · 命令 1')
  await $.turn.start({ text: 'again', turnId: 't2' })
  expect(await band($)).toBe('')
})

test('a subagent\'s run begins no receipt of its own: the turn that started it keeps its counts', async ($, on) => {
  const { clock } = host(on)
  await $.session.start(START)
  await clock.settle()
  await $.turn.start({ text: 'go', turnId: 't1' })
  await call($, edit('src/a.ts', 'a', 'b'))
  await $.turn.start({ text: 'look', turnId: 'a1', agentId: 'agent-1' })
  await call($, { ...(bash('npm test') as object), agentId: 'agent-1' })
  await $.turn.complete({ ...DONE, turnId: 'a1', agentId: 'agent-1' })
  await $.turn.complete(DONE)
  expect(await band($)).toContain('改动 1 个文件')
  expect(await band($)).toContain('命令 1')
})

test('a chat-only turn shows no receipt; an interrupted one is marked', async ($, on) => {
  const { clock } = host(on)
  await $.session.start(START)
  await clock.settle()
  await $.turn.start({ text: 'hi', turnId: 't1' })
  await $.turn.complete(DONE)
  expect(await band($)).toBe('')
  await $.turn.start({ text: 'go', turnId: 't2' })
  await call($, bash('ls'))
  await $.turn.complete({ ...DONE, turnId: 't2', reason: 'aborted', isAborted: true, durationMs: 5_000 })
  expect(await band($)).toBe('◼已中断，用时 5s · 命令 1')
})

test('the same call failing again and again toasts once; so does an edit undone and redone', async ($, on) => {
  const { clock } = host(on)
  await $.session.start(START)
  await clock.settle()
  await $.turn.start({ text: 'go', turnId: 't1' })
  failing.add('npm test')
  for (let i = 0; i < 5; i++) await call($, bash('npm test'))
  expect(toasts).toEqual(['⚠ 同一调用已连续失败 3 次：npm test'])
  await call($, edit('src/a.ts', 'x = 1', 'x = 2'))
  await call($, edit('src/a.ts', 'x = 2', 'x = 1'))
  await call($, edit('src/a.ts', 'x = 1', 'x = 2'))
  expect(toasts[1]).toBe('⚠ src/a.ts：来回改了 2 次')
  await $.turn.complete(DONE)
  expect(await band($)).toContain('⚠ 2')
})

test('commands that check the code', async () => {
  for (const command of ['npm test', 'cd web && pnpm run build', 'bash scripts/check.sh claude-code/hud', 'uv run pytest -q', 'npx tsc --noEmit', 'CI=1 go test ./...', 'cargo clippy', 'make', 'claude plugin test .'])
    expect([command, isCheck(command)]).toEqual([command, true])
  for (const command of ['ls', 'git commit -m test', 'cat test.sh', 'npm install', 'echo pytest'])
    expect([command, isCheck(command)]).toEqual([command, false])
})

test('code checked after its last edit, or prose alone, is not flagged', async ($, on) => {
  const { clock } = host(on)
  await $.session.start(START)
  await clock.settle()
  await $.turn.start({ text: 'go', turnId: 't1' })
  await call($, edit('src/a.ts', 'a', 'b'))
  await call($, bash('npm test'))
  await call($, edit('README.md', 'a', 'b'))
  await $.turn.complete(DONE)
  expect(await band($)).toBe('✓改动 2 个文件 +4 −2 · 命令 1')
})

test('flagUnverified off leaves the receipt unmarked', { options: { flagUnverified: false } }, async ($, on) => {
  const { clock } = host(on)
  await $.session.start(START)
  await clock.settle()
  await $.turn.start({ text: 'go', turnId: 't1' })
  await call($, edit('src/a.ts', 'a', 'b'))
  await $.turn.complete(DONE)
  expect(await band($)).toBe('✓改动 1 个文件 +2 −1')
})

test('/receipt replay steps through the turn\'s edits, one diff at a time', async ($, on) => {
  const { clock } = host(on)
  await $.session.start(START)
  await clock.settle()
  expect((await $.command.run({ ...RUN, command: 'receipt', args: 'replay' })).text).toBe('上一轮没有改动文件')
  await $.turn.start({ text: 'go', turnId: 't1' })
  await call($, edit('src/a.ts', 'a', 'b'))
  await call($, { tool: 'Write', file_path: `${CWD}/src/new.ts`, content: 'x\ny\nz' } as never)
  await $.turn.complete(DONE)
  const ui = await $.ui.mount({ plugin: 'receipt', surface: 'terminal', ...BAND })
  expect(await ui.find({ type: 'Button', key: 'replay' })).toBeDefined()
  await ui.unmount()
  expect(await $.command.run({ ...RUN, command: 'receipt', args: '' }).then(r => r.text)).toContain('/receipt replay')
  const opened = $.command.run({ ...RUN, command: 'receipt', args: 'replay' })
  await clock.settle()
  await clock.advance(200)
  expect((await opened).text).toBe('回放 2 处改动')
  expect(panes).toEqual(['receipt-replay'])
  // The band steps aside while the pane is open.
  expect(await band($)).toBe('')
  const pane = await $.ui.mount({
    plugin: 'receipt',
    surface: 'terminal',
    component: 'Pane',
    requestId: 'receipt-replay',
    props: { title: '改动回放', isFocused: true, bodyColumns: 80, placement: 'inline', scroll: { offset: 0, bodyRows: 20 }, view: {} },
  } as never)
  const texts = async () => ((await pane.findAll({ type: 'Text' })) as { text?: string }[]).map(t => t.text ?? '')
  let shown = await texts()
  expect(shown).toContain('▶ 第 1/2 处')
  expect(shown).toContain('src/a.ts')
  expect(shown).toContain('- a')
  expect(shown).toContain('+ c')
  await pane.press({ key: 'next' })
  shown = await texts()
  expect(shown).toContain('▶ 第 2/2 处')
  expect(shown).toContain('⋯ 第 1 行')
  expect(shown).toContain('+ z')
  await pane.unmount()
})

test('/receipt off and on write the visible row', { options: { repeatFailures: 0 } }, async ($, on) => {
  const { clock } = host(on)
  await $.session.start(START)
  await clock.settle()
  expect((await $.command.run({ ...RUN, command: 'receipt', args: '' })).text).toBe(MESSAGES['zh-Hans']['cmd.none'])
  await $.turn.start({ text: 'go', turnId: 't1' })
  failing.add('make')
  for (let i = 0; i < 4; i++) await call($, bash('make'))
  expect(toasts).toEqual([])
  await $.turn.complete(DONE)
  expect((await $.command.run({ ...RUN, command: 'receipt', args: 'off' })).text).toBe('回合回执已隐藏')
  expect(await band($)).toBe('')
  expect((await $.command.run({ ...RUN, command: 'receipt', args: 'on' })).text).toBe('回合回执已显示')
  expect(await band($)).toContain('4 失败')
  expect(rows).toEqual([
    ['receipt.visible', false],
    ['receipt.visible', true],
  ])
})
