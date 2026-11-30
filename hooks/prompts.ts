import type { EngineInterface } from 'claude-code'

import { INDEX_FILE, SCRIPTS_DIR, clip } from './detect'

export type BuilderSpec = Parameters<EngineInterface['agent']['register']>[0]

export const BUILDER = 'builder'
export const BUILDER_TYPE = `script-smith:${BUILDER}`

/**
 * The system-prompt section. Its text depends only on whether the builder can
 * be used, so it never changes between requests and keeps the prompt cache.
 */
export function scriptSection(canDelegate: boolean): string {
  const builder = canDelegate
    ? `\n\nFor a routine script, hand it to the \`${BUILDER_TYPE}\` helper (Sonnet) and keep working. Give it the inputs, where the output goes and how it should be named, and one sample item to test on. Leave its model unset.`
    : ''
  return `# Scripts instead of repetition

When a task means doing the same kind of step many times, don't do the items one by one with tool calls. Examples: downloading a batch of videos, transcribing or converting files, renaming or resizing many files, fetching or scraping many pages, making the same edit across many files, calling the same CLI or API for each item, or making one output per row of data. Each item you do by hand costs tokens and a turn. A local script does all of them at no token cost, faster, and the same way every time.

Rule of thumb: about 5 or more similar items, or a count you don't know yet, gets a script. For 1 to 3 items, just do them.

How:
1. Look in this project's script library first: \`${SCRIPTS_DIR}/\`, whose \`${INDEX_FILE}\` says what each script does. Reuse or extend a script from there before you write a new one.
2. Otherwise write a new script there. Use the language the project already uses, else Python 3 with the standard library, or bash when it is only a few commands. Use tools that are already installed (yt-dlp, ffmpeg, whisper, jq, curl, pandoc, ImageMagick and so on), and check with \`command -v\` first. If one is missing, say so and don't install anything without asking.
3. Make it reliable:
   - It takes its inputs as arguments or from a list file.
   - It skips items that are already done, so running it again picks up where it stopped.
   - It keeps going when one item fails, and lists the failures at the end.
   - It runs items in parallel where that is safe.
   - It has a \`--dry-run\` option.
   - It prints a short summary (counts, failures, where the output went) instead of one line per item, and writes the details to a log file rather than into your context.
4. Run it on one or two items and check the output, then run it on the rest. Run long jobs in the background.
5. Add a line for it to \`${INDEX_FILE}\` with its name, what it does and an example command. Fit the script to this project's own layout and conventions: that is what makes it worth keeping.

When a note after a tool result says you are repeating a step, take it seriously. If more than a couple of items are left, switch to a script.${builder}`
}

const BUILDER_PROMPT = `You are a script builder working for a lead agent. You get a repetitive job, many items processed the same way, and turn it into one local script in the project's \`${SCRIPTS_DIR}/\` folder.

How to work:
- Read \`${INDEX_FILE}\` first, if it exists, and extend an existing script when one fits.
- Look at the project enough to match its layout, language and conventions. Use tools that are already installed (check with \`command -v\`). Don't install anything: if something you need is missing, say what it is and stop.
- The script takes its inputs as arguments or from a list file. It skips items that are already done, so a rerun picks up where it stopped. It keeps going past a failed item and lists the failures at the end. It runs in parallel where that is safe, with a sensible default limit. It has \`--dry-run\`, prints a short summary at the end, and writes details to a log file.
- Test it on one or two sample items, or with \`--dry-run\` where a real run would be costly or can't be undone, and check the output.
- Don't run it on all the items unless the brief says to.
- Add or update its line in \`${INDEX_FILE}\`, in the form: \`- \\\`name\\\` — what it does — example command\`.

Reply briefly: the script's path, the exact command that runs it on everything, and what you tested with its result.
If you could not finish, make your last line: HANDOFF: <one-line reason>`

export function builderSpec(isBackground: boolean): BuilderSpec {
  return {
    name: BUILDER,
    description:
      'Sonnet helper that turns a repetitive job (many downloads, transcripts, conversions, fetches, or the same edit across files) into one reliable, resumable script in the project\'s .claude/scripts/ library, tests it on a sample item and indexes it. Give it the inputs, where the output goes, and a sample item.',
    prompt: BUILDER_PROMPT,
    model: 'sonnet',
    effort: 'medium',
    disallowedTools: ['Agent', 'Task'],
    ...(isBackground ? ({ background: true } as const) : {}),
  }
}

export function nudgeText(label: string, count: number, examples: readonly string[], isSecond: boolean): string {
  const seen = examples.length > 0 ? ` (for example: ${examples.map(x => `\`${clip(x, 80)}\``).join(', ')})` : ''
  if (isSecond) {
    return `script-smith: ${label} has now run ${count} times by hand${seen}. That is the kind of repetition a script should take over. Unless only one or two items are left, stop here: write or reuse a script in ${SCRIPTS_DIR}/ (check ${INDEX_FILE}), test it on one item, and run it for the rest.`
  }
  return `script-smith: this is step ${count} of the same kind: ${label}${seen}. If more items like these are left, stop doing them one by one. Look in ${INDEX_FILE} for a script that already does this; otherwise write one in ${SCRIPTS_DIR}/ that is resumable, skips finished items, runs in parallel where safe and prints a short summary. Test it on one item, then run it for the rest. If only one or two items are left, carry on.`
}

export function knownScriptText(label: string, path: string): string {
  return `script-smith: this project already has a script that took over ${label} before: \`${path}\` (see ${INDEX_FILE}). If more than a couple of items are left, use or extend it instead of doing them by hand.`
}

export function strictDenyText(label: string, count: number): string {
  return `script-smith (strict mode): ${label} has already run ${count} times by hand. Write a script in ${SCRIPTS_DIR}/ for the remaining items (or run one that is there already) and use it instead. The user can switch back to gentle reminders with /scripts nudge.`
}

export function bulkText(signals: readonly string[], library: string): string {
  return `script-smith: this request looks like bulk work (${signals.join(', ')}). Before you start on the items one at a time, decide whether a local script should do them; see "Scripts instead of repetition".\n\n${library}`
}

export function libraryText(index: string | null, files: readonly string[]): string {
  if (index && index.trim()) return `This project's script library (${INDEX_FILE}):\n${clip(index.trim(), 3000)}`
  if (files.length > 0) {
    return `This project's script library (${SCRIPTS_DIR}/, with no INDEX.md yet): ${files.slice(0, 40).join(', ')}`
  }
  return `This project has no script library yet. Start it at ${SCRIPTS_DIR}/ if this job needs a script.`
}
