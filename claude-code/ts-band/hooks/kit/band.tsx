// Generated from claude-code/kit/band.tsx by scripts/sync-kit.sh: edit the source, then re-run it.
// A mod's rows in the band above the prompt. Several mods draw there, so each
// stacks its rows over what the rest of the chain drew (`await next(e)`)
// instead of replacing it, two cells in on a terminal, as the engine indents the
// lines under the prompt (the desktop app and other surfaces pad their own card). The hook stays the mod's own (`on('ui.render', ...)` is spelled
// in the hooks module): it yields to a survey, draws, and hands both here.
import type { Elements, RenderElement } from 'claude-code'

/**
 * Whether the prompt's draft has a picker open: a slash command being named
 * (`/sp`, before any space) or a file being mentioned (`@src/a`, the word at the
 * cursor). The engine draws the picker above the band, so a band steps aside
 * while one is open and the picker sits right on the prompt.
 */
export function isPickerOpen(text: string, cursor = text.length): boolean {
  const before = text.slice(0, cursor)
  return /^\/\S*$/.test(before) || /(^|\s)@\S*$/.test(before)
}

/**
 * Whether the person has collapsed the band (ctrl+x ctrl+a, `[-]`) on every
 * surface the mod has drawn on: the band hook notes `e.props.isCollapsed` each
 * draw, and a timer skips work nobody sees while `isFolded()` holds. One open
 * surface is enough to keep working; expanding redraws, so a skipped tick
 * leaves nothing stale on screen.
 */
export function createFold(): { note: (surface: string, isCollapsed: boolean) => void; isFolded: () => boolean } {
  const seen = new Map<string, boolean>()
  return {
    note: (surface, isCollapsed) => void seen.set(surface, isCollapsed),
    isFolded: () => seen.size > 0 && [...seen.values()].every(Boolean),
  }
}

/**
 * The order the band's rows stand in, top down, whichever of these mods are on: the
 * running turn's scene, the task list, the last turn's receipt, the HUD, the tailnet,
 * then the quote, nearest the prompt. A row of any other plugin keeps its place among
 * them after these. Every mod sorts the same way, so the order holds however the
 * chain runs, and `spaceBand` reads its first row from the sorted list.
 */
const BAND_ORDER = ['spinner', 'todo-bar', 'receipt', 'hud', 'ts-band', 'hitokoto']

export function bandOrder<R extends { plugin: string }>(rows: readonly R[]): R[] {
  const rank = (row: R) => {
    const at = BAND_ORDER.indexOf(row.plugin)
    return at === -1 ? BAND_ORDER.length : at
  }
  return rows.map((row, i) => ({ row, i })).sort((a, b) => rank(a.row) - rank(b.row) || a.i - b.i).map(x => x.row)
}

/**
 * The band under a dim rule as wide as the prompt's, on a terminal: nothing sets
 * the band apart from the transcript's last lines otherwise. The rule is the
 * band's first row, so the engine's `[-]` sits at its end rather than beside a
 * blank row. Several mods hook `AbovePromptList`, so only the one whose row comes
 * first draws the rule; the rest pass the list on as it is. A survey keeps the
 * band as the engine draws it.
 */
export function spaceBand(
  ui: Pick<Elements['terminal'], 'Box' | 'Text'>,
  list: RenderElement,
  props: { rows: readonly { plugin: string }[]; hasSurvey: boolean; bodyColumns: number },
  surface: string,
  plugin: string,
): RenderElement {
  if (surface !== 'terminal' || props.hasSurvey || props.rows[0]?.plugin !== plugin) return list
  const { Box, Text } = ui
  return (
    <Box flexDirection="column">
      <Text dimColor wrap="truncate-end">{'─'.repeat(Math.max(0, props.bodyColumns))}</Text>
      {list}
    </Box>
  )
}

export function stackAbove(
  ui: Pick<Elements['terminal'], 'Box'>,
  mine: RenderElement,
  below: RenderElement,
  surface: string,
): RenderElement {
  const { Box } = ui
  return (
    <Box flexDirection="column">
      <Box flexDirection="column" paddingLeft={surface === 'terminal' ? 2 : 0}>
        {mine}
      </Box>
      {below}
    </Box>
  )
}
