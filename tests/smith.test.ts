import { describe, expect, mock, test } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'
import type { On } from 'claude-code'

import { bulkSignals, isSignature, readBash, signatureOf, thresholdFor } from '../hooks/detect'

const CWD = '/proj'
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
}

function engine(on: On): Seen {
  const seen: Seen = { registered: [], contexts: [], promptContexts: [], toasts: [], logs: [], files: {} }
  mock.store(on)
  mock.clock(on)
  on('command.register', () => ({ value: { command: 'scripts' } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('session.cwd', () => ({ value: CWD }))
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
