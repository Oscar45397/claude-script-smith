import { describe, expect, mock, test } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'
import type { On } from 'claude-code'

import { bulkSignals, chainOf, describeScript, displayPath, isScriptFile, isSignature, readBash, signatureOf, thresholdFor, withoutHeredocs } from '../hooks/detect'
import { builderSpec } from '../hooks/prompts'

const CWD = '/proj'
const HOME = '/home/me'
const SHARED = `${HOME}/.claude/scripts`
const BY_HAND = {
  origin: { kind: 'composer' },
  presentation: { isFullscreen: false, columns: 100 },
} as const

type Seen = {
  registered: string[]
  contexts: string[][]
  promptContexts: string[][]
  toasts: string[]
  logs: string[]
  files: Record<string, string>
  opened: string[]
  closed: string[]
  /** The project folder the session reports; a test may move it. */
  cwd: string
}

function engine(on: On, stored: Record<string, unknown> = {}): Seen {
  const seen: Seen = { registered: [], contexts: [], promptContexts: [], toasts: [], logs: [], files: {}, opened: [], closed: [], cwd: CWD }
  mock.store(on, stored)
  mock.clock(on)
  mock.env(on, { HOME })
  on('command.register', () => ({ value: { command: 'scripts' } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('session.cwd', () => ({ value: seen.cwd }))
  on('agent.limits', () => ({ value: { concurrent: 10, depth: 1, isBackgroundEnabled: true } }))
  on('agent.register', (_, e) => {
    seen.registered.push(`${e.name}:${e.model}`)
    return { value: { agent: `script-smith:${e.name}` } }
  })
  on('agent.offer', () => ({ isOffered: true }))
  on('prompt.compose', () => ({ sections: [{ id: 'intro', text: 'base prompt', scope: 'shared' }] }))
  on('prompt.submit', (_, e) => {
    seen.promptContexts.push([...(e.context ?? [])])
    return { text: e.text }
  })
  on('fs.exists', (_, e) => ({ value: Object.keys(seen.files).some(f => f === e.path || f.startsWith(`${e.path}/`)) }))
  on('fs.read', (_, e) => ({ value: seen.files[e.path] ?? '' }))
  on('fs.list', () => ({ value: [] }))
  on('ui.log', (_, e) => {
    seen.logs.push(e.text)
    return { value: undefined }
  })
  on('ui.toast', (_, e) => {
    seen.toasts.push(e.text)
    return { value: undefined }
  })
  on('ui.open', (_, e) => {
    seen.opened.push(e.id)
    return { value: { isPlaced: true } }
  })
  on('ui.close', (_, e) => {
    seen.closed.push(e.id)
    return { value: undefined }
  })
  on('tool.call', () => ({ result: {}, text: 'some output from the tool' }))
  on('turn.complete', (_, e) => ({ text: e.answer }))
  return seen
}

async function start($: Engine): Promise<void> {
  await $.session.start({ cwd: CWD, surface: 'desktop', isInteractive: true })
}

/** Runs a Bash call and resolves the reminders the model reads after it. */
async function bash($: Engine, command: string, agentId?: string): Promise<readonly string[]> {
  const ran = await $.tool.call(agentId ? { tool: 'Bash', command, agentId } : { tool: 'Bash', command })
  return ran.deny === undefined ? (ran.context ?? []) : [`DENY ${ran.deny}`]
}

const compose = ($: Engine, tools: string[]) =>
  $.prompt.compose({ model: 'claude-opus-5-5', promptModel: 'claude-opus-5-5', tools, traits: [], surfaces: ['desktop'], outputStyle: null })

describe('the rule in the system prompt', () => {
  test('adds a fixed section and registers the Sonnet builder', async ($, on) => {
    const seen = engine(on)
    await start($)
    const { sections } = await compose($, ['Agent', 'Bash'])
    const section = sections.find(s => s.id === 'script-smith:scripts')
    expect(section?.scope).toBe('session')
    expect(section?.text).toContain('.claude/scripts/')
    expect(section?.text).toContain('script-smith:builder')
    expect(seen.registered).toEqual(['builder:sonnet'])

    const again = await compose($, ['Agent', 'Bash'])
    expect(again.sections.find(s => s.id === 'script-smith:scripts')?.text).toBe(section?.text)
  })

  test('/scripts off drops the section', async ($, on) => {
    engine(on)
    await start($)
    await $.command.run({ command: 'scripts', args: 'off', ...BY_HAND })
    const { sections } = await compose($, ['Agent'])
    expect(sections.some(s => s.id === 'script-smith:scripts')).toBe(false)
  })
})

describe('catching repetition', () => {
  test('the fourth different yt-dlp download gets a nudge; retries and exploring do not count', async ($, on) => {
    const seen = engine(on)
    await start($)
    const notes: (readonly string[])[] = []
    notes.push(await bash($, 'yt-dlp https://youtu.be/a1'))
    notes.push(await bash($, 'yt-dlp https://youtu.be/a1')) // the same call again
    notes.push(await bash($, 'ls downloads'))
    notes.push(await bash($, 'git status'))
    notes.push(await bash($, 'yt-dlp https://youtu.be/b2'))
    notes.push(await bash($, 'cd out && yt-dlp https://youtu.be/c3'))
    expect(notes.every(n => n.length === 0)).toBe(true)

    const fourth = await bash($, 'yt-dlp -x https://youtu.be/d4')
    expect(fourth.join('\n')).toContain('script-smith')
    expect(fourth.join('\n')).toContain('yt-dlp')
    expect(seen.toasts.length).toBe(1)

    expect((await bash($, 'yt-dlp https://youtu.be/e5')).length).toBe(0)
  })

  test('a command that already loops is a batch, not a repeat', async ($, on) => {
    engine(on)
    await start($)
    for (let i = 0; i < 6; i += 1) {
      expect((await bash($, `for f in part${i}/*.mp4; do ffmpeg -i "$f" "\${f%.mp4}.mp3"; done`)).length).toBe(0)
    }
  })

  test('strict mode refuses the step by hand far past the threshold', async ($, on) => {
    engine(on)
    await start($)
    await $.command.run({ command: 'scripts', args: 'strict', ...BY_HAND })
    await $.command.run({ command: 'scripts', args: 'threshold 2', ...BY_HAND })
    for (let i = 0; i < 6; i += 1) await bash($, `whisper clip${i}.mp3`)
    const refused = await bash($, 'whisper clip7.mp3')
    expect(refused[0]).toContain('DENY')
    expect(refused[0]).toContain('strict')
  })

  test('a subagent is counted on its own', async ($, on) => {
    engine(on)
    await start($)
    for (let i = 0; i < 3; i += 1) await bash($, `ffmpeg -i in${i}.mov out${i}.mp4`)
    for (let i = 0; i < 3; i += 1) expect((await bash($, `ffmpeg -i s${i}.mov s${i}.mp4`, 'agent-1')).length).toBe(0)
    expect((await bash($, 'ffmpeg -i in9.mov out9.mp4')).join('')).toContain('script-smith')
  })
})

describe('learning the project\'s scripts', () => {
  test('a script written after a nudge takes over that step next time', async ($, on) => {
    engine(on)
    await start($)
    for (let i = 0; i < 4; i += 1) await bash($, `yt-dlp https://youtu.be/v${i}`)
    await $.tool.call({ tool: 'Write', file_path: `${CWD}/.claude/scripts/download_videos.py`, content: 'print(1)' })
    await bash($, 'python3 .claude/scripts/download_videos.py urls.txt')

    const listed = await $.command.run({ command: 'scripts', args: 'list', ...BY_HAND })
    expect(listed.text).toContain('.claude/scripts/download_videos.py')
    expect(listed.text).toContain('run 1×')

    // A new session in the same project: the first download by hand points to the script.
    await start($)
    const first = await bash($, 'yt-dlp https://youtu.be/new1', 'agent-9')
    expect(first.join('')).toContain('.claude/scripts/download_videos.py')
  })

  test('the band counts what happened', async ($, on) => {
    engine(on)
    await start($)
    for (let i = 0; i < 4; i += 1) await bash($, `gh issue create --title t${i}`)
    const status = await $.command.run({ command: 'scripts', args: '', ...BY_HAND })
    expect(status.text).toContain('1 repeat caught')

    for (const surface of ['terminal', 'desktop', 'vscode', 'mobile'] as const) {
      const ui = await $.ui.mount({
        plugin: 'script-smith',
        surface,
        component: 'AbovePrompt',
        props: {
          hasSurvey: false,
          isCollapsed: false,
          isWorking: false,
          maxRows: 10,
          bodyColumns: 100,
          scroll: { offset: 0, bodyRows: 10 },
          view: {},
        },
      })
      expect(await ui.find({ type: 'Text', text: /Scripts: 0 made · 0 runs · 1 repeat caught/ })).toBeDefined()
      await ui.unmount()
    }
  })
})

describe('bulk requests', () => {
  test('a request for many items gets the library beside it', async ($, on) => {
    const seen = engine(on)
    await start($)
    seen.files[`${CWD}/.claude/scripts/INDEX.md`] = '- `transcribe.py` — whisper transcripts for videos/ — python3 .claude/scripts/transcribe.py videos/'
    await $.prompt.submit({ text: 'make transcripts for all the videos in videos/', wait: false, origin: { kind: 'composer' } })
    const ctx = seen.promptContexts[seen.promptContexts.length - 1] ?? []
    expect(ctx.join('\n')).toContain('bulk work')
    expect(ctx.join('\n')).toContain('transcribe.py')
  })

  test('an ordinary request gets nothing', async ($, on) => {
    const seen = engine(on)
    await start($)
    await $.prompt.submit({ text: 'fix the login bug in auth.ts', wait: false, origin: { kind: 'composer' } })
    expect(seen.promptContexts[seen.promptContexts.length - 1]).toEqual([])
  })
})

describe('signatures and signals', () => {
  test('commands read as their program', () => {
    expect(readBash('FOO=1 nohup yt-dlp -f best URL').signature?.label).toBe('yt-dlp')
    expect(readBash('gh issue create --title x').signature?.label).toBe('gh issue create')
    expect(readBash('python3 convert.py a.png').signature?.label).toBe('python3 convert.py')
    expect(readBash('python3 -c "print(1)"').signature).toBeUndefined()
    expect(readBash('npm test').signature).toBeUndefined()
    expect(readBash('bash .claude/scripts/run.sh').scriptRun).toBe('.claude/scripts/run.sh')
    expect(readBash('cat .claude/scripts/run.sh').scriptRun).toBeUndefined()
  })

  test('other tools', () => {
    const fetch = signatureOf('WebFetch', { url: 'https://www.example.com/a', prompt: 'x' })
    expect(isSignature(fetch) && fetch.key).toBe('fetch:example.com')
    const edit1 = signatureOf('Edit', { file_path: 'a.ts', old_string: 'foo()', new_string: 'bar()' })
    const edit2 = signatureOf('Edit', { file_path: 'b.ts', old_string: 'foo()', new_string: 'bar()' })
    expect(isSignature(edit1) && isSignature(edit2) && edit1.key === edit2.key && edit1.item !== edit2.item).toBe(true)
    expect(signatureOf('Read', { file_path: 'a.ts' })).toBeNull()
    expect(signatureOf('mcp__claude-in-chrome__computer', { action: 'left_click' })).toBeNull()
    expect(thresholdFor('write', 4)).toBe(8)
  })

  test('bulk signals', () => {
    expect(bulkSignals('download these 30 youtube videos').length).toBeGreaterThan(0)
    expect(bulkSignals('maak transcripts van alle video\'s').length).toBeGreaterThan(0)
    const links = Array.from({ length: 6 }, (_, i) => `https://youtu.be/x${i}`).join('\n')
    expect(bulkSignals(`grab these:\n${links}`)[0]).toBe('6 links')
    expect(bulkSignals('rename the variable in utils.ts')).toEqual([])
  })
})

const BAND = {
  plugin: 'script-smith',
  component: 'AbovePrompt',
  props: {
    hasSurvey: false,
    isCollapsed: false,
    isWorking: false,
    maxRows: 10,
    bodyColumns: 120,
    scroll: { offset: 0, bodyRows: 10 },
    view: {},
  },
} as const

const PANE = {
  plugin: 'script-smith',
  component: 'Pane',
  requestId: 'script-smith',
  props: {
    title: 'Scripts: where the work went',
    isFocused: false,
    bodyColumns: 90,
    placement: 'dock',
    scroll: { offset: 0, bodyRows: 40 },
    view: {},
  },
} as const

describe('shell commands that are not a program of their own', () => {
  test('a substitution names the program it runs; a variable or a flag names none', () => {
    expect(readBash('C=$(ls -d ~/Library/x/claude | head -1); "$C" plugin list').signature).toBeUndefined()
    expect(readBash('"$C" plugin validate /some/folder').signature).toBeUndefined()
    expect(readBash('URL=$(yt-dlp --get-url https://youtu.be/a1)').signature?.label).toBe('yt-dlp')
    expect(readBash('FOO=1 nohup yt-dlp -f best URL').signature?.label).toBe('yt-dlp')
  })

  test('the commands that showed up as "-d" no longer count as a repeat', async ($, on) => {
    const seen = engine(on)
    await start($)
    for (let i = 0; i < 6; i += 1) {
      await bash($, `C=$(ls -d ~/Library/Application\\ Support/Claude/claude-code/*/claude | head -1); "$C" plugin list ${i}`)
    }
    expect(seen.toasts).toHaveLength(0)
  })
})

describe('the details pane', () => {
  test('pressing the band opens it, on every surface', async ($, on) => {
    const seen = engine(on)
    await start($)
    for (let i = 0; i < 4; i += 1) await bash($, `gh issue create --title t${i}`)

    for (const surface of ['terminal', 'desktop'] as const) {
      const ui = await $.ui.mount({ ...BAND, surface })
      await ui.press({ key: 'smith-details' })
      await ui.press({ key: 'smith-band' })
      await ui.unmount()
    }
    expect(seen.opened).toEqual(['script-smith', 'script-smith', 'script-smith', 'script-smith'])

    const opened = await $.command.run({ command: 'scripts', args: 'details', ...BY_HAND })
    expect(opened.text).toContain('details pane')
  })

  test('shows where the tokens went, what the repeat was, and what the new script does', async ($, on) => {
    const seen = engine(on)
    await start($)
    for (let i = 0; i < 5; i += 1) await bash($, `yt-dlp -x https://youtu.be/clip${i}`)
    for (let i = 0; i < 2; i += 1) await bash($, `whisper talk${i}.mp3`)
    seen.files[`${CWD}/.claude/scripts/download_audio.sh`] = '#!/bin/bash\necho hi'
    seen.files[`${CWD}/.claude/scripts/INDEX.md`] =
      '- `download_audio.sh` — downloads the audio of every link in a list, skipping ones already done — bash .claude/scripts/download_audio.sh links.txt'
    await $.tool.call({ tool: 'Write', file_path: `${CWD}/.claude/scripts/download_audio.sh`, content: '#!/bin/bash' })
    await bash($, 'bash .claude/scripts/download_audio.sh links.txt')

    for (const surface of ['terminal', 'desktop', 'vscode', 'mobile'] as const) {
      const ui = await $.ui.mount({ ...PANE, surface })
      expect(await ui.find({ type: 'Text', text: /Where the tokens went/ })).toBeDefined()
      expect(await ui.find({ type: 'Text', text: /5 different items by Claude/ })).toBeDefined()
      expect(await ui.find({ type: 'Text', text: /Taken over by download_audio\.sh/ })).toBeDefined()
      expect(await ui.find({ type: 'Text', text: /yt-dlp -x https:\/\/youtu\.be\/clip0/ })).toBeDefined()
      expect(await ui.find({ type: 'Text', text: /written this session · ran 1×/ })).toBeDefined()
      expect(await ui.find({ type: 'Text', text: /downloads the audio of every link/ })).toBeDefined()
      expect(await ui.find({ type: 'Text', text: /Took over: yt-dlp/ })).toBeDefined()
      expect(await ui.find({ type: 'Text', text: /2 different items by Claude/ })).toBeDefined()
      expect(await ui.find({ type: 'Text', text: /Not nudged yet/ })).toBeDefined()
      await ui.unmount()
    }
  })

  test('examples read without the cd in front and with home as ~', async ($, on) => {
    engine(on)
    await start($)
    for (let i = 0; i < 4; i += 1) await bash($, `cd ${HOME}/proj/tools && ffmpeg -i clip${i}.mov out${i}.mp4`)
    const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
    expect(await ui.find({ type: 'Text', text: /^e\.g\. ffmpeg -i clip0\.mov/ })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: /cd \/home/ })).toBeUndefined()
    await ui.unmount()
  })

  test('closes with its Close button or /scripts close', async ($, on) => {
    const seen = engine(on)
    await start($)
    await $.command.run({ command: 'scripts', args: 'details', ...BY_HAND })
    const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
    await ui.press({ key: 'smith-close' })
    await ui.unmount()
    await $.command.run({ command: 'scripts', args: 'close', ...BY_HAND })
    expect(seen.closed).toEqual(['script-smith', 'script-smith'])
  })

  test('/scripts is a short summary, like /usage', async ($, on) => {
    engine(on)
    await start($)
    for (let i = 0; i < 9; i += 1) await bash($, `yt-dlp -x https://youtu.be/clip${i}`)
    for (let i = 0; i < 3; i += 1) await bash($, `whisper talk${i}.mp3`)
    for (const tool of ['pandoc', 'magick', 'curl', 'jq']) for (let i = 0; i < 2; i += 1) await bash($, `${tool} in${i}.txt`)

    const summary = (await $.command.run({ command: 'scripts', args: '', ...BY_HAND })).text ?? ''
    expect(summary).toContain('Scripts this session: 1 repeat caught')
    expect(summary).toContain('Where the tokens went')
    expect(summary).toMatch(/yt-dlp\s+█+░*\s+\d+%\s+~\S+ · 9× by Claude, nudged/)
    expect(summary).toMatch(/\+ \d more, ~\S+ tokens/)
    expect(summary).toContain('/scripts details opens the full pane')
    expect(summary).not.toContain('yt-dlp -x https://youtu.be/clip0')
    expect(summary.split('\n').length).toBeLessThanOrEqual(10)
  })

  test('says so when nothing happened yet', async ($, on) => {
    engine(on)
    await start($)
    const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
    expect(await ui.find({ type: 'Text', text: /Nothing repeated yet/ })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: /None written or run yet/ })).toBeDefined()
    await ui.unmount()
  })

  test('a script without an index line is described by its header comment', () => {
    expect(describeScript('.claude/scripts/a.py', null, '#!/usr/bin/env python3\n"""Converts every .mov in a folder to .mp4."""\nimport os')).toBe(
      'Converts every .mov in a folder to .mp4.',
    )
    expect(describeScript('.claude/scripts/b.sh', null, '#!/bin/bash\n# Renames photos by date taken.\n# Usage: b.sh dir\nset -e')).toBe(
      'Renames photos by date taken. Usage: b.sh dir',
    )
    expect(describeScript('.claude/scripts/c.js', '- `other.sh` — x — y', '// Fetches every page of the API.\nconst x = 1')).toBe(
      'Fetches every page of the API.',
    )
    expect(describeScript('.claude/scripts/d.sh', null, 'set -e\necho hi')).toBeNull()
  })
})

describe('scripts that chain', () => {
  test('the rule and the builder both ask for list or stdin input and --print-outputs', async ($, on) => {
    engine(on)
    await start($)
    const text = (await compose($, ['Agent'])).sections.find(s => s.id === 'script-smith:scripts')?.text ?? ''
    for (const part of ['--print-outputs', 'from stdin when the input is `-`', 'in: <what it takes> → out: <what it produces>']) {
      expect(text).toContain(part)
      expect(builderSpec(false).prompt).toContain(part)
    }
  })

  test('a piped chain counts as a run of each script in it', async ($, on) => {
    engine(on)
    await start($)
    await bash($, 'bash ~/.claude/scripts/download_audio.sh links.txt --print-outputs | python3 .claude/scripts/transcribe.py -')
    const listed = await $.command.run({ command: 'scripts', args: 'list', ...BY_HAND })
    expect(listed.text).toContain('~/.claude/scripts/download_audio.sh (run 1×)')
    expect(listed.text).toContain('.claude/scripts/transcribe.py (run 1×)')
  })
})

describe('the shared library', () => {
  test('the rule names both libraries', async ($, on) => {
    engine(on)
    await start($)
    const text = (await compose($, ['Agent'])).sections.find(s => s.id === 'script-smith:scripts')?.text ?? ''
    expect(text).toContain('`~/.claude/scripts/`, used by every project')
    expect(text).toContain("This project's library, `.claude/scripts/`")
  })

  test('a shared script that took over a step in one project is suggested in another', async ($, on) => {
    const seen = engine(on)
    await start($)
    for (let i = 0; i < 4; i += 1) await bash($, `yt-dlp -x https://youtu.be/a${i}`)
    await $.tool.call({ tool: 'Write', file_path: `${SHARED}/download_audio.sh`, content: '#!/bin/bash' })
    expect(seen.logs.some(l => l.includes('every project gets pointed to it'))).toBe(true)

    // Another project, another session: the first download by hand is pointed to the shared script.
    seen.cwd = '/other-project'
    await start($)
    const first = await bash($, 'yt-dlp -x https://youtu.be/new1')
    expect(first.join('')).toContain('the shared library has a script')
    expect(first.join('')).toContain('~/.claude/scripts/download_audio.sh')

    const status = await $.command.run({ command: 'scripts', args: 'status', ...BY_HAND })
    expect(status.text).toContain('Shared library (~/.claude/scripts/, every project): 1 script known, 1 kind of step')
    expect(status.text).toContain('This project (/other-project, .claude/scripts/): 0 scripts known')

    await $.command.run({ command: 'scripts', args: 'forget shared', ...BY_HAND })
    await start($)
    expect((await bash($, 'yt-dlp -x https://youtu.be/new2')).join('')).not.toContain('shared library')
  })

  test('a bulk request gets both libraries beside it', async ($, on) => {
    const seen = engine(on)
    await start($)
    seen.files[`${SHARED}/INDEX.md`] = '- `download_audio.sh` — audio from links — in: links → out: .mp3 files — bash ~/.claude/scripts/download_audio.sh links.txt'
    seen.files[`${CWD}/.claude/scripts/INDEX.md`] = '- `publish.py` — uploads episodes to our CMS — in: .mp3 files → out: episode URLs — python3 .claude/scripts/publish.py -'
    await $.prompt.submit({ text: 'download and publish all the episodes in links.txt', wait: false, origin: { kind: 'composer' } })
    const ctx = (seen.promptContexts[seen.promptContexts.length - 1] ?? []).join('\n')
    expect(ctx).toContain('The shared script library (~/.claude/scripts/INDEX.md)')
    expect(ctx).toContain('download_audio.sh')
    expect(ctx).toContain('publish.py')
  })

  test('the details pane says which library a script is in and how it chains', async ($, on) => {
    const seen = engine(on)
    await start($)
    seen.files[`${SHARED}/INDEX.md`] = '- `download_audio.sh` — audio from links — in: links → out: .mp3 files — bash ~/.claude/scripts/download_audio.sh links.txt'
    seen.files[`${SHARED}/download_audio.sh`] = '#!/bin/bash'
    await $.tool.call({ tool: 'Write', file_path: `${SHARED}/download_audio.sh`, content: '#!/bin/bash' })

    const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
    expect(await ui.find({ type: 'Text', text: /^download_audio\.sh$/ })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: /Shared library · written this session/ })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: /audio from links/ })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: /Chains: links → \.mp3 files/ })).toBeDefined()
    await ui.unmount()
  })

  test('paths read the way a person writes them', () => {
    expect(displayPath(`${SHARED}/a.sh`, CWD, HOME)).toBe('~/.claude/scripts/a.sh')
    expect(displayPath('~/.claude/scripts/a.sh', CWD, HOME)).toBe('~/.claude/scripts/a.sh')
    expect(displayPath(`${CWD}/.claude/scripts/b.py`, CWD, HOME)).toBe('.claude/scripts/b.py')
    expect(chainOf('a.sh', '- `a.sh` — x — in: links → out: .mp3 files — bash a.sh')).toBe('links → .mp3 files')
    expect(chainOf('a.sh', '- `a.sh` — x — bash a.sh')).toBeNull()
  })
})

describe('here-documents and prose', () => {
  test('a here-document body is text, not commands or script runs', () => {
    const edit = "cd ~/.claude/mods/x && python3 - <<'EOF'\ns = s.replace('Shared library (~/.claude/scripts/, every project)', 'x')\nffmpeg -i a.mov b.mp4\nEOF\necho done"
    expect(withoutHeredocs(edit)).toBe("cd ~/.claude/mods/x && python3 - <<'EOF'\necho done")
    expect(readBash(edit).scriptRun).toBeUndefined()
    expect(readBash('cat <<< "~/.claude/scripts/x.sh"; ls').scriptRun).toBeUndefined()
    expect(readBash('bash .claude/scripts/convert.sh in.txt').scriptRun).toBe('.claude/scripts/convert.sh')
    expect(readBash('python3 "~/.claude/scripts/fetch.py" urls.txt').scriptRun).toBe('~/.claude/scripts/fetch.py')
  })

  test('inline code and stray lines of quoted code are not steps of a job', () => {
    expect(readBash("cd ~/x && python3 - <<'EOF'\nprint(1)\nEOF").signature).toBeUndefined()
    expect(readBash("python3 <<'EOF'\nprint(1)\nEOF").signature).toBeUndefined()
    expect(readBash('python3 -c "import os\nprint(c_path)"').signature).toBeUndefined()
    expect(readBash('python3 convert.py a.mp4').signature?.label).toBe('python3 convert.py')
  })

  test('only a file in a library is a script', () => {
    expect(isScriptFile('(~/.claude/scripts/,')).toBe(false)
    expect(isScriptFile('~/.claude/scripts/')).toBe(false)
    expect(isScriptFile('~/.claude/scripts/download.sh')).toBe(true)
    expect(isScriptFile('/Users/me/My Project/.claude/scripts/x.py')).toBe(true)
  })

  test('a bogus script recorded from prose is forgotten when the library loads', async ($, on) => {
    const seen = engine(on, {
      projects: {
        [CWD]: {
          scripts: [{ path: '(~/.claude/scripts/,', at: 1, runs: 1 }, { path: '.claude/scripts/real.sh', at: 2, runs: 1 }],
          links: { "bash:python3 <<'EOF": '(~/.claude/scripts/,' },
        },
      },
    })
    await start($)
    const listed = await $.command.run({ command: 'scripts', args: 'list', ...BY_HAND })
    expect(listed.text).toContain('.claude/scripts/real.sh')
    expect(listed.text).not.toContain('- (~/.claude/scripts/,')
    expect(listed.text).not.toContain('→ (~/.claude/scripts/,')
    expect(seen.toasts).toHaveLength(0)
  })
})
