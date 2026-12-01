import { clip, describeScript } from './detect'

/**
 * The overlay add-on card: what the script library holds, newest first. The
 * claude-overlay desktop panel shows it under its own rows (see its
 * docs/ADDONS.md). Pure functions only; hooks/overlay.tsx reads and writes the files.
 */

export const CARD_ID = 'script-smith'
export const CARD_TITLE = 'Script library'
export const CARD_ORDER = 60
/** Seconds the overlay shows the card after the file was last written. */
export const CARD_TTL = 1800
export const DESCRIPTION = 'Reusable scripts Claude wrote for repeated jobs: how many, the newest ones, and this session.'

/** Overlay limits (docs/ADDONS.md): 6 lines of 80 characters. */
export const MAX_LINES = 6
export const LINE_CHARS = 80
/** Script lines are cut shorter, so they stay on one row in the overlay's default width. */
const SCRIPT_LINE_CHARS = 62

export type Library = 'all' | 'shared' | 'project'

/** What the card itself shows; the other settings change how script-smith behaves. */
export type CardOptions = { library: Library; recent: number }

export const DEFAULT_OPTIONS: CardOptions = { library: 'all', recent: 3 }

/** How script-smith's own settings read in the overlay: `off` is `enabled: false`. */
export type Mode = 'off' | 'nudge' | 'strict'

export const THRESHOLDS = [3, 4, 6, 8, 12] as const

/**
 * The settings the overlay shows under Settings > Add-ons (4 at most). `mode` and
 * `threshold` are script-smith's own settings (the same ones /scripts changes);
 * `library` is what the card lists; `band` is whether the band above the prompt
 * hides while the card shows.
 */
export const SETTINGS = [
  {
    id: 'mode',
    label: 'Script nudges',
    choices: [
      ['off', 'Off'],
      ['nudge', 'Nudge'],
      ['strict', 'Strict'],
    ],
    default: 'nudge',
  },
  {
    id: 'threshold',
    label: 'Nudge after',
    choices: THRESHOLDS.map(n => [n, `${n} steps`]),
    default: 4,
  },
  {
    id: 'library',
    label: 'Library shown',
    choices: [
      ['all', 'Both'],
      ['shared', 'Shared'],
      ['project', 'This project'],
    ],
    default: 'all',
  },
  {
    id: 'band',
    label: 'Prompt band',
    choices: [
      ['hide', 'Hide'],
      ['show', 'Show'],
    ],
    default: 'hide',
  },
] as const

/** A script in a library: its file name, what it does, which library, and when it last changed. */
export type LibraryScript = { name: string; about: string | null; isShared: boolean; at: number | null; order: number }

export type SessionNumbers = { made: number; runs: number; caught: number }

export type Card = {
  title: string
  lines: ({ text: string; color: string } | string)[]
  order: number
  ttl: number
  description: string
  settings: typeof SETTINGS
}

const SCRIPT_EXTENSIONS = new Set(['py', 'sh', 'bash', 'zsh', 'js', 'mjs', 'cjs', 'ts', 'rb', 'pl', 'ps1', 'php', 'lua'])

/** Whether a file in a library folder is a script (not the index, a log or a hidden file). */
export function isLibraryFile(name: string): boolean {
  if (name.startsWith('.') || name === 'INDEX.md') return false
  const ext = name.includes('.') ? name.slice(name.lastIndexOf('.') + 1).toLowerCase() : ''
  return SCRIPT_EXTENSIONS.has(ext)
}

/** The scripts an INDEX.md names, in file order: lines like "- `name.py` — what it does". */
export function indexedNames(index: string | null): string[] {
  const names: string[] = []
  for (const line of (index ?? '').split('\n')) {
    const m = /^\s*[-*]\s+`([^`\s/]+)`/.exec(line)
    if (m?.[1] && !names.includes(m[1])) names.push(m[1])
  }
  return names
}

export type LibraryFile = { name: string; mtimeMs?: number }

/** One library's scripts: those in its folder plus those its index names, each once. */
export function scriptsOf(index: string | null, files: LibraryFile[], isShared: boolean): LibraryScript[] {
  const byName = new Map<string, LibraryScript>()
  indexedNames(index).forEach((name, order) => {
    byName.set(name, { name, about: describeScript(name, index, null), isShared, at: null, order })
  })
  const base = byName.size
  files.filter(f => isLibraryFile(f.name)).forEach((f, i) => {
    const known = byName.get(f.name)
    const at = typeof f.mtimeMs === 'number' && f.mtimeMs > 0 ? f.mtimeMs : null
    if (known) known.at = at
    else byName.set(f.name, { name: f.name, about: describeScript(f.name, index, null), isShared, at, order: base + i })
  })
  // A folder listing is the truth about what exists, when there is one.
  const listed = new Set(files.map(f => f.name))
  return [...byName.values()].filter(s => files.length === 0 || listed.has(s.name))
}

/** Newest first: by file time when known, else by position in the index (later lines are newer). */
export function newestFirst(scripts: LibraryScript[]): LibraryScript[] {
  return [...scripts].sort((a, b) => {
    if (a.at !== null && b.at !== null && a.at !== b.at) return b.at - a.at
    if (a.at !== null && b.at === null) return -1
    if (a.at === null && b.at !== null) return 1
    return b.order - a.order || a.name.localeCompare(b.name)
  })
}

const plural = (n: number, word: string): string => `${n} ${word}${n === 1 ? '' : 's'}`

/** One line for the card: "name — what it does", cut to the overlay's limit. */
export function scriptLine(s: LibraryScript): string {
  return clip(s.about ? `${s.name} — ${s.about}` : s.name, SCRIPT_LINE_CHARS)
}

function sessionLine(n: SessionNumbers): string | null {
  const parts: string[] = []
  if (n.made > 0) parts.push(`${n.made} made`)
  if (n.runs > 0) parts.push(plural(n.runs, 'run'))
  if (n.caught > 0) parts.push(`${plural(n.caught, 'repeat')} caught`)
  return parts.length ? clip(`This session: ${parts.join(' · ')}`, LINE_CHARS) : null
}

/** The card's own options from the saved settings. */
export function optionsFrom(saved: unknown): CardOptions {
  const v = (typeof saved === 'object' && saved !== null ? (saved as Record<string, unknown>) : {}).library
  return { library: v === 'shared' || v === 'project' || v === 'all' ? v : DEFAULT_OPTIONS.library, recent: DEFAULT_OPTIONS.recent }
}

/** Whether the band above the prompt hides while the card shows (the default). */
export const hidesBand = (saved: unknown): boolean =>
  !(typeof saved === 'object' && saved !== null && (saved as Record<string, unknown>).band === 'show')

type Own = { enabled: boolean; mode: 'nudge' | 'strict'; threshold: number }

const modeOf = (s: Own): Mode => (s.enabled ? s.mode : 'off')

/** The overlay's value for each of script-smith's settings, as the overlay should show them now; null when not one of its choices. */
export function overlayValues(s: Own): { mode: Mode; threshold: number | null } {
  return { mode: modeOf(s), threshold: (THRESHOLDS as readonly number[]).includes(s.threshold) ? s.threshold : null }
}

/**
 * Takes the overlay's saved choices into script-smith's settings. A choice counts only when
 * it differs from the one seen at the last update, so the latest change wins, whether it
 * was made in the overlay or with /scripts. `seen` is what the overlay's file held last time.
 */
export function applyOverlay<T extends Own>(current: T, saved: unknown, seen: Record<string, unknown>): { next: T; seen: Record<string, unknown> } {
  const v = typeof saved === 'object' && saved !== null ? (saved as Record<string, unknown>) : {}
  const nowSeen: Record<string, unknown> = {}
  let next = current
  if (v.mode === 'off' || v.mode === 'nudge' || v.mode === 'strict') {
    nowSeen.mode = v.mode
    if (v.mode !== seen.mode) next = v.mode === 'off' ? { ...next, enabled: false } : { ...next, enabled: true, mode: v.mode }
  }
  if (typeof v.threshold === 'number' && (THRESHOLDS as readonly number[]).includes(v.threshold)) {
    nowSeen.threshold = v.threshold
    if (v.threshold !== seen.threshold) next = { ...next, threshold: v.threshold }
  }
  return { next, seen: nowSeen }
}

export function buildCard(all: LibraryScript[], options: CardOptions, session: SessionNumbers): Card {
  const scripts = all.filter(s => (options.library === 'all' ? true : options.library === 'shared' ? s.isShared : !s.isShared))
  const shared = scripts.filter(s => s.isShared).length
  const project = scripts.length - shared
  const lines: Card['lines'] = []
  if (scripts.length === 0) {
    lines.push({ text: options.library === 'project' ? 'No scripts in this project yet' : 'No scripts yet', color: 'fg' })
    lines.push('Claude writes one when a job repeats')
  } else {
    const where =
      options.library === 'all' ? `${shared} shared · ${project} project` : options.library === 'shared' ? 'shared' : 'this project'
    lines.push({ text: `${plural(scripts.length, 'script')} · ${where}`, color: 'fg' })
    for (const s of newestFirst(scripts).slice(0, options.recent)) lines.push(scriptLine(s))
  }
  const mine = sessionLine(session)
  if (mine && lines.length < MAX_LINES) lines.push({ text: mine, color: session.caught > 0 ? 'orange' : 'muted' })
  return { title: CARD_TITLE, lines, order: CARD_ORDER, ttl: CARD_TTL, description: DESCRIPTION, settings: SETTINGS }
}
