# kit

What the Claude Code mods share. An installed mod reads no file outside its own folder, so `scripts/sync-kit.sh` copies each file here into the mods that import it (`<mod>/hooks/kit/`, with a "generated" header); `scripts/check.sh` fails when a copy drifts. Edit here, then run the script.

- `lang.ts`: the language a mod draws in (its `language` option, then Claude Code's `language` setting, then the locale, then English) and `createMessages`, which gives a mod `m(key, params)` over its own table.
- `options.ts`: readers for `register`'s options (`text`, `flag`, `count`, `oneOf`), so a mod's `config.ts` reads each `userConfig` field in one typed line.
- `band.tsx`: `stackAbove`, a mod's rows in the band above the prompt, over what the rest of the chain drew, two cells in.
- `calls.ts`: tool calls read from the rows the conversation keeps (`session.append`), each opened by its `tool_use` and closed by its `tool_result`, and `resultOf`, what a tool stored, from `$.session.messages()` a tick later. The rows are what a mod counts by. A `session.append` hook with no `door` matcher that reads the rows' tool calls keeps Code Mode off: hook `{ door: 'response' }` and `{ door: 'tool-result' }` apart. On Claude Code 2.1.335 (verified there, in `-p` and an interactive session) a `tool.call` hook does not keep Code Mode off, and it hears each call a script makes as it runs, so a mod that must know what runs now (spinner) hooks it, with a matcher that names its tools: a hook that may match WebFetch or WebSearch keeps them from moving to the background. On older builds any `tool.call` in a module's source kept Code Mode off, so spinner wants 2.1.335 or later.
- `band.tsx` also holds `bandOrder` and `spaceBand`, which every band mod's `AbovePromptList` hook runs: the rows in one order (spinner, todo-bar, receipt, hud, ts-band, hitokoto), and one dim rule as wide as the prompt's over the band (the engine's `[-]` sits at its end), drawn by whichever mod's row is first.
- `prefs.ts`: `/config` as the one place a mod's settings live. A command that changes a setting writes its row (`persist`); values older versions kept in `$.store` are applied at once (`keptRows`) and moved to their rows once the session is up (`migrateStore`).

The engine follows `$` only within the hooks module's own file (and `on(...)`, `$.env.get(...)` take literals there), so nothing here takes `$`: a mod hands `prefs.ts` closures over it (`prefsOf($)` in each `register.tsx`) and calls the rest with plain values.

The editor types `kit/` through `tsconfig.json`, which borrows the API types Claude Code lays in `ts-band/.claude-plugin/types/` (gitignored): load ts-band once in a fresh clone.
