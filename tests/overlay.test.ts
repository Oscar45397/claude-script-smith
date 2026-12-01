import { describe, expect, mock, test } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'
import type { On } from 'claude-code'

import { LINE_CHARS, MAX_LINES, SETTINGS, applyOverlay, buildCard, hidesBand, overlayValues, indexedNames, isLibraryFile, newestFirst, optionsFrom, scriptsOf } from '../hooks/card'
import type { LibraryScript } from '../hooks/card'

const HOME = '/home/me'
const CWD = '/proj'
const BASE = `${HOME}/.claude/overlay`
const CARD = `${BASE}/addons/script-smith.json`

const INDEX = [
  '# Shared script library',
  '',
  '- `download_audio.sh` — audio from links — in: links → out: .mp3 files — bash ~/.claude/scripts/download_audio.sh links.txt',
  '- `transcribe.py` — whisper transcripts for videos — in: .mp3 files → out: .txt files',
  '- `resize.py` — resizes images',
].join('\n')

const none = { made: 0, runs: 0, caught: 0 }

describe('reading a library', () => {
  test('indexed names come from the index lines, once each', () => {
    expect(indexedNames(INDEX)).toEqual(['download_audio.sh', 'transcribe.py', 'resize.py'])
    expect(indexedNames('- `a.py` — x\n- `a.py` — again')).toEqual(['a.py'])
    expect(indexedNames(null)).toEqual([])
  })

  test('only script files count, not the index, logs or hidden files', () => {
    expect(isLibraryFile('a.py')).toBe(true)
    expect(isLibraryFile('run.SH')).toBe(true)
    expect(isLibraryFile('INDEX.md')).toBe(false)
    expect(isLibraryFile('run.log')).toBe(false)
    expect(isLibraryFile('.hidden.py')).toBe(false)
    expect(isLibraryFile('noext')).toBe(false)
  })

  test('a script in the folder but not the index is still counted; an index line without a file is not', () => {
    const files = [{ name: 'resize.py', mtimeMs: 3 }, { name: 'extra.py', mtimeMs: 5 }, { name: 'INDEX.md' }]
    const names = scriptsOf(INDEX, files, true).map(s => s.name).sort()
    expect(names).toEqual(['extra.py', 'resize.py'])
  })

  test('with no folder listing, the index alone stands', () => {
    expect(scriptsOf(INDEX, [], true)).toHaveLength(3)
  })

  test('newest first by file time, else by later index line', () => {
    const files = [{ name: 'download_audio.sh', mtimeMs: 10 }, { name: 'transcribe.py', mtimeMs: 30 }, { name: 'resize.py', mtimeMs: 20 }]
    expect(newestFirst(scriptsOf(INDEX, files, true)).map(s => s.name)).toEqual(['transcribe.py', 'resize.py', 'download_audio.sh'])
    expect(newestFirst(scriptsOf(INDEX, [], true)).map(s => s.name)).toEqual(['resize.py', 'transcribe.py', 'download_audio.sh'])
  })
})

describe('the card', () => {
  const shared = scriptsOf(INDEX, [{ name: 'download_audio.sh', mtimeMs: 1 }, { name: 'transcribe.py', mtimeMs: 3 }, { name: 'resize.py', mtimeMs: 2 }], true)
  const project: LibraryScript[] = scriptsOf('- `publish.py` — uploads episodes to our CMS', [{ name: 'publish.py', mtimeMs: 9 }], false)

  test('counts both libraries and lists the newest', () => {
    const card = buildCard([...shared, ...project], { library: 'all', recent: 3 }, none)
    expect(card.title).toBe('Script library')
    expect(card.lines[0]).toEqual({ text: '4 scripts · 3 shared · 1 project', color: 'fg' })
    expect(card.lines.slice(1)).toEqual(['publish.py — uploads episodes to our CMS', 'transcribe.py — whisper transcripts for videos', 'resize.py — resizes images'])
  })

  test('the library setting picks what the card counts', () => {
    const shown = (o: unknown) => buildCard([...shared, ...project], optionsFrom(o), none).lines
    expect(shown({ library: 'shared' })).toHaveLength(4)
    expect(shown({ library: 'shared' })[0]).toEqual({ text: '3 scripts · shared', color: 'fg' })
    expect(shown({ library: 'project' })[0]).toEqual({ text: '1 script · this project', color: 'fg' })
  })

  test('bad saved settings fall back to the defaults', () => {
    expect(optionsFrom({ library: 'nope', recent: 9 })).toEqual({ library: 'all', recent: 3 })
    expect(optionsFrom(null)).toEqual({ library: 'all', recent: 3 })
    expect(hidesBand({})).toBe(true)
    expect(hidesBand({ band: 'show' })).toBe(false)
    expect(hidesBand(null)).toBe(true)
  })

  test('an empty library says so', () => {
    const card = buildCard([], { library: 'all', recent: 3 }, none)
    expect(card.lines[0]).toEqual({ text: 'No scripts yet', color: 'fg' })
    expect(buildCard([], { library: 'project', recent: 3 }, none).lines[0]).toEqual({ text: 'No scripts in this project yet', color: 'fg' })
  })

  test('this session shows only when something happened', () => {
    expect(buildCard(shared, { library: 'all', recent: 3 }, none).lines.some(l => typeof l !== 'string' && l.text.startsWith('This session'))).toBe(false)
    const card = buildCard(shared, { library: 'all', recent: 3 }, { made: 1, runs: 2, caught: 1 })
    expect(card.lines.at(-1)).toEqual({ text: 'This session: 1 made · 2 runs · 1 repeat caught', color: 'orange' })
  })

  test('stays within the overlay limits: 6 lines of 80 characters, 4 settings', () => {
    const many: LibraryScript[] = Array.from({ length: 12 }, (_, i) => ({ name: `s${i}.py`, about: 'x'.repeat(300), isShared: true, at: i, order: i }))
    const card = buildCard(many, { library: 'all', recent: 3 }, { made: 1, runs: 1, caught: 1 })
    expect(card.lines.length).toBeLessThanOrEqual(MAX_LINES)
    for (const l of card.lines) expect((typeof l === 'string' ? l : l.text).length).toBeLessThanOrEqual(LINE_CHARS)
    expect(card.title.length).toBeLessThanOrEqual(40)
    expect(card.description.length).toBeLessThanOrEqual(160)
    expect(SETTINGS.length).toBeLessThanOrEqual(4)
    for (const s of SETTINGS) {
      expect(s.choices.length).toBeGreaterThanOrEqual(2)
      expect(s.choices.some(([v]) => v === s.default)).toBe(true)
    }
  })
})

type Seen = { clock: ReturnType<typeof mock.clock>; files: Record<string, string>; times: Record<string, number>; written: Record<string, string[]> }

function engine(on: On, files: Record<string, string>): Seen {
  const seen: Seen = { clock: undefined as never, files: { ...files }, times: {}, written: {} }
  mock.store(on, {})
  seen.clock = mock.clock(on)
  mock.env(on, { HOME })
  on('command.register', () => ({ value: { command: 'scripts' } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('session.cwd', () => ({ value: CWD }))
  on('agent.limits', () => ({ value: { concurrent: 10, depth: 1, isBackgroundEnabled: true } }))
  on('agent.register', (_, e) => ({ value: { agent: `script-smith:${e.name}` } }))
  on('fs.exists', (_, e) => ({ value: Object.keys(seen.files).some(f => f === e.path || f.startsWith(`${e.path}/`)) }))
  on('fs.read', (_, e) => ({ value: seen.files[e.path] ?? '' }))
  on('fs.list', (_, e) => ({
    value: Object.keys(seen.files)
      .filter(f => f.startsWith(`${e.path}/`) && !f.slice(e.path.length + 1).includes('/'))
      .map(f => ({ name: f.slice(e.path.length + 1), kind: 'file', mtimeMs: seen.times[f] })),
  }))
  on('fs.write', (_, e) => {
    seen.files[e.path] = e.text
    ;(seen.written[e.path] ??= []).push(e.text)
    return { value: undefined }
  })
  on('ui.log', () => ({ value: undefined }))
  on('session.end', (_, e) => ({ sessionId: e.sessionId }))
  on('turn.complete', (_, e) => ({ text: e.answer }))
  on('tool.call', () => ({ result: {}, text: 'some output from the tool' }))
  return seen
}

const BY_HAND = { origin: { kind: 'composer' }, presentation: { isFullscreen: false, columns: 100 } } as const
const start = ($: Engine) => $.session.start({ cwd: CWD, surface: 'desktop', isInteractive: true })
const card = (seen: Seen) => JSON.parse(seen.files[CARD] ?? '{}')
const lead = ($: Engine) => $.turn.complete({ turnId: 't1', answer: 'done', reason: 'end' } as never)

describe('the hooks', () => {
  const library = { [`${HOME}/.claude/scripts/INDEX.md`]: INDEX, [`${HOME}/.claude/scripts/transcribe.py`]: '#!/usr/bin/env python3', [`${HOME}/.claude/scripts/resize.py`]: 'x' }

  test('write the card when the session starts, if the overlay folder exists', async ($, on) => {
    const seen = engine(on, { ...library, [`${BASE}/state.json`]: '{}' })
    await start($)
    expect(card(seen).title).toBe('Script library')
    expect(card(seen).lines[0].text).toBe('2 scripts · 2 shared · 0 project')
    expect(card(seen).ttl).toBe(1800)
  })

  test('do nothing at all without the overlay folder', async ($, on) => {
    const seen = engine(on, library)
    await start($)
    expect(seen.written).toEqual({})
  })

  test('read the settings file on every update', async ($, on) => {
    const seen = engine(on, { ...library, [`${BASE}/state.json`]: '{}', [`${BASE}/addons/script-smith.settings.json`]: '{"library":"project"}' })
    await start($)
    expect(card(seen).lines[0].text).toBe('No scripts in this project yet')
    seen.files[`${BASE}/addons/script-smith.settings.json`] = '{"library":"shared"}'
    await lead($)
    expect(card(seen).lines[0].text).toBe('2 scripts · shared')
  })

  test('a project library is counted too', async ($, on) => {
    const seen = engine(on, { ...library, [`${BASE}/state.json`]: '{}', [`${CWD}/.claude/scripts/publish.py`]: 'x', [`${CWD}/.claude/scripts/INDEX.md`]: '- `publish.py` — uploads episodes' })
    await start($)
    expect(card(seen).lines[0].text).toBe('3 scripts · 2 shared · 1 project')
  })

  test('a broken settings file does not stop the card', async ($, on) => {
    const seen = engine(on, { ...library, [`${BASE}/state.json`]: '{}', [`${BASE}/addons/script-smith.settings.json`]: '{nope' })
    await start($)
    expect(card(seen).lines[0].text).toBe('2 scripts · 2 shared · 0 project')
  })

  test('an unchanged card is not rewritten on every turn', async ($, on) => {
    const seen = engine(on, { ...library, [`${BASE}/state.json`]: '{}' })
    await start($)
    await lead($)
    await lead($)
    expect(seen.written[CARD]).toHaveLength(1)
  })

  test('the card goes away when the session ends (an empty file has no title, so the overlay skips it)', async ($, on) => {
    const seen = engine(on, { ...library, [`${BASE}/state.json`]: '{}' })
    await start($)
    await $.session.end({ reason: 'other', sessionId: 's1' } as Parameters<Engine['session']['end']>[0])
    expect(seen.files[CARD]).toBe('{}')
  })
})

describe('applyOverlay and overlayValues', () => {
  const own = { enabled: true, mode: 'nudge' as const, threshold: 4 }

  test('a choice differing from the one seen is taken; an unchanged one is not', () => {
    expect(applyOverlay(own, { mode: 'strict', threshold: 8 }, {}).next).toEqual({ enabled: true, mode: 'strict', threshold: 8 })
    const again = applyOverlay({ ...own, mode: 'nudge' }, { mode: 'strict' }, { mode: 'strict' })
    expect(again.next).toEqual({ ...own, mode: 'nudge' })
  })

  test('off turns it off, and a later nudge turns it back on', () => {
    expect(applyOverlay(own, { mode: 'off' }, {}).next.enabled).toBe(false)
    expect(applyOverlay({ ...own, enabled: false }, { mode: 'nudge' }, { mode: 'off' }).next).toEqual(own)
  })

  test('values that are not choices are ignored', () => {
    expect(applyOverlay(own, { mode: 'loud', threshold: 7, extra: 1 }, {})).toEqual({ next: own, seen: {} })
    expect(applyOverlay(own, null, {}).next).toBe(own)
  })

  test('the overlay shows off, nudge or strict, and a threshold only when it is one of its choices', () => {
    expect(overlayValues({ enabled: false, mode: 'strict', threshold: 7 })).toEqual({ mode: 'off', threshold: null })
    expect(overlayValues({ enabled: true, mode: 'strict', threshold: 6 })).toEqual({ mode: 'strict', threshold: 6 })
  })
})

const BAND = {
  plugin: 'script-smith',
  component: 'AbovePrompt',
  surface: 'desktop',
  props: { hasSurvey: false, isCollapsed: false, isWorking: false, maxRows: 10, bodyColumns: 120, scroll: { offset: 0, bodyRows: 10 }, view: {} },
} as const

describe('settings from the overlay', () => {
  const lib = { [`${HOME}/.claude/scripts/INDEX.md`]: INDEX, [`${HOME}/.claude/scripts/resize.py`]: 'x' }
  const SETTINGS_FILE = `${BASE}/addons/script-smith.settings.json`
  const status = async ($: Engine) => (await $.command.run({ command: 'scripts', args: '', ...BY_HAND })).text ?? ''
  const fresh = (seen: Seen, ageS = 1) => JSON.stringify({ api: 1, updated: seen.clock.now() / 1000 - ageS, sessions: [] })

  test('choices made in the overlay are applied while it runs, and /scripts changes are written back', async ($, on) => {
    const seen = engine(on, { ...lib })
    seen.files[`${BASE}/state.json`] = fresh(seen)
    seen.files[SETTINGS_FILE] = '{"mode":"strict","threshold":8,"band":"show"}'
    await start($)
    expect(await status($)).toMatch(/strict/)
    expect(await status($)).toMatch(/8/)
    expect(JSON.parse(seen.files[SETTINGS_FILE] ?? '{}')).toEqual({ mode: 'strict', threshold: 8, band: 'show' })

    await $.command.run({ command: 'scripts', args: 'nudge', ...BY_HAND })
    await $.command.run({ command: 'scripts', args: 'threshold 12', ...BY_HAND })
    await lead($)
    expect(JSON.parse(seen.files[SETTINGS_FILE] ?? '{}')).toEqual({ mode: 'nudge', threshold: 12, band: 'show' })
    expect(await status($)).not.toMatch(/strict/)

    seen.files[SETTINGS_FILE] = '{"mode":"off","threshold":12,"band":"show"}'
    await lead($)
    expect((await status($)).toLowerCase()).toMatch(/off/)
  })

  test('a threshold that is not one of the overlay choices is left out of its file, not forced', async ($, on) => {
    const seen = engine(on, { ...lib })
    seen.files[`${BASE}/state.json`] = fresh(seen)
    await start($)
    await $.command.run({ command: 'scripts', args: 'threshold 7', ...BY_HAND })
    await lead($)
    expect(JSON.parse(seen.files[SETTINGS_FILE] ?? '{}').threshold).toBeUndefined()
    expect(await status($)).toMatch(/7/)
  })

  const closed: [string, (seen: Seen) => string | null][] = [
    ['old', seen => fresh(seen, 1000)],
    ['empty', () => ''],
    ['broken', () => '{broken'],
    ['not an object', () => '[]'],
    ['missing', () => null],
  ]
  for (const [why, state] of closed) {
    test(`with the overlay closed (state.json ${why}) its saved choices are ignored`, async ($, on) => {
      const seen = engine(on, { ...lib, [SETTINGS_FILE]: '{"mode":"off"}' })
      const body = state(seen)
      if (body !== null) seen.files[`${BASE}/state.json`] = body
      else seen.files[`${BASE}/addons/other.json`] = '{}' // the overlay folder exists, state.json does not
      await start($)
      expect((await status($)).toLowerCase()).not.toMatch(/off/)
      expect(seen.files[SETTINGS_FILE]).toBe('{"mode":"off"}')
    })
  }
})

describe('the band above the prompt', () => {
  const lib = { [`${HOME}/.claude/scripts/INDEX.md`]: INDEX, [`${HOME}/.claude/scripts/resize.py`]: 'x' }
  const SETTINGS_FILE = `${BASE}/addons/script-smith.settings.json`
  const fresh = (seen: Seen, ageS = 1) => JSON.stringify({ api: 1, updated: seen.clock.now() / 1000 - ageS, sessions: [] })

  async function bandShown($: Engine): Promise<boolean> {
    const ui = await $.ui.mount(BAND as never)
    const found = await ui.find({ type: 'Text', text: /Scripts: 0 made/ }).catch(() => undefined)
    await ui.unmount()
    return found !== undefined
  }

  async function withRepeat(on: On, $: Engine, extra: Record<string, string>): Promise<Seen> {
    const seen = engine(on, { ...lib, ...extra })
    await start($)
    for (let i = 0; i < 4; i += 1) await $.tool.call({ tool: 'Bash', command: `gh issue create --title t${i}` })
    return seen
  }

  test('is drawn without the overlay', async ($, on) => {
    await withRepeat(on, $, {})
    expect(await bandShown($)).toBe(true)
  })

  test('stays away while the overlay is running and its card is written', async ($, on) => {
    const seen = engine(on, { ...lib })
    seen.files[`${BASE}/state.json`] = fresh(seen)
    await start($)
    for (let i = 0; i < 4; i += 1) await $.tool.call({ tool: 'Bash', command: `gh issue create --title t${i}` })
    await lead($)
    expect(seen.files[CARD]).toBeDefined()
    expect(await bandShown($)).toBe(false)
  })

  test('comes back when the overlay closes (state.json goes stale), and when its file goes bad or missing', async ($, on) => {
    const seen = engine(on, { ...lib })
    seen.files[`${BASE}/state.json`] = fresh(seen)
    await start($)
    for (let i = 0; i < 4; i += 1) await $.tool.call({ tool: 'Bash', command: `gh issue create --title t${i}` })
    expect(await bandShown($)).toBe(false)
    for (const state of [JSON.stringify({ updated: -1000 }), '{broken', null]) {
      if (state === null) delete seen.files[`${BASE}/state.json`]
      else seen.files[`${BASE}/state.json`] = state
      await seen.clock.advance(6000)
      expect(await bandShown($)).toBe(true)
    }
  })

  test('comes back when the add-on setting says show, or after the session ends', async ($, on) => {
    const seen = engine(on, { ...lib })
    seen.files[`${BASE}/state.json`] = fresh(seen)
    await start($)
    for (let i = 0; i < 4; i += 1) await $.tool.call({ tool: 'Bash', command: `gh issue create --title t${i}` })
    expect(await bandShown($)).toBe(false)
    seen.files[SETTINGS_FILE] = '{"band":"show"}'
    await seen.clock.advance(6000)
    expect(await bandShown($)).toBe(true)
  })
})
