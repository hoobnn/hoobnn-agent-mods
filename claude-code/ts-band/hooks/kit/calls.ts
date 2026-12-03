// Generated from claude-code/kit/calls.ts by scripts/sync-kit.sh: edit the source, then re-run it.
/**
 * Tool calls read from the rows a conversation keeps (`session.append`): the
 * count a mod keeps. On older builds a `tool.call` hook kept Code Mode off; on
 * 2.1.335 (verified) it does not, and hears a script's calls live, which a mod
 * that shows what runs now adds beside these rows (spinner).
 *
 * A call opens with its `tool_use` block (door `response`) and closes with its
 * `tool_result` (door `tool-result`). In Code Mode the model calls `REPL`; in auto
 * mode its result is at once `(dispatched #N)`, and the model mostly calls `Poll`
 * to wait for it. Each tool its script calls comes as a row pair of its own, with
 * an id that starts `repl_`, in one burst when the model is handed the script's
 * outcome (after Poll's result, or once the harness has waited the script out;
 * after the turn's `turn.complete`, before the next `turn.start`, when the
 * script awaited a background subagent), seconds after the call ran: no live
 * start, no time of its own. A successful one's text is
 * '' and `$.session.messages()` holds no result for it; a failed one carries the
 * error's text and `is_error`. A subagent a script starts raises SubagentStart
 * while the script runs, long before its Agent row, and `$.agent.list()` names
 * it then. What a tool stored (`structuredPatch`...) is not on the row;
 * `$.session.messages()` has it a tick later (`resultOf`).
 */
import type { SessionAppendInput, SessionMessage } from 'claude-code'

/** A call as its `tool_use` block named it. `isSynthetic` for one a Code Mode script made: `at` is when its row came, not when it ran. */
export type CallStart = { id: string; tool: string; input: Record<string, unknown>; agentId?: string; isSynthetic: boolean; at: number }
/** The same call once answered: what the model read ('' for a script's call that succeeded), and whether it failed or was refused. */
export type CallEnd = CallStart & { text: string; isError: boolean; isDenied: boolean; endedAt: number }

/** Code Mode's own tools: the script runner and its event poll. The calls a script makes come as rows of their own. */
export const PLUMBING: ReadonlySet<string> = new Set(['REPL', 'Poll'])

// The call never ran: a permission rule or the mode refused it, the user answered
// the prompt No (or Esc), or a PreToolUse hook blocked it.
const DENIED = /^(?:Permission to use .+ has been denied|Permission denied for |The user doesn't want to |PreToolUse:\S+ hook error: )/

// Calls left open (a turn aborted, a result row never kept) are dropped past this.
const MAX_OPEN = 500

type Block = { type?: unknown; id?: unknown; name?: unknown; input?: unknown; tool_use_id?: unknown; content?: unknown; is_error?: unknown }

function textOf(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .map(b => (b && typeof b === 'object' && (b as Block).type === 'text' && typeof (b as { text?: unknown }).text === 'string' ? (b as { text: string }).text : ''))
    .filter(Boolean)
    .join('\n')
}

function blocksOf(e: Pick<SessionAppendInput, 'message'>): Block[] {
  const content = (e.message as { content?: unknown } | undefined)?.content
  return Array.isArray(content) ? (content.filter(b => b && typeof b === 'object') as Block[]) : []
}

/**
 * The open calls of a session: `started` reads a `response` row, `ended` a
 * `tool-result` row, each returning the calls the row opened or closed.
 */
export function createCalls() {
  const open = new Map<string, CallStart>()
  return {
    started(e: Pick<SessionAppendInput, 'message' | 'agentId'>, at: number): CallStart[] {
      const found: CallStart[] = []
      for (const b of blocksOf(e)) {
        if (b.type !== 'tool_use' || typeof b.id !== 'string' || typeof b.name !== 'string') continue
        const input = b.input && typeof b.input === 'object' ? (b.input as Record<string, unknown>) : {}
        const call: CallStart = { id: b.id, tool: b.name, input, isSynthetic: b.id.startsWith('repl_'), at }
        if (e.agentId !== undefined) call.agentId = e.agentId
        open.set(b.id, call)
        found.push(call)
      }
      while (open.size > MAX_OPEN) open.delete(open.keys().next().value as string)
      return found
    },
    ended(e: Pick<SessionAppendInput, 'message' | 'agentId' | 'origin'>, at: number): CallEnd[] {
      const found: CallEnd[] = []
      for (const b of blocksOf(e)) {
        if (b.type !== 'tool_result' || typeof b.tool_use_id !== 'string') continue
        const id = b.tool_use_id
        const origin = e.origin as { kind?: unknown; tool?: unknown }
        const start = open.get(id) ?? {
          id,
          tool: origin.kind === 'tool' && typeof origin.tool === 'string' ? origin.tool : 'unknown',
          input: {},
          isSynthetic: id.startsWith('repl_'),
          at,
          ...(e.agentId !== undefined ? { agentId: e.agentId } : {}),
        }
        open.delete(id)
        const text = textOf(b.content)
        const isError = b.is_error === true
        found.push({ ...start, text, isError, isDenied: isError && DENIED.test(text), endedAt: at })
      }
      return found
    },
    /** The calls still running, oldest first. */
    running(): CallStart[] {
      return [...open.values()]
    },
    clear() {
      open.clear()
    },
  }
}

/**
 * What the tool stored for call `id` (`tool.call`'s `result` was this), from
 * `$.session.messages()` read a tick after its result row; undefined when none
 * was stored (a Code Mode script's call, a subagent's).
 */
export function resultOf(messages: readonly SessionMessage[], id: string): unknown {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]!
    const r = m.toolResults?.find(x => x.tool_use_id === id)
    if (r?.result !== undefined) return r.result
    const u = m.toolUses.find(x => x.tool_use_id === id)
    if (u?.result !== undefined) return u.result
  }
  return undefined
}
