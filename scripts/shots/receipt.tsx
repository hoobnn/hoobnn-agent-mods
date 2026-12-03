// The receipt band after a turn, for scripts/mod-shots.ts.
import type { On, SessionMessage } from 'claude-code'
import { mock, test } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'

const CWD = '/repo'
const BAND = {
  component: 'AbovePrompt',
  props: { hasSurvey: false, isWorking: false, maxRows: 10, bodyColumns: 88, scroll: { offset: 0, bodyRows: 9 }, view: {} },
} as const
const failing = new Set(['bun test'])

function host(on: On) {
  const clock = mock.clock(on, { now: 1_000_000 })
  mock.store(on, {})
  mock.env(on, { LANG: 'zh_CN.UTF-8' })
  on('command.register', ($, e) => ({ value: { command: e.name } }))
  on('ui.toast', () => ({ value: undefined }))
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
  return clock
}

// What the transcript stored for each main-thread call, as `$.session.messages()` reads it.
let kept: SessionMessage[] = []
let hostClock: { settle: () => Promise<void> } | null = null
let callId = 0

/** What a tool stores for a call, as Claude Code's own do. */
function resultFor(tool: string, input: Record<string, unknown>): unknown {
  if (tool === 'Edit') {
    const lines = String(input.new_string).split('\n').map(l => `+${l}`).concat(String(input.old_string).split('\n').map(l => `-${l}`))
    return { filePath: input.file_path, structuredPatch: [{ lines }], gitDiff: undefined }
  }
  if (tool === 'Write') return { type: 'create', filePath: input.file_path, content: input.content, structuredPatch: [] }
  return 'ok'
}

/** The model calls a tool and it is answered, as the conversation keeps the two rows (receipt reads those). */
async function call($: Engine, e: unknown): Promise<void> {
  const { tool, agentId, ...input } = e as { tool: string; agentId?: string } & Record<string, unknown>
  const id = `u${++callId}`
  const loop = agentId !== undefined ? { agentId } : {}
  await $.session.append({ message: { type: 'assistant', role: 'assistant', content: [{ type: 'tool_use', id, name: tool, input }] }, door: 'response', origin: { kind: 'model', model: 'm' }, uuid: `${id}-use`, ...loop } as never)
  const isError = tool === 'Bash' && failing.has(String(input.command))
  if (agentId === undefined && !isError) kept.push({ role: 'assistant', text: '', toolUses: [{ tool_use_id: id, tool, input, result: resultFor(tool, input), text: 'ok' }] } as never)
  await $.session.append({ message: { type: 'user', role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: isError ? 'exit 1' : 'ok', ...(isError ? { is_error: true } : {}) }] }, door: 'tool-result', origin: { kind: 'tool', tool }, uuid: `${id}-result`, ...loop } as never)
  await hostClock?.settle()
}

const lines = (n: number) => Array.from({ length: n }, (_, i) => `l${i}`).join('\n')

test('shots', async ($, on) => {
  const clock = host(on)
  await $.session.start({ cwd: CWD, surface: 'terminal', isInteractive: true })
  await clock.settle()
  await $.turn.start({ text: 'go', turnId: 't1' })
  for (const f of ['src/theme.ts', 'src/hud.ts', 'README.md']) await call($, { tool: 'Read', file_path: `${CWD}/${f}` } as never)
  await call($, { tool: 'Edit', file_path: `${CWD}/src/hud.ts`, old_string: lines(7), new_string: lines(42) } as never)
  await call($, { tool: 'Write', file_path: `${CWD}/src/themes/neon.ts`, content: lines(86) } as never)
  await call($, { tool: 'Bash', command: 'bun test' } as never)
  await call($, { tool: 'Edit', file_path: `${CWD}/src/theme.ts`, old_string: lines(3), new_string: lines(5) } as never)
  await call($, { tool: 'Bash', command: 'bun test tests/theme.test.ts' } as never)
  await call($, { tool: 'Bash', command: 'git status' } as never)
  await call($, { tool: 'Agent', description: 'review', prompt: 'review' } as never)
  await call($, { tool: 'Edit', file_path: `${CWD}/README.md`, old_string: lines(1), new_string: lines(4), agentId: 'a1' } as never)
  await $.turn.complete({ answer: 'ok', durationMs: 133_000, isAborted: false, turnId: 't1', reason: 'answer' } as never)
  const ui = await $.ui.mount({ plugin: 'receipt', surface: 'terminal', ...BAND })
  console.log(`@@SHOT preview ${JSON.stringify(await ui.drawn())}`)
  await ui.unmount()
})
