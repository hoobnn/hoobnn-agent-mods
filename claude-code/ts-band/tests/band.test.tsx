import type { On } from 'claude-code'
import { expect, mock, test } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'

import { MESSAGES, parseLanguage, resolveLanguage } from '../hooks/i18n'
import { isPickerOpen } from '../hooks/kit/band'
import { parseNodeSpec, parseStatus, selectNodes } from '../hooks/parse'


const STATUS = JSON.stringify({
  Peer: {
    a: { HostName: 'dev-box', Online: true, CurAddr: '1.2.3.4:5', Relay: 'lax' },
    b: { HostName: 'vps-west', Online: true, CurAddr: '', Relay: 'sfo' },
    c: { HostName: 'phone', Online: false, CurAddr: '', Relay: 'sfo' },
    d: { HostName: 'home-router', Online: true, CurAddr: '', PeerRelay: '10.0.0.1:40000' },
  },
})

const BAND = {
  component: 'AbovePrompt',
  props: { hasSurvey: false, isCollapsed: false, isWorking: false, maxRows: 10, bodyColumns: 160, scroll: { offset: 0, bodyRows: 9 }, view: {} },
} as const

test('parses link kinds', async () => {
  const byName = Object.fromEntries(parseStatus(STATUS).map(n => [n.name, n]))
  expect(byName['dev-box']?.link).toBe('direct')
  expect(byName['vps-west']?.link).toBe('derp')
  expect(byName['vps-west']?.via).toBe('sfo')
  expect(byName['phone']?.link).toBe('offline')
  expect(byName['home-router']?.link).toBe('peer-relay')
})

test('nodes option picks, orders and renames', async () => {
  const names = (spec: string) => selectNodes(parseStatus(STATUS), parseNodeSpec(spec)).map(n => n.name)
  expect(names('')).toEqual(['dev-box', 'home-router', 'phone', 'vps-west'])
  expect(names('VPS-West=美西, dev-box, nope')).toEqual(['美西', 'dev-box'])
})

// Two phones whose app reports one HostName; `tailscale status` tells them apart by DNS name.
const TWINS = JSON.stringify({
  MagicDNSSuffix: 'tail1.ts.net',
  Peer: {
    k1: { HostName: 'surge-ios', DNSName: 'phone-a-surge.tail1.ts.net.', Online: true, CurAddr: '1.2.3.4:5' },
    k2: { HostName: 'surge-ios', DNSName: 'phone-b-surge.tail1.ts.net.', Online: false },
    k3: { HostName: 'Mac mini', DNSName: 'mac-mini.tail9.ts.net.', Online: true, CurAddr: '1.2.3.5:5' },
  },
})

test('names nodes as tailscale status does', async () => {
  expect(parseStatus(TWINS).map(n => n.name)).toEqual(['mac-mini.tail9.ts.net', 'phone-a-surge', 'phone-b-surge'])
  // A HostName still picks, for `nodes` rows written before.
  expect(selectNodes(parseStatus(TWINS), parseNodeSpec('surge-ios=手机')).map(n => n.id)).toEqual(['k1'])
})

test('nodes sharing a HostName toast nothing while unchanged', { options: { intervalSeconds: 10 } }, async ($, on) => {
  const clock = host(on, () => ({ exitCode: 0, stdout: TWINS, stderr: '' }))
  const toasts: string[] = []
  on('ui.toast', ($, e) => {
    toasts.push(e.text)
    return { value: undefined }
  })
  await $.session.start(START)
  await clock.settle()
  await clock.advance(10_000)
  await clock.advance(10_000)
  expect(toasts).toEqual([])
})

const SURFACES = ['terminal', 'desktop'] as const

// The /config rows the plugin wrote, as `[key, value]`.
let rows: [string, unknown][] = []

function host(
  on: On,
  run: (argv: readonly string[]) => { exitCode: number; stdout: string; stderr: string },
  stored: Record<string, unknown> = {},
) {
  rows = []
  const clock = mock.clock(on)
  mock.store(on, stored)
  mock.env(on, { LANG: 'zh_CN.UTF-8' })
  on('command.register', ($, e) => ({ value: { command: e.name } }))
  on('config.set', ($, e) => {
    rows.push([e.key, e.value])
    return { value: e.value }
  })
  on('process.run', ($, e) => ({ value: { ...run(e.argv), isStdoutTruncated: false, isStderrTruncated: false } }))
  on('session.start', ($, e) => ({ cwd: e.cwd }))
  on('session.surfaces', () => ({ value: [] }))
  on('session.attach', ($, e) => ({ clientId: e.clientId }))
  on('ui.render', ($, e) => {
    const { Box } = $.ui.resolve(e)
    return <Box key="core" />
  })
  return clock
}

const START = { cwd: '/tmp', surface: 'terminal', isInteractive: true } as const

const RUN = { origin: { kind: 'composer' }, presentation: { isFullscreen: false, columns: 120 } } as const

/** The model calls Bash and the call is answered, as the conversation keeps the two rows; `denied` the refusal's text. */
async function bash($: Engine, id: string, command: string, denied?: string) {
  await $.session.append({ message: { type: 'assistant', role: 'assistant', content: [{ type: 'tool_use', id, name: 'Bash', input: { command } }] }, door: 'response', origin: { kind: 'model', model: 'm' }, uuid: `${id}-use` } as never)
  const result = denied ? { type: 'tool_result', tool_use_id: id, content: denied, is_error: true } : { type: 'tool_result', tool_use_id: id, content: 'ok' }
  await $.session.append({ message: { type: 'user', role: 'user', content: [result] }, door: 'tool-result', origin: { kind: 'tool', tool: 'Bash' }, uuid: `${id}-result` } as never)
}

test('band shows nodes and online count on every surface', async ($, on) => {
  const clock = host(on, () => ({ exitCode: 0, stdout: STATUS, stderr: '' }))
  await $.session.start(START)
  await clock.settle()
  for (const surface of SURFACES) {
    const ui = await $.ui.mount({ plugin: 'ts-band', surface, ...BAND })
    expect(await ui.find({ type: 'Text', text: 'TS 3/4' })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: 'DERP-sfo' })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: '中继' })).toBeDefined()
    // A direct node needs no look: only relayed and offline ones are listed.
    expect(await ui.find({ type: 'Text', text: 'dev-box ' })).toBeUndefined()
    expect(await ui.find({ type: 'Text', text: 'phone ' })).toBeDefined()
    await ui.unmount()
  }
})

test('a session the desktop app hosts polls once the desktop attaches', async ($, on) => {
  let reads = 0
  const clock = host(on, () => (reads++, { exitCode: 0, stdout: STATUS, stderr: '' }))
  await $.session.start({ cwd: '/tmp', surface: 'desktop', isInteractive: false })
  await clock.settle()
  expect(reads).toBe(0)
  await $.session.attach({ surface: 'desktop', clientId: 'desktop-1' })
  await $.session.attach({ surface: 'desktop', clientId: 'desktop-2' })
  await clock.settle()
  expect(reads).toBe(1)
  const ui = await $.ui.mount({ plugin: 'ts-band', surface: 'desktop', ...BAND })
  expect(await ui.find({ type: 'Text', text: 'TS 3/4' })).toBeDefined()
  await ui.unmount()
})

test('band shows read error', async ($, on) => {
  const clock = host(on, () => ({ exitCode: 1, stdout: '', stderr: 'not running' }))
  await $.session.start(START)
  await clock.settle()
  for (const surface of SURFACES) {
    const ui = await $.ui.mount({ plugin: 'ts-band', surface, ...BAND })
    expect(await ui.find({ type: 'Text', text: 'not running' })).toBeDefined()
    await ui.unmount()
  }
})

test('a failed read keeps the nodes and backs off', { options: { intervalSeconds: 10 } }, async ($, on) => {
  let isUp = true
  let calls = 0
  const clock = host(on, () => {
    calls += 1
    return isUp ? { exitCode: 0, stdout: STATUS, stderr: '' } : { exitCode: 1, stdout: '', stderr: 'not running' }
  })
  await $.session.start(START)
  await clock.settle()
  isUp = false
  await clock.advance(10_000)
  const ui = await $.ui.mount({ plugin: 'ts-band', surface: 'terminal', ...BAND })
  expect(await ui.find({ type: 'Text', text: 'TS 3/4' })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: 'not running' })).toBeDefined()
  await ui.unmount()
  // After a failure the next read waits two intervals, then four.
  const failed = calls
  await clock.advance(10_000)
  expect(calls).toBe(failed)
  await clock.advance(10_000)
  expect(calls).toBe(failed + 1)
})

test('a tailscale command Claude runs refreshes the band at once', async ($, on) => {
  let calls = 0
  const clock = host(on, () => {
    calls += 1
    return { exitCode: 0, stdout: STATUS, stderr: '' }
  })
  await $.session.start(START)
  await clock.settle()
  const before = calls
  await bash($, 'b1', 'ls')
  await clock.settle()
  expect(calls).toBe(before)
  // A refused call ran nothing.
  await bash($, 'b2', 'tailscale down', 'PreToolUse:Bash hook error: blocked')
  await clock.settle()
  expect(calls).toBe(before)
  await bash($, 'b3', 'sudo tailscale switch work')
  await clock.settle()
  expect(calls).toBe(before + 1)
})

test('tailscalePath option names the CLI', { options: { tailscalePath: '/opt/ts/tailscale' } }, async ($, on) => {
  const seen: string[] = []
  const clock = host(on, argv => {
    seen.push(argv[0]!)
    return { exitCode: 0, stdout: STATUS, stderr: '' }
  })
  await $.session.start(START)
  await clock.settle()
  expect(seen[0]).toBe('/opt/ts/tailscale')
})

test('nodes and hideOffline shape the band', { options: { nodes: 'phone=手机, dev-box', hideOffline: true } }, async ($, on) => {
  const clock = host(on, () => ({ exitCode: 0, stdout: STATUS, stderr: '' }))
  await $.session.start(START)
  await clock.settle()
  const ui = await $.ui.mount({ plugin: 'ts-band', surface: 'terminal', ...BAND })
  // The offline phone is hidden and dev-box is direct: one short mark.
  expect(await ui.find({ type: 'Text', text: '1/2' })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: '直连' })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: '手机 ' })).toBeUndefined()
  expect(await ui.find({ type: 'Text', text: 'vps-west ' })).toBeUndefined()
  await ui.unmount()
})

test('/ts off and on write the visible row', { options: { visible: false } }, async ($, on) => {
  const clock = host(on, () => ({ exitCode: 0, stdout: STATUS, stderr: '' }))
  await $.session.start(START)
  await clock.settle()
  const ui = await $.ui.mount({ plugin: 'ts-band', surface: 'terminal', ...BAND })
  expect(await ui.find({ type: 'Text', text: 'TS 3/4' })).toBeUndefined()
  await ui.unmount()

  const shown = await $.command.run({ ...RUN, command: 'ts', args: 'on' })
  expect(shown.text).toBe('Tailscale 横条已显示')
  expect(rows).toEqual([['ts-band.visible', true]])
})

test('an older /ts off kept in the store moves to the visible row', async ($, on) => {
  const clock = host(on, () => ({ exitCode: 0, stdout: STATUS, stderr: '' }), { isHidden: true })
  await $.session.start(START)
  await clock.settle()
  expect(rows).toEqual([['ts-band.visible', false]])
  const ui = await $.ui.mount({ plugin: 'ts-band', surface: 'terminal', ...BAND })
  expect(await ui.find({ type: 'Text', text: 'TS 3/4' })).toBeUndefined()
  await ui.unmount()
  // Moved once: the store no longer holds it.
  await $.session.start(START)
  await clock.settle()
  expect(rows).toEqual([['ts-band.visible', false]])
})

test('language: option, then the setting, then the locale', async () => {
  expect(parseLanguage('简体中文')).toBe('zh-Hans')
  expect(parseLanguage('繁體中文')).toBe('zh-Hant')
  expect(parseLanguage('zh_TW.UTF-8')).toBe('zh-Hant')
  expect(parseLanguage('Japanese')).toBe('ja')
  expect(parseLanguage('es-MX')).toBe('es')
  expect(parseLanguage('pt_BR.UTF-8')).toBe('pt-BR')
  expect(parseLanguage('Deutsch')).toBe('de')
  expect(parseLanguage('C')).toBe(null)
  expect(resolveLanguage('fr', '简体中文', ['ja_JP.UTF-8'])).toBe('fr')
  expect(resolveLanguage('auto', '简体中文', ['ja_JP.UTF-8'])).toBe('zh-Hans')
  expect(resolveLanguage('auto', undefined, [undefined, undefined, 'ko_KR.UTF-8'])).toBe('ko')
  expect(resolveLanguage('auto', 'Klingon', ['C'])).toBe('en')
  for (const messages of Object.values(MESSAGES)) expect(Object.keys(messages)).toEqual(Object.keys(MESSAGES.en))
})

test('the band speaks the language option', { options: { language: 'de' } }, async ($, on) => {
  const clock = host(on, () => ({ exitCode: 0, stdout: STATUS, stderr: '' }))
  await $.session.start(START)
  await clock.settle()
  const ui = await $.ui.mount({ plugin: 'ts-band', surface: 'terminal', ...BAND })
  expect(await ui.find({ type: 'Text', text: 'offline' })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: 'DERP-sfo' })).toBeDefined()
  await ui.unmount()
  const off = await $.command.run({ ...RUN, command: 'ts', args: 'off' })
  expect(off.text).toBe('Tailscale-Leiste ausgeblendet')
})

test('a picker open on the prompt: which drafts open one', async () => {
  expect(isPickerOpen('/')).toBe(true)
  expect(isPickerOpen('/spin')).toBe(true)
  expect(isPickerOpen('/spinner neon')).toBe(false)
  expect(isPickerOpen('看 @src/a')).toBe(true)
  expect(isPickerOpen('看 @src/a 再说')).toBe(false)
  expect(isPickerOpen('a/b')).toBe(false)
  expect(isPickerOpen('/spin', 0)).toBe(false)
})

test('the band steps aside while a picker is open', async ($, on) => {
  const clock = host(on, () => ({ exitCode: 0, stdout: STATUS, stderr: '' }))
  on('prompt.edit', ($, e) => {
    const text = e.text.slice(0, e.start) + e.inputText + e.text.slice(e.end)
    return { text, cursor: e.start + e.inputText.length }
  })
  on('prompt.submit', ($, e) => ({ text: e.text }))
  on('prompt.change', ($, e) => ({ text: e.text }))
  await $.session.start(START)
  await clock.settle()
  const shown = async () => {
    const ui = await $.ui.mount({ plugin: 'ts-band', surface: 'terminal', ...BAND })
    const text = await ui.find({ type: 'Text', text: 'TS 3/4' })
    await ui.unmount()
    return text !== undefined
  }
  // The engine raises `prompt.edit` on the person's keys; the test raises it the same way.
  const edit = ($.prompt as unknown as { edit: (e: object) => Promise<unknown> }).edit
  expect(await shown()).toBe(true)
  await edit({ origin: { kind: 'composer' }, text: '', cursor: 0, start: 0, end: 0, inputText: '/t' })
  expect(await shown()).toBe(false)
  await edit({ origin: { kind: 'composer' }, text: '/t', cursor: 2, start: 2, end: 2, inputText: 's ' })
  expect(await shown()).toBe(true)
  // A recalled `/command` from the history opens the picker with no key typed; a clear closes it.
  const change = ($.prompt as unknown as { change: (e: object) => Promise<unknown> }).change
  await change({ origin: { kind: 'history' }, text: '/ts', cursor: 3 })
  expect(await shown()).toBe(false)
  await change({ origin: { kind: 'clear' }, text: '', cursor: 0 })
  expect(await shown()).toBe(true)
})

test('a prompt reads the nodes again once the snapshot is 10 s old', async ($, on) => {
  let runs = 0
  const clock = host(on, () => {
    runs++
    return { exitCode: 0, stdout: STATUS, stderr: '' }
  })
  on('prompt.submit', ($, e) => ({ text: e.text }))
  await $.session.start(START)
  await clock.settle()
  expect(runs).toBe(1)
  // Fresh: the prompt leaves it to the timer.
  await $.prompt.submit({ origin: { kind: 'composer' }, wait: false, text: 'hi' })
  await clock.settle()
  expect(runs).toBe(1)
  await clock.advance(15_000)
  await $.prompt.submit({ origin: { kind: 'composer' }, wait: false, text: 'again' })
  await clock.settle()
  expect(runs).toBe(2)
})
