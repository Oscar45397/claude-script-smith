import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register } from 'claude-code'

import type { SmithProject, SmithScript, SmithSettings, SmithStats } from '../types'
import {
  INDEX_FILE,
  SCRIPTS_DIR,
  bulkSignals,
  clip,
  isSignature,
  scriptWritten,
  signatureOf,
  thresholdFor,
  tokensFor,
} from './detect'
import type { Signature } from './detect'
import {
  BUILDER_TYPE,
  builderSpec,
  bulkText,
  knownScriptText,
  libraryText,
  nudgeText,
  scriptSection,
  strictDenyText,
} from './prompts'

const DEFAULT_SETTINGS: SmithSettings = { enabled: true, mode: 'nudge', threshold: 4 }
const EMPTY_STATS: SmithStats = { caught: 0, made: 0, runs: 0, bulk: 0, tokensOnRepeats: 0 }

const settingsAtom = atom({ plugin: 'script-smith', key: 'settings' } as const, DEFAULT_SETTINGS)
const statsAtom = atom({ plugin: 'script-smith', key: 'stats' } as const, EMPTY_STATS)
const lastAtom = atom({ plugin: 'script-smith', key: 'last' } as const, null)

const SETTINGS_KEY = 'settings'
const PROJECTS_KEY = 'projects'

/** A run of similar steps that pauses this long starts counting again. */
const WINDOW_MS = 30 * 60 * 1000
const MAX_PROJECTS = 50
const MAX_SCRIPTS = 100
const MAX_LINKS = 200

// Prompts from these are not the person's own request.
const SKIPPED_ORIGINS = new Set(['task-notification', 'scheduled-trigger', 'peer', 'peer-send-message', 'projects-relay', 'channel'])

/** One kind of step being repeated, in one agent's loop. */
type Run = {
  sig: Signature
  items: Set<string>
  examples: string[]
  firstAt: number
  lastAt: number
  nudges: number
}

type Memory = {
  cwd: string
  isBackground: boolean
  hasBuilder: boolean
  /** Per agent (`lead` or a subagent's id): the runs of similar steps it is doing. */
  runs: Map<string, Map<string, Run>>
  /** Per agent: kinds of step it was nudged about, waiting for the script that takes them over. */
  pending: Map<string, Set<string>>
  /** Per agent: kinds of step it was already pointed at a known script for. */
  pointed: Map<string, Set<string>>
}

function readSettings(value: unknown): SmithSettings | null {
  if (typeof value !== 'object' || value === null) return null
  const v = value as Record<string, unknown>
  if (typeof v.enabled !== 'boolean') return null
  const threshold = typeof v.threshold === 'number' && v.threshold >= 2 && v.threshold <= 50 ? Math.round(v.threshold) : 4
  return { enabled: v.enabled, mode: v.mode === 'strict' ? 'strict' : 'nudge', threshold }
}

async function changeSettings($: EngineInterface, change: (s: SmithSettings) => SmithSettings): Promise<SmithSettings> {
  const next = change(await read($, settingsAtom))
  await update($, settingsAtom, () => next)
  await $.store.set(SETTINGS_KEY, next)
  return next
}

const emptyProject = (): SmithProject => ({ scripts: [], links: {} })

function isProject(v: unknown): v is SmithProject {
  if (typeof v !== 'object' || v === null) return false
  const p = v as Record<string, unknown>
  return Array.isArray(p.scripts) && typeof p.links === 'object' && p.links !== null
}

async function loadProjects($: EngineInterface): Promise<Record<string, SmithProject>> {
  const stored = await $.store.get(PROJECTS_KEY)
  if (typeof stored !== 'object' || stored === null) return {}
  return Object.fromEntries(Object.entries(stored as Record<string, unknown>).filter(([, v]) => isProject(v))) as Record<
    string,
    SmithProject
  >
}

async function loadProject($: EngineInterface, cwd: string): Promise<SmithProject> {
  return (await loadProjects($))[cwd] ?? emptyProject()
}

async function saveProject($: EngineInterface, cwd: string, project: SmithProject): Promise<void> {
  const all = await loadProjects($)
  all[cwd] = {
    scripts: project.scripts.slice(0, MAX_SCRIPTS),
    links: Object.fromEntries(Object.entries(project.links).slice(-MAX_LINKS)),
  }
  const kept = Object.entries(all)
    .sort(([, a], [, b]) => (b.scripts[0]?.at ?? 0) - (a.scripts[0]?.at ?? 0))
    .slice(0, MAX_PROJECTS)
  await $.store.set(PROJECTS_KEY, Object.fromEntries(kept))
}

const relative = (cwd: string, path: string): string => (cwd && path.startsWith(`${cwd}/`) ? path.slice(cwd.length + 1) : path)

const kTokens = (n: number): string => (n >= 1000 ? `${Math.round(n / 1000)}k` : String(n))

async function note($: EngineInterface, text: string): Promise<void> {
  await update($, lastAtom, () => text)
}

/** What the library holds, for a bulk request's context. */
async function libraryFor($: EngineInterface, cwd: string): Promise<string> {
  try {
    const index = `${cwd}/${INDEX_FILE}`
    if (await $.fs.exists(index)) {
      const text = await $.fs.read(index)
      return libraryText(typeof text === 'string' ? text : null, [])
    }
    const dir = `${cwd}/${SCRIPTS_DIR}`
    if (await $.fs.exists(dir)) {
      const entries = await $.fs.list(dir)
      return libraryText(null, entries.map(x => x.name).filter(n => !n.startsWith('.')))
    }
  } catch {
    // An unreadable library reads as none.
  }
  return libraryText(null, [])
}

async function ensureBuilder($: EngineInterface, memory: Memory): Promise<void> {
  if (memory.hasBuilder) return
  try {
    const limits = await $.agent.limits()
    memory.isBackground = limits.isBackgroundEnabled
    await $.agent.register(builderSpec(memory.isBackground))
    memory.hasBuilder = true
  } catch (error) {
    $.ui.log(`script-smith: builder not registered yet (${String(error)})`, { to: 'debug' })
  }
}

function bandText(stats: SmithStats): string {
  const parts = [`Scripts: ${stats.made} made · ${stats.runs} run${stats.runs === 1 ? '' : 's'}`]
  if (stats.caught > 0) parts.push(`${stats.caught} repeat${stats.caught === 1 ? '' : 's'} caught`)
  if (stats.tokensOnRepeats > 0) parts.push(`~${kTokens(stats.tokensOnRepeats)} tokens went to repeats`)
  return parts.join(' · ')
}

function statusText(settings: SmithSettings, stats: SmithStats, project: SmithProject, cwd: string): string {
  return [
    `Script nudges: ${settings.enabled ? 'on' : 'off'} · mode: ${settings.mode} · first nudge after ${settings.threshold} similar steps`,
    `This session: ${stats.caught} repeat${stats.caught === 1 ? '' : 's'} caught, ${stats.bulk} bulk request${stats.bulk === 1 ? '' : 's'} spotted, ${stats.made} script${stats.made === 1 ? '' : 's'} written, ${stats.runs} script run${stats.runs === 1 ? '' : 's'}, ~${kTokens(stats.tokensOnRepeats)} tokens spent on repeated steps`,
    `This project (${cwd || 'unknown folder'}): ${project.scripts.length} script${project.scripts.length === 1 ? '' : 's'} known, ${Object.keys(project.links).length} kind${Object.keys(project.links).length === 1 ? '' : 's'} of step linked to one`,
    `Library: ${SCRIPTS_DIR}/ with ${INDEX_FILE}. Helper: ${BUILDER_TYPE} (Sonnet).`,
    'Commands: /scripts on · off · nudge · strict · threshold <n> · list · forget · reset',
  ].join('\n')
}

function listText(project: SmithProject): string {
  if (project.scripts.length === 0) return `No scripts seen in this project yet. They go in ${SCRIPTS_DIR}/.`
  const rows = project.scripts
    .slice(0, 30)
    .map(s => `- ${s.path}${s.runs > 0 ? ` (run ${s.runs}×)` : ''}`)
  const links = Object.entries(project.links)
    .slice(-15)
    .map(([key, path]) => `- ${key.replace(/^[a-z]+:/, '')} → ${path}`)
  return [`Scripts in this project:`, ...rows, ...(links.length ? ['', 'Repeated steps they took over:', ...links] : [])].join('\n')
}

function runsOf(memory: Memory, scope: string): Map<string, Run> {
  let m = memory.runs.get(scope)
  if (!m) memory.runs.set(scope, (m = new Map()))
  return m
}

function setOf(map: Map<string, Set<string>>, scope: string): Set<string> {
  let s = map.get(scope)
  if (!s) map.set(scope, (s = new Set()))
  return s
}

/** A script was written or run: it takes over the steps this agent was nudged about. */
async function onScript(
  $: EngineInterface,
  memory: Memory,
  scope: string,
  rawPath: string,
  kind: 'made' | 'run',
): Promise<void> {
  const path = relative(memory.cwd, rawPath)
  const now = await $.clock.now()
  const project = await loadProject($, memory.cwd)
  const existing = project.scripts.find(s => s.path === path)
  const script: SmithScript = existing
    ? { ...existing, at: now, runs: existing.runs + (kind === 'run' ? 1 : 0) }
    : { path, at: now, runs: kind === 'run' ? 1 : 0 }
  project.scripts = [script, ...project.scripts.filter(s => s.path !== path)]

  const pending = setOf(memory.pending, scope)
  const runs = runsOf(memory, scope)
  for (const key of pending) {
    project.links[key] = path
    runs.delete(key)
  }
  const tookOver = pending.size
  pending.clear()
  await saveProject($, memory.cwd, project)

  await update($, statsAtom, s => (kind === 'made' ? { ...s, made: s.made + 1 } : { ...s, runs: s.runs + 1 }))
  await note($, kind === 'made' ? `wrote ${path}` : `ran ${path}`)
  if (tookOver > 0) $.ui.log(`🛠 script-smith: ${path} takes over ${tookOver} repeated step${tookOver === 1 ? '' : 's'}; next time this project gets pointed to it.`)
}

export const register: Register = on => {
  const memory: Memory = {
    cwd: '',
    isBackground: false,
    hasBuilder: false,
    runs: new Map(),
    pending: new Map(),
    pointed: new Map(),
  }

  on('session.start', async ($, e, next) => {
    const saved = readSettings(await $.store.get(SETTINGS_KEY))
    if (saved) await update($, settingsAtom, () => saved)
    memory.cwd = await $.session.cwd()
    await $.command.register({
      name: 'scripts',
      description: 'Scripts instead of repeated steps: status, this project\'s scripts, nudge or strict, on/off',
      argumentHint: 'on | off | nudge | strict | threshold <n> | list | forget | reset',
    })
    await ensureBuilder($, memory)
    return next(e)
  })

  // A bulk request gets the project's library beside it, before any item is done by hand.
  on('prompt.submit', async ($, e, next) => {
    await ensureBuilder($, memory)
    if (!memory.cwd) memory.cwd = await $.session.cwd()
    const settings = await read($, settingsAtom)
    const isOwn = !SKIPPED_ORIGINS.has(e.origin.kind) && e.isMeta !== true && e.command === undefined
    if (!settings.enabled || !isOwn) return next(e)
    const signals = bulkSignals(e.text)
    if (signals.length === 0) return next(e)

    await update($, statsAtom, s => ({ ...s, bulk: s.bulk + 1 }))
    await note($, `bulk request: ${signals[0]}`)
    const context = bulkText(signals, await libraryFor($, memory.cwd))
    return next({ ...e, context: [...(e.context ?? []), context] })
  }).catch(($, e, next) => next(e))

  on('prompt.compose', async ($, e, next) => {
    const composed = await next(e)
    const settings = await read($, settingsAtom)
    if (!settings.enabled) return composed
    const canDelegate = memory.hasBuilder && e.tools.some(t => t === 'Agent' || t === 'Task')
    return {
      sections: [...composed.sections, { id: 'script-smith:scripts', text: scriptSection(canDelegate), scope: 'session' }],
    }
  })

  on('agent.offer', async ($, e, next) => {
    if (e.agent !== BUILDER_TYPE) return next(e)
    const settings = await read($, settingsAtom)
    return settings.enabled ? next(e) : { isOffered: false }
  }).catch(($, e, next) => next(e))

  on('tool.call', async ($, e, next) => {
    const settings = await read($, settingsAtom)
    if (!settings.enabled) return next(e)

    const input = e as unknown as Record<string, unknown>
    const scope = e.agentId ?? 'lead'
    const reading = signatureOf(e.tool, input)
    const sig = isSignature(reading) ? reading : (reading?.signature ?? null)
    const scriptRun = !isSignature(reading) ? reading?.scriptRun : undefined
    const written = scriptWritten(e.tool, input)
    const now = await $.clock.now()

    let run: Run | undefined
    if (sig) {
      const runs = runsOf(memory, scope)
      run = runs.get(sig.key)
      if (run && now - run.lastAt > WINDOW_MS) {
        runs.delete(sig.key)
        run = undefined
      }
      // Strict: far past the threshold, a new item by hand is refused.
      const limit = thresholdFor(sig.kind, settings.threshold)
      if (settings.mode === 'strict' && run && !run.items.has(sig.item) && run.items.size >= limit * 3) {
        await note($, `refused ${sig.label} by hand (strict)`)
        return { deny: strictDenyText(sig.label, run.items.size) }
      }
    }

    const ran = await next(e)
    if (ran.deny !== undefined || ran.isError === true) return ran

    if (written) await onScript($, memory, scope, written, 'made')
    if (scriptRun) await onScript($, memory, scope, scriptRun, 'run')
    if (!sig) return ran

    const runs = runsOf(memory, scope)
    if (!run) {
      run = { sig, items: new Set(), examples: [], firstAt: now, lastAt: now, nudges: 0 }
      runs.set(sig.key, run)
    }
    run.lastAt = now
    if (run.items.has(sig.item)) return ran
    run.items.add(sig.item)
    if (run.examples.length < 2) run.examples.push(sig.item)
    const count = run.items.size

    if (count >= 2) {
      const spent = tokensFor(input, typeof ran.text === 'string' ? ran.text : '')
      await update($, statsAtom, s => ({ ...s, tokensOnRepeats: s.tokensOnRepeats + spent }))
    }

    const add: string[] = []

    // A kind of step a script in this project took over before.
    const pointed = setOf(memory.pointed, scope)
    if (!pointed.has(sig.key)) {
      const known = (await loadProject($, memory.cwd)).links[sig.key]
      if (known) {
        pointed.add(sig.key)
        add.push(knownScriptText(sig.label, known))
        await note($, `pointed to ${known}`)
      }
    }

    const limit = thresholdFor(sig.kind, settings.threshold)
    const isFirst = count === limit
    const isSecond = count === limit * 2
    if ((isFirst || isSecond) && !add.length) {
      run.nudges += 1
      setOf(memory.pending, scope).add(sig.key)
      add.push(nudgeText(sig.label, count, run.examples, isSecond))
      if (isFirst) {
        await update($, statsAtom, s => ({ ...s, caught: s.caught + 1 }))
        $.ui.toast(`Claude repeated ${clip(sig.label, 40)} ${count}× and was asked to write a script for the rest.`, {
          timeoutMs: 6000,
        })
      }
      await note($, `${clip(sig.label, 40)} ${count}× → asked for a script`)
      $.ui.log(`🔁 script-smith: ${sig.label} ${count}× by hand${scope === 'lead' ? '' : ' (in a subagent)'}; nudged toward a script`, {
        to: 'debug',
      })
    }

    if (add.length === 0) return ran
    return { ...ran, context: [...(ran.context ?? []), ...add] }
  }).catch(($, e, next) => next(e))

  // A subagent's runs end with it.
  on('turn.complete', async ($, e, next) => {
    if (e.agentId !== undefined) {
      memory.runs.delete(e.agentId)
      memory.pending.delete(e.agentId)
      memory.pointed.delete(e.agentId)
    }
    return next(e)
  })

  on('command.run', { command: 'scripts' }, async ($, e) => {
    const parts = e.args.trim().toLowerCase().split(/\s+/).filter(Boolean)
    const arg = parts[0] ?? ''
    if (!memory.cwd) memory.cwd = await $.session.cwd()
    let message = ''
    switch (arg) {
      case 'on':
      case 'off':
        await changeSettings($, s => ({ ...s, enabled: arg === 'on' }))
        message = arg === 'on' ? 'Script nudges on.' : 'Script nudges off: Claude is not told about repetition, and the builder helper is hidden.'
        break
      case 'nudge':
      case 'strict':
        await changeSettings($, s => ({ ...s, mode: arg }))
        message =
          arg === 'strict'
            ? 'Strict: after three times the threshold, Claude cannot do more of the same step by hand until it uses a script.'
            : 'Nudge: Claude gets a reminder after a run of similar steps, and decides itself.'
        break
      case 'threshold': {
        const n = Number(parts[1])
        if (!Number.isFinite(n) || n < 2 || n > 50) {
          message = 'Give a number from 2 to 50, for example /scripts threshold 5.'
          break
        }
        await changeSettings($, s => ({ ...s, threshold: Math.round(n) }))
        message = `First nudge after ${Math.round(n)} similar steps (writes of files and web fetches need a little more).`
        break
      }
      case 'list':
        return { text: listText(await loadProject($, memory.cwd)), isTextDisplayOnly: true }
      case 'forget':
        await saveProject($, memory.cwd, emptyProject())
        message = 'Forgot this project\'s scripts and links. The files in .claude/scripts/ are untouched.'
        break
      case 'reset':
        await update($, statsAtom, () => EMPTY_STATS)
        await note($, '')
        message = 'Session stats reset.'
        break
      case '':
      case 'status':
        break
      default:
        message = `Unknown option "${arg}".`
    }
    const settings = await read($, settingsAtom)
    const stats = await read($, statsAtom)
    const project = await loadProject($, memory.cwd)
    return { text: [message, statusText(settings, stats, project, memory.cwd)].filter(Boolean).join('\n\n'), isTextDisplayOnly: true }
  })

  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    if (e.props.hasSurvey) return next(e)
    const settings = await read($, settingsAtom)
    const stats = await read($, statsAtom)
    const isQuiet = stats.caught === 0 && stats.made === 0 && stats.runs === 0
    if (settings.enabled && isQuiet) return next(e)
    if (!settings.enabled && isQuiet) return next(e)

    const { Box, Button, Text } = $.ui.resolve(e)
    if (!settings.enabled) {
      return (
        <Box>
          <Text dimColor>Script nudges are off </Text>
          <Button key="smith-on" label="Turn on" onPress={() => changeSettings($, s => ({ ...s, enabled: true }))} />
        </Box>
      )
    }
    const last = await read($, lastAtom)
    return (
      <Box>
        <Text dimColor>
          🛠 {bandText(stats)}
          {last ? ` · last: ${clip(last, 50)}` : ''}{' '}
        </Text>
        <Button key="smith-off" label="Off" onPress={() => changeSettings($, s => ({ ...s, enabled: false }))} />
      </Box>
    )
  })
}
