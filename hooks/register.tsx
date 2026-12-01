import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register } from 'claude-code'

import type {
  SmithOutcome,
  SmithProject,
  SmithRepeat,
  SmithScript,
  SmithSessionScript,
  SmithSettings,
  SmithStats,
} from '../types'
import {
  INDEX_FILE,
  SCRIPTS_DIR,
  SHARED_DIR,
  SHARED_INDEX,
  bulkSignals,
  chainOf,
  clip,
  describeScript,
  displayPath,
  expandHome,
  isScriptFile,
  isSharedPath,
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
import type { LibraryListing } from './prompts'
import type { CardMemory } from './overlay'
import { isCardShowing, newCardMemory, refreshCard, removeCard } from './overlay'

const DEFAULT_SETTINGS: SmithSettings = { enabled: true, mode: 'nudge', threshold: 4 }
const EMPTY_STATS: SmithStats = { caught: 0, made: 0, runs: 0, bulk: 0, tokensOnRepeats: 0 }

const settingsAtom = atom({ plugin: 'script-smith', key: 'settings' } as const, DEFAULT_SETTINGS)
const statsAtom = atom({ plugin: 'script-smith', key: 'stats' } as const, EMPTY_STATS)
const lastAtom = atom({ plugin: 'script-smith', key: 'last' } as const, null)
// Change a tag when that value's fields change: an earlier version's value outlives a reload.
const repeatsAtom = atom({ plugin: 'script-smith', key: 'repeats' } as const, [], { shape: 'repeats-1' })
const sessionScriptsAtom = atom({ plugin: 'script-smith', key: 'sessionScripts' } as const, [], {
  shape: 'scripts-2',
})

/** The details pane the band opens. */
const PANE = 'script-smith'
const MAX_REPEATS = 30
const MAX_SESSION_SCRIPTS = 20

const SETTINGS_KEY = 'settings'
const PROJECTS_KEY = 'projects'
const SHARED_KEY = 'shared'

/** A run of similar steps that pauses this long starts counting again. */
const WINDOW_MS = 30 * 60 * 1000
const MAX_PROJECTS = 50
const MAX_SCRIPTS = 100
const MAX_LINKS = 200

// Prompts from these are not the person's own request.
const SKIPPED_ORIGINS = new Set(['task-notification', 'scheduled-trigger', 'peer', 'peer-send-message', 'projects-relay', 'channel'])

/** One kind of step being repeated, in one agent's loop. */
type Run = {
  /** Its record in the details pane. */
  id: string
  sig: Signature
  items: Set<string>
  examples: string[]
  firstAt: number
  lastAt: number
  nudges: number
}

type Memory = {
  cwd: string
  /** The user's home folder, where the shared library lives; '' until read. */
  home: string
  isBackground: boolean
  hasBuilder: boolean
  /** Per agent (`lead` or a subagent's id): the runs of similar steps it is doing. */
  runs: Map<string, Map<string, Run>>
  /** Per agent: kinds of step it was nudged about, waiting for the script that takes them over. */
  pending: Map<string, Set<string>>
  /** Per agent: kinds of step it was already pointed at a known script for. */
  pointed: Map<string, Set<string>>
  /** What the overlay add-on card last wrote (hooks/overlay.tsx). */
  card: CardMemory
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

/** A library record without entries that are not script files (before 0.4.0 prose in a here-document could be read as one). */
const cleanProject = (p: SmithProject): SmithProject => ({
  scripts: p.scripts.filter(s => isScriptFile(s.path)),
  links: Object.fromEntries(Object.entries(p.links).filter(([, path]) => isScriptFile(path))),
})

async function loadProjects($: EngineInterface): Promise<Record<string, SmithProject>> {
  const stored = await $.store.get(PROJECTS_KEY)
  if (typeof stored !== 'object' || stored === null) return {}
  return Object.fromEntries(
    Object.entries(stored as Record<string, unknown>).flatMap(([cwd, v]) => (isProject(v) ? [[cwd, cleanProject(v)]] : [])),
  )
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

/** The user's home folder, where the shared library lives; '' when it cannot be read. */
async function homeOf($: EngineInterface): Promise<string> {
  try {
    return (await $.env.get('HOME')) ?? ''
  } catch {
    return ''
  }
}

/** The shared library's record: its scripts, and the kinds of step they took over in any project. */
async function loadShared($: EngineInterface): Promise<SmithProject> {
  const stored = await $.store.get(SHARED_KEY)
  return isProject(stored) ? cleanProject(stored) : emptyProject()
}

async function saveShared($: EngineInterface, shared: SmithProject): Promise<void> {
  await $.store.set(SHARED_KEY, {
    scripts: shared.scripts.slice(0, MAX_SCRIPTS),
    links: Object.fromEntries(Object.entries(shared.links).slice(-MAX_LINKS)),
  })
}

/** The folder a library lives in, absolute; '' when it cannot be told. */
const libraryDir = (library: 'project' | 'shared', cwd: string, home: string): string =>
  library === 'shared' ? (home ? `${home}/${SCRIPTS_DIR}` : '') : cwd ? `${cwd}/${SCRIPTS_DIR}` : ''

const kTokens = (n: number): string => (n >= 1000 ? `${Math.round(n / 1000)}k` : String(n))

async function note($: EngineInterface, text: string): Promise<void> {
  await update($, lastAtom, () => text)
}

async function readText($: EngineInterface, path: string): Promise<string | null> {
  try {
    if (!path || !(await $.fs.exists(path))) return null
    const text = await $.fs.read(path)
    return typeof text === 'string' ? text : null
  } catch {
    return null
  }
}

/** One library's INDEX.md, or its file names when it has no index yet. */
async function listingOf($: EngineInterface, dir: string): Promise<LibraryListing> {
  if (!dir) return { index: null, files: [] }
  const index = await readText($, `${dir}/INDEX.md`)
  if (index) return { index, files: [] }
  try {
    if (await $.fs.exists(dir)) {
      const entries = await $.fs.list(dir)
      return { index: null, files: entries.map(x => x.name).filter(n => !n.startsWith('.')) }
    }
  } catch {
    // An unreadable library reads as none.
  }
  return { index: null, files: [] }
}

/** What both libraries hold, for a bulk request's context. */
async function libraryFor($: EngineInterface, cwd: string, home: string): Promise<string> {
  const project = await listingOf($, libraryDir('project', cwd, home))
  const shared = await listingOf($, libraryDir('shared', cwd, home))
  return libraryText(project, shared)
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

const plural = (n: number, word: string): string => `${n} ${word}${n === 1 ? '' : 's'}`

function statusText(
  settings: SmithSettings,
  stats: SmithStats,
  project: SmithProject,
  shared: SmithProject,
  cwd: string,
): string {
  return [
    `Script nudges: ${settings.enabled ? 'on' : 'off'} · mode: ${settings.mode} · first nudge after ${settings.threshold} similar steps`,
    `This session: ${plural(stats.caught, 'repeat')} caught, ${plural(stats.bulk, 'bulk request')} spotted, ${plural(stats.made, 'script')} written, ${plural(stats.runs, 'script run')}, ~${kTokens(stats.tokensOnRepeats)} tokens spent on repeated steps`,
    `Shared library (${SHARED_DIR}/, every project): ${plural(shared.scripts.length, 'script')} known, ${plural(Object.keys(shared.links).length, 'kind')} of step linked to one`,
    `This project (${cwd || 'unknown folder'}, ${SCRIPTS_DIR}/): ${plural(project.scripts.length, 'script')} known, ${plural(Object.keys(project.links).length, 'kind')} of step linked to one`,
    `Scripts chain: each takes a list or stdin and has --print-outputs. Helper: ${BUILDER_TYPE} (Sonnet).`,
    'Commands: /scripts (short summary) · status · details · close · on · off · nudge · strict · threshold <n> · list · forget · forget shared · reset',
  ].join('\n')
}

function listText(project: SmithProject, shared: SmithProject): string {
  const section = (title: string, empty: string, lib: SmithProject): string[] => {
    if (lib.scripts.length === 0) return [title, empty]
    const rows = lib.scripts.slice(0, 30).map(s => `- ${s.path}${s.runs > 0 ? ` (run ${s.runs}×)` : ''}`)
    const links = Object.entries(lib.links)
      .slice(-15)
      .map(([key, path]) => `- ${key.replace(/^[a-z]+:/, '')} → ${path}`)
    return [title, ...rows, ...(links.length ? ['Repeated steps they took over:', ...links] : [])]
  }
  return [
    ...section(`Shared library (${SHARED_DIR}/, every project):`, 'No shared scripts seen yet.', shared),
    '',
    ...section(`This project (${SCRIPTS_DIR}/):`, 'No scripts seen in this project yet.', project),
  ].join('\n')
}

/**
 * Updates the details-pane record of a run of repeated steps, creating it
 * the first time; `tokens` adds to what it has.
 */
async function recordRepeat(
  $: EngineInterface,
  run: Run,
  scope: string,
  nudgeAt: number,
  change: { tokens?: number; outcome?: SmithOutcome; script?: string | null } = {},
): Promise<void> {
  await update($, repeatsAtom, list => {
    const old = list.find(r => r.id === run.id)
    const examples = [...run.items].slice(0, 3).map(x => clip(x, 160))
    const next: SmithRepeat = {
      id: run.id,
      label: run.sig.label,
      kind: run.sig.kind,
      where: scope === 'lead' ? 'lead' : 'subagent',
      count: run.items.size,
      nudgeAt,
      tokens: (old?.tokens ?? 0) + (change.tokens ?? 0),
      examples,
      firstAt: run.firstAt,
      lastAt: run.lastAt,
      outcome: change.outcome ?? old?.outcome ?? 'counting',
      script: change.script !== undefined ? change.script : (old?.script ?? null),
    }
    return [next, ...list.filter(r => r.id !== run.id)].slice(0, MAX_REPEATS)
  })
}

/** Marks the repeats a script took over, and records the script for the details pane. */
async function recordScript(
  $: EngineInterface,
  path: string,
  kind: 'made' | 'run',
  at: number,
  tookOver: readonly { id: string; label: string }[],
  isShared: boolean,
): Promise<void> {
  if (tookOver.length > 0) {
    const ids = new Set(tookOver.map(t => t.id))
    await update($, repeatsAtom, list =>
      list.map(r => (ids.has(r.id) ? { ...r, outcome: 'script' as const, script: path } : r)),
    )
  }
  await update($, sessionScriptsAtom, list => {
    const old = list.find(s => s.path === path)
    const labels = [...new Set([...(old?.tookOver ?? []), ...tookOver.map(t => t.label)])]
    const next: SmithSessionScript = {
      path,
      isMade: (old?.isMade ?? false) || kind === 'made',
      runs: (old?.runs ?? 0) + (kind === 'run' ? 1 : 0),
      at,
      tookOver: labels,
      isShared,
    }
    return [next, ...list.filter(s => s.path !== path)].slice(0, MAX_SESSION_SCRIPTS)
  })
}

async function openDetails($: EngineInterface): Promise<void> {
  await $.ui.open({ id: PANE, title: 'Scripts: where the work went', closeOnEscape: true })
}

async function closeDetails($: EngineInterface): Promise<void> {
  await $.ui.close({ id: PANE })
}

/** A repeat's outcome in a few words, for the short summary. */
function shortOutcome(r: SmithRepeat): string {
  switch (r.outcome) {
    case 'counting':
      return 'not nudged yet'
    case 'nudged':
      return 'nudged'
    case 'nudged-again':
      return 'nudged twice'
    case 'pointed':
      return 'pointed to a script'
    case 'script':
      return `taken over by ${(r.script ?? 'a script').split('/').pop()}`
    case 'refused':
      return 'refused (strict)'
  }
}

const BAR_CELLS = 16

const bar = (share: number): string => {
  const filled = Math.max(share > 0 ? 1 : 0, Math.round(share * BAR_CELLS))
  return `${'█'.repeat(filled)}${'░'.repeat(BAR_CELLS - filled)}`
}

/** `/scripts`: the session in a few lines, like /usage. The pane has the whole picture. */
function summaryText(
  settings: SmithSettings,
  stats: SmithStats,
  repeats: readonly SmithRepeat[],
  project: SmithProject,
  shared: SmithProject,
): string {
  const lines = [
    `Scripts this session: ${plural(stats.caught, 'repeat')} caught · ${plural(stats.made, 'script')} written · ${plural(stats.runs, 'script run')} · ~${kTokens(stats.tokensOnRepeats)} tokens on steps done again by hand`,
  ]
  const byTokens = [...repeats].filter(r => r.tokens > 0).sort((a, b) => b.tokens - a.tokens)
  const total = byTokens.reduce((n, r) => n + r.tokens, 0)
  if (byTokens.length > 0) {
    lines.push('', 'Where the tokens went')
    const shown = byTokens.slice(0, 3)
    const labels = shown.map(r => clip(r.label, 24))
    const width = Math.max(...labels.map(l => l.length))
    shown.forEach((r, i) => {
      const share = r.tokens / total
      const percent = `${Math.round(share * 100)}%`.padStart(4)
      const who = r.where === 'lead' ? 'by Claude' : 'in a subagent'
      lines.push(`  ${labels[i]?.padEnd(width)}  ${bar(share)} ${percent}  ~${kTokens(r.tokens)} · ${r.count}× ${who}, ${shortOutcome(r)}`)
    })
    const rest = byTokens.slice(3)
    if (rest.length > 0) {
      lines.push(`  + ${rest.length} more, ~${kTokens(rest.reduce((n, r) => n + r.tokens, 0))} tokens`)
    }
  } else if (repeats.length > 0) {
    lines.push('', `${plural(repeats.length, 'kind')} of step repeated, none past its first item yet.`)
  }
  lines.push(
    '',
    `Nudges ${settings.enabled ? 'on' : 'off'} (${settings.mode}, first at ${settings.threshold}) · libraries: ${shared.scripts.length} shared, ${project.scripts.length} in this project`,
    '/scripts details opens the full pane · /scripts status shows settings and libraries',
  )
  return lines.join('\n')
}

type ScriptInfo = { about: string | null; chain: string | null }

/** What each script does and what it takes and produces, from its library's INDEX.md or its own header comment. */
async function describeAll(
  $: EngineInterface,
  cwd: string,
  home: string,
  scripts: readonly SmithSessionScript[],
): Promise<Record<string, ScriptInfo>> {
  const indexes = {
    project: await readText($, `${libraryDir('project', cwd, home)}/INDEX.md`),
    shared: await readText($, `${libraryDir('shared', cwd, home)}/INDEX.md`),
  }
  const out: Record<string, ScriptInfo> = {}
  for (const s of scripts.slice(0, 10)) {
    const index = s.isShared ? indexes.shared : indexes.project
    const expanded = expandHome(s.path, home)
    const full = expanded.startsWith('/') || !cwd ? expanded : `${cwd}/${expanded}`
    out[s.path] = {
      about: describeScript(s.path, index, null) ?? describeScript(s.path, null, await readText($, full)),
      chain: chainOf(s.path, index),
    }
  }
  return out
}

/** What happened to a repeat, and the colour that says whether it ended well. */
function outcomeOf(r: SmithRepeat): { text: string; color: 'success' | 'warning' | 'error' | 'subtle' } {
  const name = (r.script ?? 'a script').split('/').pop()
  switch (r.outcome) {
    case 'counting':
      return { text: `Not nudged yet (the nudge comes at ${r.nudgeAt}×)`, color: 'subtle' }
    case 'nudged':
      return { text: `Nudged at ${r.nudgeAt}× to use a script, none yet`, color: 'warning' }
    case 'nudged-again':
      return { text: `Nudged at ${r.nudgeAt}× and ${r.nudgeAt * 2}× to use a script, none yet`, color: 'warning' }
    case 'pointed':
      return { text: `Pointed to the existing ${name}`, color: 'success' }
    case 'script':
      return { text: `Taken over by ${name}`, color: 'success' }
    case 'refused':
      return { text: 'More by hand was refused (strict mode)', color: 'error' }
  }
}

/** An example command as a person would read it: no leading `cd …&&`, home as ~, first line only. */
function exampleText(command: string, home: string): string {
  let s = command.trim()
  for (let prev = ''; prev !== s; ) {
    prev = s
    s = s.replace(/^cd\s+("[^"]*"|'[^']*'|\S+)\s*(&&|;)\s*/, '')
  }
  if (home) s = s.split(home).join('~')
  const lines = s.split('\n')
  return lines.length > 1 ? `${lines[0]} …` : s
}

const timeOf = (ms: number): string => {
  const d = new Date(ms)
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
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
  const isShared = isSharedPath(expandHome(rawPath, memory.home), memory.home)
  const path = displayPath(rawPath, memory.cwd, memory.home)
  const now = await $.clock.now()
  // A shared script is remembered for every project; a project script for this folder.
  const library = isShared ? await loadShared($) : await loadProject($, memory.cwd)
  const existing = library.scripts.find(s => s.path === path)
  const script: SmithScript = existing
    ? { ...existing, at: now, runs: existing.runs + (kind === 'run' ? 1 : 0) }
    : { path, at: now, runs: kind === 'run' ? 1 : 0 }
  library.scripts = [script, ...library.scripts.filter(s => s.path !== path)]

  const pending = setOf(memory.pending, scope)
  const runs = runsOf(memory, scope)
  const takenOver: { id: string; label: string }[] = []
  for (const key of pending) {
    library.links[key] = path
    const run = runs.get(key)
    if (run) takenOver.push({ id: run.id, label: run.sig.label })
    runs.delete(key)
  }
  const tookOver = pending.size
  pending.clear()
  if (isShared) await saveShared($, library)
  else await saveProject($, memory.cwd, library)
  await recordScript($, path, kind, now, takenOver, isShared)

  await update($, statsAtom, s => (kind === 'made' ? { ...s, made: s.made + 1 } : { ...s, runs: s.runs + 1 }))
  await note($, kind === 'made' ? `wrote ${path}` : `ran ${path}`)
  if (tookOver > 0) {
    const reach = isShared ? 'every project gets pointed to it from now on' : 'next time this project gets pointed to it'
    $.ui.log(`🛠 script-smith: ${path} takes over ${tookOver} repeated step${tookOver === 1 ? '' : 's'}; ${reach}.`)
  }
}

export const register: Register = on => {
  const memory: Memory = {
    cwd: '',
    home: '',
    isBackground: false,
    hasBuilder: false,
    runs: new Map(),
    pending: new Map(),
    pointed: new Map(),
    card: newCardMemory(),
  }

  on('session.start', async ($, e, next) => {
    const saved = readSettings(await $.store.get(SETTINGS_KEY))
    if (saved) await update($, settingsAtom, () => saved)
    memory.cwd = await $.session.cwd()
    memory.home = await homeOf($)
    await $.command.register({
      name: 'scripts',
      description: 'Scripts instead of repeated steps: a short summary, the details pane, settings, nudge or strict, on/off',
      argumentHint: 'status | details | close | on | off | nudge | strict | threshold <n> | list | forget | forget shared | reset',
    })
    await ensureBuilder($, memory)
    await refreshCard($, memory.card, await read($, statsAtom), await read($, settingsAtom), wanted => changeSettings($, () => wanted))
    return next(e)
  })

  // A bulk request gets the project's library beside it, before any item is done by hand.
  on('prompt.submit', async ($, e, next) => {
    await ensureBuilder($, memory)
    if (!memory.cwd) memory.cwd = await $.session.cwd()
    if (!memory.home) memory.home = await homeOf($)
    const settings = await read($, settingsAtom)
    const isOwn = !SKIPPED_ORIGINS.has(e.origin.kind) && e.isMeta !== true && e.command === undefined
    if (!settings.enabled || !isOwn) return next(e)
    const signals = bulkSignals(e.text)
    if (signals.length === 0) return next(e)

    await update($, statsAtom, s => ({ ...s, bulk: s.bulk + 1 }))
    await note($, `bulk request: ${signals[0]}`)
    const context = bulkText(signals, await libraryFor($, memory.cwd, memory.home))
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
    const scriptRuns = !isSignature(reading) ? (reading?.scriptRuns ?? []) : []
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
        await recordRepeat($, run, scope, limit, { outcome: 'refused' })
        return { deny: strictDenyText(sig.label, run.items.size) }
      }
    }

    const ran = await next(e)
    if (ran.deny !== undefined || ran.isError === true) return ran

    if (written) await onScript($, memory, scope, written, 'made')
    for (const path of scriptRuns) await onScript($, memory, scope, path, 'run')
    if (!sig) return ran

    const runs = runsOf(memory, scope)
    if (!run) {
      run = { id: `${scope}:${sig.key}:${now}`, sig, items: new Set(), examples: [], firstAt: now, lastAt: now, nudges: 0 }
      runs.set(sig.key, run)
    }
    run.lastAt = now
    if (run.items.has(sig.item)) return ran
    run.items.add(sig.item)
    if (run.examples.length < 2) run.examples.push(sig.item)
    const count = run.items.size
    const limit = thresholdFor(sig.kind, settings.threshold)

    if (count >= 2) {
      const spent = tokensFor(input, typeof ran.text === 'string' ? ran.text : '')
      await update($, statsAtom, s => ({ ...s, tokensOnRepeats: s.tokensOnRepeats + spent }))
      await recordRepeat($, run, scope, limit, { tokens: spent })
    }

    const add: string[] = []

    // A kind of step a script took over before: in this project, or in the shared library from any project.
    const pointed = setOf(memory.pointed, scope)
    if (!pointed.has(sig.key)) {
      const local = (await loadProject($, memory.cwd)).links[sig.key]
      const known = local ?? (await loadShared($)).links[sig.key]
      if (known) {
        pointed.add(sig.key)
        add.push(knownScriptText(sig.label, known, local === undefined))
        await note($, `pointed to ${known}`)
        await recordRepeat($, run, scope, limit, { outcome: 'pointed', script: known })
      }
    }

    const isFirst = count === limit
    const isSecond = count === limit * 2
    if ((isFirst || isSecond) && !add.length) {
      run.nudges += 1
      setOf(memory.pending, scope).add(sig.key)
      await recordRepeat($, run, scope, limit, { outcome: isSecond ? 'nudged-again' : 'nudged' })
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
    } else {
      await refreshCard($, memory.card, await read($, statsAtom), await read($, settingsAtom), wanted => changeSettings($, () => wanted))
    }
    return next(e)
  })

  // The overlay's Script library card goes with the session.
  on('session.end', async ($, e, next) => {
    await removeCard($, memory.card)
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
        return { text: listText(await loadProject($, memory.cwd), await loadShared($)), isTextDisplayOnly: true }
      case 'details':
        await openDetails($)
        return {
          text: 'Opened the details pane: where the tokens went, each repeat, and what each script does. Close it with its Close button, Escape, or /scripts close.',
          isTextDisplayOnly: true,
        }
      case 'close':
        await closeDetails($)
        return { text: 'Closed the details pane. /scripts shows the short summary.', isTextDisplayOnly: true }
      case '': {
        const summary = summaryText(
          await read($, settingsAtom),
          await read($, statsAtom),
          await read($, repeatsAtom),
          await loadProject($, memory.cwd),
          await loadShared($),
        )
        return { text: summary, isTextDisplayOnly: true }
      }
      case 'forget':
        if (parts[1] === 'shared') {
          await saveShared($, emptyProject())
          message = `Forgot the shared library's links. The files in ${SHARED_DIR}/ are untouched.`
        } else {
          await saveProject($, memory.cwd, emptyProject())
          message = `Forgot this project's scripts and links. The files in ${SCRIPTS_DIR}/ are untouched; /scripts forget shared forgets the shared library's.`
        }
        break
      case 'reset':
        await update($, statsAtom, () => EMPTY_STATS)
        await update($, repeatsAtom, () => [])
        await update($, sessionScriptsAtom, () => [])
        await note($, '')
        message = 'Session stats reset.'
        break
      case 'status':
        break
      default:
        message = `Unknown option "${arg}".`
    }
    const settings = await read($, settingsAtom)
    const stats = await read($, statsAtom)
    const project = await loadProject($, memory.cwd)
    const shared = await loadShared($)
    return {
      text: [message, statusText(settings, stats, project, shared, memory.cwd)].filter(Boolean).join('\n\n'),
      isTextDisplayOnly: true,
    }
  })

  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    if (e.props.hasSurvey) return next(e)
    // The overlay's Script library card says the same; the band stays away while it shows.
    if (await isCardShowing($, memory.card)) return next(e)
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
        <Button key="smith-band" plain onPress={() => openDetails($)}>
          <Text dimColor>
            🛠 {bandText(stats)}
            {last ? ` · last: ${clip(last, 50)}` : ''}{' '}
          </Text>
        </Button>
        <Button key="smith-details" label="Details" onPress={() => openDetails($)} />
        <Button key="smith-off" label="Off" onPress={() => changeSettings($, s => ({ ...s, enabled: false }))} />
      </Box>
    )
  })

  // The details pane: where the tokens went, each repeat, and what each script does.
  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const { Box, Button, Progress, Text } = $.ui.resolve(e)
    const stats = await read($, statsAtom)
    const repeats = await read($, repeatsAtom)
    const scripts = await read($, sessionScriptsAtom)
    const info = await describeAll($, memory.cwd, memory.home, scripts)
    const width = Math.max(30, e.props.bodyColumns - 2)
    const total = repeats.reduce((n, r) => n + r.tokens, 0)
    const byTokens = [...repeats].filter(r => r.tokens > 0).sort((a, b) => b.tokens - a.tokens)
    const who = (r: SmithRepeat): string => (r.where === 'lead' ? 'by Claude' : 'in a subagent')
    const span = (r: SmithRepeat): string =>
      `${timeOf(r.firstAt)}${r.lastAt - r.firstAt > 60_000 ? `–${timeOf(r.lastAt)}` : ''}`
    const percent = (n: number): string => `${Math.round((n / Math.max(total, 1)) * 100)}%`

    const heading = (title: string) => (
      <Box marginTop={1}>
        <Text bold size="heading">
          {title}
        </Text>
      </Box>
    )
    const stat = (value: string, label: string) => (
      <Box flexDirection="column" marginRight={3}>
        <Text bold tabular size="title">
          {value}
        </Text>
        <Text dimColor size="caption">
          {label}
        </Text>
      </Box>
    )

    return (
      <Box flexDirection="column">
        <Box justifyContent="space-between">
          <Text bold size="title">
            Scripts this session
          </Text>
          <Button key="smith-close" role="dismiss" label="Close" onPress={() => closeDetails($)} />
        </Box>

        <Box marginTop={1} flexWrap="wrap">
          {stat(String(stats.caught), stats.caught === 1 ? 'repeat caught' : 'repeats caught')}
          {stat(String(stats.made), stats.made === 1 ? 'script written' : 'scripts written')}
          {stat(String(stats.runs), stats.runs === 1 ? 'script run' : 'script runs')}
          {stat(`~${kTokens(stats.tokensOnRepeats)}`, 'tokens redone by hand')}
        </Box>

        {heading('Where the tokens went')}
          {byTokens.length === 0 ? (
            <Text dimColor>Nothing yet: the first item of each kind is free.</Text>
          ) : (
            byTokens.map(r => (
              <Progress
                label={clip(r.label, Math.max(12, width - 18))}
                value={total > 0 ? r.tokens / total : 0}
                valueText={`~${kTokens(r.tokens)} · ${percent(r.tokens)}`}
                color={r.outcome === 'script' || r.outcome === 'pointed' ? 'success' : 'warning'}
              />
            ))
          )}

        {heading('Repeated steps')}
          {repeats.length === 0 ? (
            <Text dimColor>Nothing repeated yet.</Text>
          ) : (
            repeats.map(r => {
              const outcome = outcomeOf(r)
              return (
                <Box flexDirection="column" marginTop={1}>
                  <Text bold mono>
                    {clip(r.label, width)}
                  </Text>
                  <Text dimColor>
                    {r.count} different item{r.count === 1 ? '' : 's'} {who(r)} · {span(r)}
                  </Text>
                  <Text color={outcome.color}>{outcome.text}</Text>
                  {r.examples.map((x, i) => (
                    <Text dimColor mono>
                      {i === 0 ? 'e.g. ' : '     '}
                      {clip(exampleText(x, memory.home), width - 5)}
                    </Text>
                  ))}
                </Box>
              )
            })
          )}

        {heading('Scripts')}
          {scripts.length === 0 ? (
            <Text dimColor>
              None written or run yet. General tools go in {SHARED_DIR}/, this project's own in {SCRIPTS_DIR}/.
            </Text>
          ) : (
            scripts.map(s => (
              <Box flexDirection="column" marginTop={1}>
                <Text bold mono>
                  {s.path.split('/').pop()}
                </Text>
                <Text dimColor>
                  {s.isShared ? 'Shared library' : 'This project'} · {s.isMade ? 'written this session' : 'from the library'} ·{' '}
                  {s.runs > 0 ? `ran ${s.runs}×` : 'not run yet'}
                </Text>
                <Text>
                  {info[s.path]?.about ?? `No description yet: add a line to ${s.isShared ? SHARED_INDEX : INDEX_FILE} or a header comment.`}
                </Text>
                {info[s.path]?.chain && <Text dimColor>Chains: {info[s.path]?.chain}</Text>}
                {s.tookOver.length > 0 && <Text color="success">Took over: {s.tookOver.join(', ')}</Text>}
              </Box>
            ))
          )}
      </Box>
    )
  })
}
