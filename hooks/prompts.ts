import type { EngineInterface } from 'claude-code'

import { INDEX_FILE, SCRIPTS_DIR, SHARED_DIR, SHARED_INDEX, clip } from './detect'

export type BuilderSpec = Parameters<EngineInterface['agent']['register']>[0]

export const BUILDER = 'builder'
export const BUILDER_TYPE = `script-smith:${BUILDER}`

/** Which library a script belongs in: the same words for the lead and the builder. */
const WHERE = `Two libraries, each with an INDEX.md that says what every script does:
- The shared library, \`${SHARED_DIR}/\`, used by every project on this machine. General tools that don't depend on any one project go here: downloading from links, transcribing or converting media, resizing images, fetching or scraping pages, renaming files by a pattern.
- This project's library, \`${SCRIPTS_DIR}/\`. Scripts that use this project's own layout, data, config or code go here.
Look in both before writing anything, and reuse or extend what is there. A script in one library may call one in the other.`

/** How every script must behave so scripts chain: the same words for the lead and the builder. */
const CONTRACT = `- Inputs come as arguments, or one per line from a list file, or from stdin when the input is \`-\`. That way one script's output can be piped into the next.
- \`--print-outputs\` prints only what it produced, one path or URL per line on stdout, including items that were already done, and moves its summary to stderr. So \`download.sh links.txt --print-outputs | transcribe.sh -\` chains two scripts.
- It skips items that are already done, so running it again picks up where it stopped.
- It keeps going when one item fails, lists the failures at the end, and exits non-zero if any failed.
- It runs items in parallel where that is safe, with a sensible default limit.
- It has a \`--dry-run\` option.
- By default it prints a short summary (counts, failures, where the output went) instead of one line per item, and writes the details to a log file rather than into your context.
- Keep each script to one kind of step (download, or transcribe, or convert) and chain them, instead of one script doing everything: small scripts get reused across jobs and projects.`

const INDEX_LINE = '"- `name` — what it does — in: <what it takes> → out: <what it produces> — example command"'

/**
 * The system-prompt section. Its text depends only on whether the builder can
 * be used, so it never changes between requests and keeps the prompt cache.
 */
export function scriptSection(canDelegate: boolean): string {
  const builder = canDelegate
    ? `\n\nFor a routine script, hand it to the \`${BUILDER_TYPE}\` helper (Sonnet) as soon as you know the step will repeat, and keep working on the rest of the job meanwhile. Give it the inputs, where the output goes and how it should be named, and one sample item to test on. Leave its model unset.`
    : ''
  return `# Scripts instead of repetition

When a task means doing the same kind of step many times, don't do the items one by one with tool calls. Examples: downloading a batch of videos, transcribing or converting files, renaming or resizing many files, fetching or scraping many pages, making the same edit across many files, calling the same CLI or API for each item, or making one output per row of data. Each item you do by hand costs tokens and a turn. A local script does all of them at no token cost, faster, and the same way every time.

Rule of thumb: about 5 or more similar items, or a count you don't know yet, gets a script. For 1 to 3 items, just do them.

Decide before the first item, not after the repeats. If you already know a step will run many times (the request lists the items, you can see from the files or data that there are many, or your own plan calls for the same command, edit or call again and again), make the script first, or hand it to the builder to write in the background, instead of doing items by hand until a reminder or a pile of tool results tells you to. Never wait out the repetitions: the reminders after a tool result are only a fallback for repetition you did not see coming. Run the first item or two through the script as its test, then the rest.

${WHERE}

How:
1. Reuse or extend a script from either library first. For a job of several steps, chain existing scripts with pipes before writing anything new.
2. Otherwise write a new script, before the first item when you know up front that the step repeats, in the library it belongs in. Use the language the project already uses, else Python 3 with the standard library, or bash when it is only a few commands. Shared scripts must not depend on the project they were made in. Use tools that are already installed (yt-dlp, ffmpeg, whisper, jq, curl, pandoc, ImageMagick and so on), and check with \`command -v\` first. If one is missing, say so and don't install anything without asking.
3. Make it reliable and chainable:
${CONTRACT}
4. Run it on one or two items and check the output, then run it on the rest. Run long jobs in the background.
5. Add a line for it to its library's INDEX.md, in the form ${INDEX_LINE}.

When a note after a tool result says you are repeating a step, take it seriously. If more than a couple of items are left, switch to a script. Better still, never need that note: spot the repetition in the plan and script it first.${builder}`
}

const BUILDER_PROMPT = `You are a script builder working for a lead agent. You get a repetitive job, many items processed the same way, and turn it into a local script.

${WHERE}

How to work:
- Read both INDEX.md files first, where they exist. Extend an existing script when one fits, and chain existing scripts with pipes before writing a new one.
- Put a new script in the library it belongs in. A shared script must not depend on this project: no project paths, config or names in it. Look at the project only as much as a project script needs to match its layout, language and conventions.
- Use tools that are already installed (check with \`command -v\`). Don't install anything: if something you need is missing, say what it is and stop.
- Make it behave like this:
${CONTRACT}
- Test it on one or two sample items, or with \`--dry-run\` where a real run would be costly or can't be undone, and check the output. Test \`--print-outputs\` too.
- Don't run it on all the items unless the brief says to.
- Add or update its line in its library's INDEX.md, in the form ${INDEX_LINE}.

Reply briefly: the script's path and which library, the exact command that runs it on everything (piped with others when it chains), and what you tested with its result.
If you could not finish, make your last line: HANDOFF: <one-line reason>`

export function builderSpec(isBackground: boolean): BuilderSpec {
  return {
    name: BUILDER,
    description: `Sonnet helper that turns a repetitive job (many downloads, transcripts, conversions, fetches, or the same edit across files) into a reliable, resumable, chainable script, in the shared library (${SHARED_DIR}/) for general tools or the project's ${SCRIPTS_DIR}/ for project-specific ones. It tests it on a sample item and indexes it. Give it the inputs, where the output goes, and a sample item.`,
    prompt: BUILDER_PROMPT,
    model: 'sonnet',
    effort: 'medium',
    disallowedTools: ['Agent', 'Task'],
    ...(isBackground ? ({ background: true } as const) : {}),
  }
}

export function nudgeText(label: string, count: number, examples: readonly string[], isSecond: boolean): string {
  const seen = examples.length > 0 ? ` (for example: ${examples.map(x => `\`${clip(x, 80)}\``).join(', ')})` : ''
  const libraries = `${SHARED_INDEX} and ${INDEX_FILE}`
  if (isSecond) {
    return `script-smith: ${label} has now run ${count} times by hand${seen}. That is the kind of repetition a script should take over. Unless only one or two items are left, stop here: reuse a script from ${libraries}, or write one in the library it belongs in, test it on one item, and run it for the rest.`
  }
  return `script-smith: this is step ${count} of the same kind: ${label}${seen}. If more items like these are left, stop doing them one by one. Look in ${libraries} for a script that already does this; otherwise write one, in ${SHARED_DIR}/ if it is a general tool or ${SCRIPTS_DIR}/ if it is specific to this project, that is resumable, chainable, skips finished items, runs in parallel where safe and prints a short summary. Test it on one item, then run it for the rest. If only one or two items are left, carry on.`
}

export function knownScriptText(label: string, path: string, isShared: boolean): string {
  const where = isShared ? `the shared library has a script that took over ${label} before, in another project or this one` : `this project already has a script that took over ${label} before`
  return `script-smith: ${where}: \`${path}\` (see ${isShared ? SHARED_INDEX : INDEX_FILE}). If more than a couple of items are left, use or extend it instead of doing them by hand.`
}

export function strictDenyText(label: string, count: number): string {
  return `script-smith (strict mode): ${label} has already run ${count} times by hand. Reuse a script from ${SHARED_INDEX} or ${INDEX_FILE}, or write one for the remaining items, and use it instead. The user can switch back to gentle reminders with /scripts nudge.`
}

export function bulkText(signals: readonly string[], library: string): string {
  return `script-smith: this request looks like bulk work (${signals.join(', ')}). Before you start on the items one at a time, decide whether a local script should do them, or several chained, and if so make it first (or hand it to the builder in the background) rather than doing items by hand to find out; see "Scripts instead of repetition".\n\n${library}`
}

export type LibraryListing = { index: string | null; files: readonly string[] }

/** What both libraries hold, for a bulk request's context. */
export function libraryText(project: LibraryListing, shared: LibraryListing): string {
  const one = (name: string, dir: string, index: string, l: LibraryListing, budget: number): string => {
    if (l.index && l.index.trim()) return `${name} (${index}):\n${clip(l.index.trim(), budget)}`
    if (l.files.length > 0) return `${name} (${dir}/, with no INDEX.md yet): ${l.files.slice(0, 40).join(', ')}`
    return `${name} (${dir}/) is empty.`
  }
  return [
    one('The shared script library', SHARED_DIR, SHARED_INDEX, shared, 2000),
    one("This project's script library", SCRIPTS_DIR, INDEX_FILE, project, 2000),
  ].join('\n\n')
}
