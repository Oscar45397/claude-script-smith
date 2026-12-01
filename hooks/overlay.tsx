import type { EngineInterface } from 'claude-code'

import type { SmithSettings, SmithStats } from '../types'
import { CARD_ID, CARD_TTL, applyOverlay, buildCard, hidesBand, optionsFrom, overlayValues, scriptsOf } from './card'
import type { LibraryScript } from './card'
import { SCRIPTS_DIR } from './detect'

/**
 * The overlay add-on: a "Script library" card under the claude-overlay panel.
 * It reads the two INDEX.md files, writes ~/.claude/overlay/addons/script-smith.json
 * and reads script-smith.settings.json for the user's choices (docs/ADDONS.md).
 * It does nothing when the overlay's folder is not there.
 */

export type CardMemory = {
  last: string
  at: number
  /** The overlay's saved choices as seen at the last update (see applyOverlay). */
  seen: Record<string, unknown>
  /** When the band check last ran, and what it found. */
  checkedAt: number
  isShowing: boolean
}

export const newCardMemory = (): CardMemory => ({ last: '', at: 0, seen: {}, checkedAt: 0, isShowing: false })

/** The card is rewritten at least this often while its content stands, well inside its ttl. */
const REFRESH_MS = (CARD_TTL / 6) * 1000

/** The overlay rewrites state.json when something changes; one older than this is taken to be a closed overlay. */
export const STATE_STALE_S = 120

/** How long a band check stands: the band is drawn often, the files are read rarely. */
const CHECK_MS = 5000

async function overlayDir($: EngineInterface): Promise<string | null> {
  try {
    const home = (await $.env.get('HOME')) || (await $.env.get('USERPROFILE'))
    return home ? `${home}/.claude/overlay` : null
  } catch {
    return null
  }
}

/** Whether the overlay is running: its state.json is there, parses, and was written recently. False on any doubt. */
async function isOverlayRunning($: EngineInterface, base: string): Promise<boolean> {
  try {
    const raw = await $.fs.read(`${base}/state.json`)
    const updated = (JSON.parse(typeof raw === 'string' ? raw : '') as { updated?: unknown }).updated
    if (typeof updated !== 'number' || !Number.isFinite(updated)) return false
    return (await $.clock.now()) / 1000 - updated <= STATE_STALE_S
  } catch {
    return false
  }
}

function parse(raw: string | null): Record<string, unknown> {
  try {
    const v = raw ? JSON.parse(raw) : {}
    return typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : {}
  } catch {
    // A settings file mid-write or hand-edited wrongly reads as the defaults.
    return {}
  }
}

async function text($: EngineInterface, path: string): Promise<string | null> {
  try {
    if (!(await $.fs.exists(path))) return null
    const t = await $.fs.read(path)
    return typeof t === 'string' ? t : null
  } catch {
    return null
  }
}

async function library($: EngineInterface, dir: string, isShared: boolean): Promise<LibraryScript[]> {
  const index = await text($, `${dir}/INDEX.md`)
  let files: { name: string; mtimeMs?: number }[] = []
  try {
    if (await $.fs.exists(dir)) {
      files = (await $.fs.list(dir)).filter(f => f.kind === 'file').map(f => ({ name: f.name, mtimeMs: f.mtimeMs }))
    }
  } catch {
    files = []
  }
  return scriptsOf(index, files, isShared)
}

/**
 * Writes the card when its content changed or it is getting old, and takes the overlay's
 * choices for script-smith's own settings (`change` applies and stores them). Never throws.
 */
export async function refreshCard(
  $: EngineInterface,
  memory: CardMemory,
  stats: SmithStats,
  settings: SmithSettings,
  change: (next: SmithSettings) => Promise<unknown>,
): Promise<void> {
  try {
    const base = await overlayDir($)
    if (!base || !(await $.fs.exists(base))) return
    const home = base.slice(0, -'/.claude/overlay'.length)
    const settingsPath = `${base}/addons/${CARD_ID}.settings.json`
    let saved = parse(await text($, settingsPath))
    if (await isOverlayRunning($, base)) {
      // The overlay is open, so its choices count. The latest change wins: one made in the overlay is
      // taken here, one made with /scripts is written back to the overlay's file.
      const applied = applyOverlay(settings, saved, memory.seen)
      if (applied.next !== settings) {
        await change(applied.next)
        settings = applied.next
      }
      const shown = overlayValues(settings)
      const synced: Record<string, unknown> = { ...saved, mode: shown.mode }
      if (shown.threshold === null) delete synced.threshold
      else synced.threshold = shown.threshold
      if (JSON.stringify(synced) !== JSON.stringify(saved)) {
        await $.fs.write(settingsPath, JSON.stringify(synced))
        saved = synced
      }
      memory.seen = applyOverlay(settings, saved, {}).seen
    }
    const cwd = await $.session.cwd()
    const shared = await library($, `${home}/${SCRIPTS_DIR}`, true)
    const project = cwd && cwd !== home ? await library($, `${cwd}/${SCRIPTS_DIR}`, false) : []
    const card = buildCard([...shared, ...project], optionsFrom(saved), stats)
    const body = JSON.stringify(card)
    const now = await $.clock.now()
    if (body === memory.last && now - memory.at < REFRESH_MS) return
    await $.fs.write(`${base}/addons/${CARD_ID}.json`, body)
    memory.last = body
    memory.at = now
  } catch (error) {
    $.ui.log(`script-smith: the overlay card was not written (${String(error)})`, { to: 'debug' })
  }
}

/**
 * Whether the overlay is showing the card, so the band above the prompt can stay away: the card was
 * written, the overlay is running, and the "Prompt band" setting is on its default (hide). Any doubt
 * (a missing or broken file, an old state.json) says no, and the band is drawn. Checked every few seconds.
 */
export async function isCardShowing($: EngineInterface, memory: CardMemory): Promise<boolean> {
  try {
    const now = await $.clock.now()
    if (now - memory.checkedAt < CHECK_MS && memory.checkedAt > 0) return memory.isShowing
    memory.checkedAt = now
    memory.isShowing = false
    if (memory.last === '') return false
    const base = await overlayDir($)
    if (!base || !(await isOverlayRunning($, base))) return false
    if (!(await $.fs.exists(`${base}/addons/${CARD_ID}.json`))) return false
    const saved = parse(await text($, `${base}/addons/${CARD_ID}.settings.json`))
    memory.isShowing = hidesBand(saved)
    return memory.isShowing
  } catch {
    return false
  }
}

/** Takes the card down (the session ended). Never throws. */
export async function removeCard($: EngineInterface, memory: CardMemory): Promise<void> {
  try {
    const base = await overlayDir($)
    const path = base ? `${base}/addons/${CARD_ID}.json` : null
    // An empty card file has no title, so the overlay skips it: that is how a card goes away from here.
    if (path && (await $.fs.exists(path))) await $.fs.write(path, '{}')
    memory.last = ''
    memory.isShowing = false
  } catch {
    // Nothing to take down.
  }
}
