/**
 * What counts as "the same step again". Each tool call gets a signature: a
 * `key` shared by calls of the same kind (yt-dlp runs, fetches from one host,
 * one edit applied to many files) and an `item` that tells two of them apart,
 * so a retry of the very same call never counts as repetition.
 */

export type Kind = 'bash' | 'mcp' | 'edit' | 'write' | 'fetch' | 'agent'

export type Signature = {
  key: string
  kind: Kind
  /** How the step reads to a person: `yt-dlp`, `WebFetch on youtube.com`. */
  label: string
  /** Distinguishes one item from another of the same kind. */
  item: string
}

export const SCRIPTS_DIR = '.claude/scripts'
export const INDEX_FILE = `${SCRIPTS_DIR}/INDEX.md`
/** The shared library every project on this machine uses, as Claude writes it. */
export const SHARED_DIR = `~/${SCRIPTS_DIR}`
export const SHARED_INDEX = `${SHARED_DIR}/INDEX.md`

/** `~/x` as an absolute path under `home`; anything else unchanged. */
export const expandHome = (path: string, home: string): string =>
  home && (path === '~' || path.startsWith('~/')) ? `${home}${path.slice(1)}` : path

/** Whether a path is in the shared library: `~/.claude/scripts/...` or its absolute form. */
export function isSharedPath(path: string, home: string): boolean {
  if (path.startsWith(`${SHARED_DIR}/`)) return true
  return home !== '' && path.startsWith(`${home}/${SCRIPTS_DIR}/`)
}

/** How a script's path reads to a person: `~/.claude/scripts/x` for shared, relative inside the project. */
export function displayPath(path: string, cwd: string, home: string): string {
  const full = expandHome(path, home)
  if (home && full.startsWith(`${home}/${SCRIPTS_DIR}/`)) return `~${full.slice(home.length)}`
  if (cwd && full.startsWith(`${cwd}/`)) return full.slice(cwd.length + 1)
  return full
}

/** How many distinct items of a kind, relative to the threshold, before a nudge. */
const FACTOR: Record<Kind, number> = {
  bash: 1,
  mcp: 1,
  edit: 1,
  agent: 0.75,
  fetch: 1.5,
  write: 2,
}

export function thresholdFor(kind: Kind, base: number): number {
  return Math.max(2, Math.round(base * FACTOR[kind]))
}

// Exploring, building and testing repeat by nature: they are not items of a job.
const SKIP_PROGRAMS = new Set([
  'ls', 'cat', 'head', 'tail', 'less', 'more', 'grep', 'egrep', 'rg', 'ag', 'find', 'fd', 'cd', 'pwd',
  'echo', 'printf', 'sed', 'awk', 'wc', 'which', 'type', 'file', 'stat', 'du', 'df', 'tree', 'git',
  'npm', 'pnpm', 'yarn', 'bun', 'pytest', 'cargo', 'go', 'make', 'tsc', 'jest', 'vitest', 'claude',
  'sleep', 'open', 'kill', 'pkill', 'ps', 'lsof', 'diff', 'jq', 'true', 'false', 'test', 'command',
  'mkdir', 'touch', 'chmod', 'rm', 'mv', 'cp', 'ln', 'source', '.', 'export', 'set', 'unset', 'date',
  'env', 'xcodebuild', 'swift', 'gradle', 'mvn', 'dotnet', 'pip', 'pip3', 'brew', 'uv', 'poetry',
  'code', 'vim', 'nano', 'basename', 'dirname', 'realpath', 'readlink', 'sort', 'uniq', 'cut', 'tr',
  'tee', 'xxd', 'od', 'man', 'help', 'history', 'clear', 'exit', 'wait', 'jobs', 'fg', 'bg', 'osascript',
])
const WRAPPERS = new Set(['sudo', 'time', 'nohup', 'exec', 'nice', 'caffeinate', 'timeout', 'stdbuf'])
// Programs whose first argument says what they do.
const SUBCOMMANDS = new Set(['gh', 'docker', 'kubectl', 'aws', 'gcloud', 'az', 'npx', 'pipx', 'firebase', 'vercel', 'heroku', 'stripe', 'supabase', 'wrangler'])
const INTERPRETERS = new Set(['python', 'python3', 'node', 'deno', 'ruby', 'perl', 'bash', 'sh', 'zsh', 'tsx', 'ts-node', 'php', 'Rscript', 'osascript'])
// A command that loops over items is already a batch.
const BATCHED = /\bfor\s+\w+\s+in\b|\bwhile\s+(read|true|\[)|\bxargs\b|\bparallel\b|\bfind\b.*-exec\b/

const MCP_UI = /(computer|screenshot|zoom|scroll|tabs_|resize|read_console|read_network|form_input|_batch|read_page|__find$|gif_creator|key$|wait$|hover|preview_|show_widget|read_me|update_plan|wrap_up|mark_chapter)/i

export const normalize = (s: string): string => s.replace(/\s+/g, ' ').trim()

export function hash(s: string): string {
  let h = 5381
  for (let i = 0; i < s.length; i += 1) h = ((h << 5) + h + s.charCodeAt(i)) | 0
  return (h >>> 0).toString(36)
}

const tokensOf = (segment: string): string[] =>
  (segment.match(/"[^"]*"|'[^']*'|\S+/g) ?? []).map(t => t.replace(/^["']|["']$/g, ''))

const baseName = (p: string): string => p.split('/').filter(Boolean).pop() ?? p

const isScriptPath = (p: string): boolean => p.includes(`${SCRIPTS_DIR}/`) && !p.endsWith('INDEX.md')

/**
 * Whether a word names a script file in a library: a file name after
 * `.claude/scripts/`, with no punctuation a path would not have. Prose that
 * mentions the folder ("(~/.claude/scripts/, every project)") is not one.
 */
export function isScriptFile(word: string): boolean {
  const p = word.replace(/^(['"])(.*)\1$/, '$2')
  return isScriptPath(p) && !/^[(),;'"`<>|]/.test(p) && /\.claude\/scripts\/[^\s(),;'"`<>|]+$/.test(p) && !p.endsWith('/')
}

/** A command without its here-documents: their bodies are text fed to a program, not commands. */
export function withoutHeredocs(command: string): string {
  const kept: string[] = []
  let end: string | null = null
  for (const line of command.split('\n')) {
    if (end !== null) {
      if (line.trim() === end) end = null
      continue
    }
    kept.push(line)
    const m = /(?<!<)<<(?!<)-?\s*(['"]?)([A-Za-z_][A-Za-z0-9_]*)\1/.exec(line)
    if (m?.[2]) end = m[2]
  }
  return kept.join('\n')
}

export function hostOf(url: string): string {
  const m = /^[a-z]+:\/\/([^/?#:]+)/i.exec(url.trim())
  return m?.[1] ? m[1].replace(/^www\./, '').toLowerCase() : ''
}

// `VAR=$(cmd` or `VAR=`cmd`: the command a substitution runs starts inside the assignment.
const SUBSTITUTION = /^[A-Za-z_][A-Za-z0-9_]*=(?:\$\(|`)(.*)$/

/**
 * The program a shell segment runs, past `VAR=x` and wrappers, and its
 * arguments. Null when the segment names no program of its own: a
 * variable (`"$C" plugin ...`), a flag, or a bare grouping.
 */
function programOf(segment: string): { program: string; args: string[] } | null {
  const tokens = tokensOf(segment.trim())
  let i = 0
  const at = (n: number): string => tokens[n] ?? ''
  while (i < tokens.length) {
    const sub = SUBSTITUTION.exec(at(i))
    if (sub) {
      // The substitution's own command is the program: `C=$(ls -d x)` runs ls.
      const inner = (sub[1] ?? '').replace(/[)`]+$/, '')
      if (inner) return programFrom(inner, tokens.slice(i + 1))
      i += 1
      return i < tokens.length ? programFrom(at(i), tokens.slice(i + 1)) : null
    }
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(at(i)) || WRAPPERS.has(at(i))) i += 1
    else break
  }
  if (i >= tokens.length) return null
  return programFrom(at(i), tokens.slice(i + 1))
}

function programFrom(word: string, args: string[]): { program: string; args: string[] } | null {
  const program = baseName(word.replace(/^\$\(|^`/, ''))
  // A command name: a stray line of quoted code (`print(c_path)`) is not one.
  if (!/^[A-Za-z0-9_][\w.+@-]*$/.test(program)) return null
  return { program, args }
}

/** `scriptRun` is the first library script a command runs; `scriptRuns` all of them, for a chain. */
export type BashReading = { signature?: Signature; scriptRun?: string; scriptRuns?: string[] }

/**
 * Reads a shell command: a run of a library script, a step of a job (its
 * program and subcommand), or nothing worth counting.
 */
export function readBash(command: string): BashReading {
  const segments = withoutHeredocs(command).split(/&&|\|\||;|\||\n/).map(s => s.trim()).filter(Boolean)

  const runs: string[] = []
  for (const segment of segments) {
    const p = programOf(segment)
    if (!p) continue
    const path = [p.program, ...p.args].find(isScriptFile)?.replace(/^(['"])(.*)\1$/, '$2')
    if (path && (!SKIP_PROGRAMS.has(p.program) || p.program === 'bash' || p.program === 'source')) {
      if (!runs.includes(path)) runs.push(path)
    }
  }
  if (runs.length > 0) return { scriptRun: runs[0], scriptRuns: runs }
  if (BATCHED.test(command)) return {}

  for (const segment of segments) {
    const p = programOf(segment)
    if (!p || SKIP_PROGRAMS.has(p.program)) continue
    let label = p.program
    if (INTERPRETERS.has(p.program)) {
      const file = p.args.find(a => !a.startsWith('-'))
      // `python -c`, `python - <<EOF` and friends are one-off code, not a step of a job.
      if (!file || file.startsWith('<') || p.args.includes('-c') || p.args.includes('-e')) continue
      label = `${p.program} ${baseName(file)}`
    } else if (SUBCOMMANDS.has(p.program)) {
      const sub = p.args.filter(a => !a.startsWith('-')).slice(0, p.program === 'npx' ? 1 : 2)
      if (p.program === 'npx' && sub[0] && SKIP_PROGRAMS.has(sub[0])) continue
      label = [p.program, ...sub].join(' ')
    }
    return { signature: { key: `bash:${label}`, kind: 'bash', label, item: normalize(command) } }
  }
  return {}
}

type Input = Record<string, unknown>
const str = (v: unknown): string => (typeof v === 'string' ? v : '')

/** The descriptive words of a subagent task, without numbers, names, paths or links. */
function gist(text: string): string {
  return text
    .toLowerCase()
    .replace(/[a-z]+:\/\/\S+/g, ' ')
    .replace(/["'`][^"'`]*["'`]/g, ' ')
    .replace(/\S*[/\\.]\S*/g, ' ')
    .replace(/[^a-z\s]/g, ' ')
    .split(/\s+/)
    .filter(w => w.length > 2)
    .slice(0, 3)
    .join(' ')
}

/** The signature of a tool call, or null for a call that is never an item of a job. */
export function signatureOf(tool: string, input: Input): Signature | BashReading | null {
  switch (tool) {
    case 'Bash':
      return readBash(str(input.command))
    case 'WebFetch': {
      const host = hostOf(str(input.url))
      if (!host) return null
      return { key: `fetch:${host}`, kind: 'fetch', label: `WebFetch on ${host}`, item: str(input.url) }
    }
    case 'Edit': {
      const from = str(input.old_string)
      const to = str(input.new_string)
      if (!from || from.length > 400) return null
      return {
        key: `edit:${hash(`${from}\u0000${to}`)}`,
        kind: 'edit',
        label: 'the same edit',
        item: str(input.file_path),
      }
    }
    case 'Write': {
      const path = str(input.file_path)
      if (!path || isScriptPath(path) || path.endsWith(INDEX_FILE)) return null
      const dir = path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : '.'
      const ext = /\.[A-Za-z0-9]+$/.exec(path)?.[0] ?? ''
      return {
        key: `write:${dir}/*${ext}`,
        kind: 'write',
        label: `writing ${ext || 'files'} into ${baseName(dir)}/`,
        item: path,
      }
    }
    case 'Agent':
    case 'Task': {
      const type = str(input.subagent_type) || 'general-purpose'
      const words = gist(str(input.description) || str(input.prompt))
      if (!words) return null
      return {
        key: `agent:${type}:${words}`,
        kind: 'agent',
        label: `subagents to "${words}"`,
        item: normalize(str(input.prompt)).slice(0, 500),
      }
    }
    default:
      break
  }
  if (!tool.startsWith('mcp__')) return null
  const short = tool.split('__').slice(2).join('__') || tool
  if (/navigate$/i.test(short)) {
    const host = hostOf(str(input.url))
    if (!host) return null
    return { key: `mcp:navigate:${host}`, kind: 'mcp', label: `browsing ${host}`, item: str(input.url) }
  }
  if (MCP_UI.test(short)) return null
  const rest = Object.fromEntries(Object.entries(input).filter(([k]) => !['tool', 'tool_use_id', 'agentId', 'requestMeta', 'consent'].includes(k)))
  return { key: `mcp:${tool}`, kind: 'mcp', label: short.replace(/_/g, ' '), item: JSON.stringify(rest).slice(0, 500) }
}

export const isSignature = (v: Signature | BashReading | null): v is Signature =>
  v !== null && typeof (v as Signature).key === 'string'

/** The script path a Write or Edit lands on, when it is in a library. */
export function scriptWritten(tool: string, input: Input): string | null {
  if (tool !== 'Write' && tool !== 'Edit') return null
  const path = str(input.file_path)
  return isScriptPath(path) ? path : null
}

// ---------------------------------------------------------------------------
// Bulk requests

const NOUNS =
  "videos?|files?|images?|photos?|pictures?|pages?|urls?|links?|transcripts?|transcriptions?|subtitles?|captions?|episodes?|emails?|mails?|rows?|records?|items?|documents?|docs|pdfs?|songs?|tracks?|clips?|repos(?:itories)?|products?|users?|tickets?|issues?|posts?|articles?|screenshots?|thumbnails?|recordings?|podcasts?|invoices?|receipts?|entries|lines|components?|endpoints?|tests?|translations?|slides?|video's|bestanden|foto's|pagina's|afbeeldingen|nummers|liedjes|regels"

const COUNTED = new RegExp(`\\b(\\d{2,}|\\d+\\s*k|dozens|hundreds|thousands|tientallen|honderden)\\s+(?:\\w+\\s+){0,2}(${NOUNS})\\b`, 'i')
const ALL_OF = new RegExp(`\\b(all|every|each|alle|elke|iedere)\\s+(?:of\\s+)?(?:the\\s+|my\\s+|these\\s+|those\\s+|mijn\\s+|de\\s+)?(?:\\w+\\s+){0,2}(${NOUNS})\\b`, 'i')
const BATCH_WORDS = /\b(in bulk|bulk|batch|en masse|one by one|for each|for every|voor elke|voor alle|allemaal)\b/i

/** Why a request reads as bulk work: empty when it does not. */
export function bulkSignals(text: string): string[] {
  const signals: string[] = []
  const urls = text.match(/[a-z]+:\/\/\S+/gi) ?? []
  if (urls.length >= 5) signals.push(`${urls.length} links`)
  const listed = text
    .split('\n')
    .map(l => l.trim())
    .filter(l => /^([-*•]|\d+[.)])\s+\S/.test(l) || /^(\/|~\/|\.\/|[a-z]+:\/\/)\S+$/i.test(l))
  if (listed.length >= 8 && urls.length < 5) signals.push(`a ${listed.length}-item list`)
  const counted = COUNTED.exec(text)
  if (counted) signals.push(`"${normalize(counted[0])}"`)
  const all = ALL_OF.exec(text)
  if (all && !counted) signals.push(`"${normalize(all[0])}"`)
  const batch = BATCH_WORDS.exec(text)
  if (batch && signals.length > 0) signals.push(`"${batch[0]}"`)
  else if (batch && (urls.length >= 2 || listed.length >= 3)) signals.push(`"${batch[0]}"`)
  return signals
}

/** Rough tokens for a step: its call plus what it gave back. */
export const tokensFor = (input: Input, resultText: string): number =>
  Math.ceil((JSON.stringify(input).length + resultText.length) / 4) + 60

export const clip = (s: string, n: number): string => (s.length > n ? `${s.slice(0, n - 1)}…` : s)

const DOC_QUOTE = /^("""|''')/
const DOC_END = /("""|''')$/

/**
 * What a library script does, in a line: its entry in INDEX.md (the builder
 * writes "- `name` — what it does — example"), else the comment at its top
 * (`#`, `//` or `--` lines, or a docstring). Null when neither says.
 */
export function describeScript(path: string, index: string | null, source: string | null): string | null {
  const name = baseName(path)
  const line = index?.split('\n').find(l => l.includes(name))
  if (line) {
    const parts = line.split(/\s+[—–]\s+|\s+-\s+/).map(x => x.trim())
    const what = parts.find((x, i) => i > 0 && x !== '' && !x.includes(name)) ?? ''
    const cleaned = what.replace(/`/g, '').trim()
    if (cleaned) return clip(cleaned, 200)
  }
  if (!source) return null

  const said: string[] = []
  let inDoc = false
  for (const raw of source.split('\n').slice(0, 40)) {
    const l = raw.trim()
    if (inDoc) {
      const body = l.replace(DOC_END, '').trim()
      if (body) said.push(body)
      if (DOC_END.test(l)) break
      continue
    }
    if (l.startsWith('#!') || (l === '' && said.length === 0)) continue
    if (DOC_QUOTE.test(l)) {
      const body = l.replace(DOC_QUOTE, '').replace(DOC_END, '').trim()
      if (body) said.push(body)
      if (l.length > 3 && DOC_END.test(l)) break
      inDoc = true
      continue
    }
    const comment = /^(?:#+|\/\/+|--|\/\*+|\*+)\s?(.*?)(?:\s*\*\/)?$/.exec(l)
    if (!comment || l === '') break
    if (comment[1]?.trim()) said.push(comment[1].trim())
  }
  const text = said.join(' ').replace(/\s+/g, ' ').trim()
  return text ? clip(text, 200) : null
}

/** What a script takes and produces, from its INDEX.md line's "in: … → out: …" part; null when it has none. */
export function chainOf(path: string, index: string | null): string | null {
  const name = baseName(path)
  const line = index?.split('\n').find(l => l.includes(name))
  const m = line ? /\bin:\s*(.+?)\s*(?:→|->)\s*out:\s*(.+?)(?:\s+[—–]\s+|$)/i.exec(line) : null
  return m?.[1] && m[2] ? `${m[1].replace(/`/g, '')} → ${m[2].replace(/`/g, '')}` : null
}
