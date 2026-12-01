# script-smith

A Claude Code mod that stops Claude from doing the same step over and over by hand. When a job means many similar items (downloading a batch of videos, transcribing files, converting images, scraping pages, the same edit across many files, one API or CLI call per row), Claude writes a **local script** for it instead. The script runs every item at no token cost, faster and the same way each time, and it stays for next time: general tools in a **shared library** every project uses, project-specific ones in the project. Scripts are small and **chain with pipes**, so a download script and a transcribe script built months apart in different repos combine into one job.

It works alongside [model-router](https://github.com/Oscar45397/claude-model-router): the router picks which model does the work, and script-smith keeps repetitive work off any model.

## Install

At the prompt of a terminal Claude Code session:

```
/plugin install script-smith --marketplace Oscar45397/claude-script-smith
```

Answer `y` to add the marketplace, then pick a scope (user scope loads it in every session).

From a shell:

```
claude plugin install script-smith --marketplace Oscar45397/claude-script-smith
```

In the desktop app, where `/plugin` does not run: click + next to the prompt box, then Plugins, Add marketplace with `Oscar45397/claude-script-smith`, then Add plugin.

The repository is public, so installing needs no GitHub account or credentials, only `git` on your machine.

Requires Claude Code 2.1.330 or newer: older versions cannot run a mod's hooks module.

## Which language the scripts are in

No language is fixed. Claude uses the language the project already uses: a Node project gets JavaScript or TypeScript, a Python project gets Python. In a folder with no clear language it uses Python 3 with only the standard library, or bash when the job is just a few commands. Scripts call the tools already on your machine (yt-dlp, ffmpeg, whisper, jq, curl, pandoc, ImageMagick and so on) and install nothing without asking.

## Two libraries

- **Shared**, `~/.claude/scripts/`, with its own `INDEX.md`: tools that don't depend on any one project, like downloading from links, transcribing or converting media, resizing images, fetching pages. A script made here in one repo is found and suggested in every other.
- **Per project**, `.claude/scripts/` in the project, with its `INDEX.md`: scripts that use that project's own layout, data, config or code.

Claude looks in both before writing anything. The builder decides where a new script belongs, and a shared script may not contain anything from the project it was made in.

## Scripts that chain

Every script follows the same contract, so they pipe together:

- Inputs as arguments, one per line from a list file, or from stdin when the input is `-`.
- `--print-outputs` prints only what it produced (one path or URL per line, already-done items included) and moves the summary to stderr.
- Resumable, keeps going past failures (exit code non-zero if any failed), parallel where safe, `--dry-run`, a short summary by default with details in a log file.
- One kind of step per script.

So `bash ~/.claude/scripts/download_audio.sh links.txt --print-outputs | python3 ~/.claude/scripts/transcribe.py -` runs a two-step job, and rerunning it only does what is left. Each `INDEX.md` line says what a script takes and makes (`in: links → out: .mp3 files`), so Claude can see which scripts fit together.

## What it does

- **A system-prompt rule**: 5 or more similar items, or an unknown count, gets a script, in the library it belongs in and following the contract above. When Claude already knows a step will repeat (the request lists the items, or its own plan calls for the same step again and again), it makes the script first, or has the builder write it in the background, instead of doing items by hand and waiting for a reminder. Claude reuses or chains existing scripts first, tests a new one on one item, then runs the rest. The text never changes between requests, so it keeps the prompt cache.
- **Spotting bulk requests**: a prompt with 5 or more links, a long list, "50 videos", "all the transcripts", "for each file" and the like gets both script libraries attached before Claude starts on the items.
- **Spotting repetition while it works**: each tool call gets a signature: the program for shell commands (`yt-dlp`, `ffmpeg`, `whisper`, `gh issue create`, `python convert.py`), the host for web fetches and browsing, the exact edit for edits, the folder and extension for file writes, the tool for MCP calls, and the task for subagents. After 4 distinct items of the same kind (a bit more for writes and fetches), Claude is told, right after the tool result, to switch to a script. Retries of the same call, and exploring, building and testing (`ls`, `grep`, `git`, `npm test`), don't count. Commands that already loop (`for`, `xargs`, `parallel`) count as batched.
- **Learning**: when a script is written or run after a nudge, the mod links that kind of step to it: for every project when the script is in the shared library, for this project folder when it is the project's. Next time the same kind of step comes up, even once, Claude is pointed to the existing script. A piped chain counts as a run of each script in it.
- **A builder helper**: `script-smith:builder` (Sonnet). It writes and tests the script and adds it to the index while the lead keeps working.
- **A line above the prompt**: scripts made and run, repeats caught, and the estimated tokens that went to repeated steps, with Details and Off buttons.
- **A short summary**: `/scripts` prints the session in a few lines, like `/usage`: the totals, the three steps that cost the most tokens with a bar and share each, and the settings.
- **A details pane**: click the line, its Details button, or run `/scripts details`. Close it with its Close button, Escape, or `/scripts close`. It shows:
  - **Where the tokens went**: a bar per repeated step with its share of the tokens spent doing it again by hand.
  - **Repeats caught**: for each one, the step, how many different items were done by hand and whether by Claude or a subagent, when, what came of it (still counting, asked for a script, pointed to a known script, taken over by a script, or refused in strict mode), and up to three of the actual calls.
  - **Scripts**: each script written or run this session, which library it is in, what it does (its line in `INDEX.md`, or else the comment at its top), what it takes and produces, how often it ran, and which repeated steps it took over.

## Commands

| Command | Does |
| --- | --- |
| `/scripts` | A short summary of this session, like `/usage` |
| `/scripts status` | Settings, and the scripts known in both libraries |
| `/scripts details` | Open the details pane |
| `/scripts close` | Close the details pane |
| `/scripts on` / `off` | Turn it on or off |
| `/scripts nudge` | Remind Claude, and let it decide (the default) |
| `/scripts strict` | After 3× the threshold, refuse more of the same step by hand until a script is used |
| `/scripts threshold <n>` | Similar steps before the first nudge (2 to 50, default 4) |
| `/scripts list` | Known scripts in both libraries, and the steps they took over |
| `/scripts forget` | Forget this project's links (the script files stay) |
| `/scripts forget shared` | Forget the shared library's links (the script files stay) |
| `/scripts reset` | Reset this session's stats |

## Overlay add-on

With the [claude-overlay](https://github.com/Oscar45397/claude-overlay) desktop panel running, script-smith adds a **Script library** card under it: how many scripts the shared (`~/.claude/scripts/`) and project libraries hold, the three newest with what each does (from `INDEX.md`, newest by file time), and this session's made, runs and repeats caught. It uses the overlay's add-on files (`~/.claude/overlay/addons/script-smith.json`, see its `docs/ADDONS.md`), needs nothing installed, and does nothing when the overlay folder is not there.

- **Starts and stops with the session**: the card is written when a session starts and after each of Claude's turns, with a 30 minute lifetime, and taken down when the session ends. Several sessions share the one card; whichever wrote last wins.
- **The band stays away while the card shows.** The line above the prompt (`🛠 Scripts: …`, and the "nudges are off" line) is not drawn while the overlay is running (its `state.json` was written in the last 2 minutes) and the card was written. If `state.json` is missing, broken or old, or the card was not written, the band is drawn as before. The overlay does not tell add-ons when a card is switched off in its settings, so then the band stays hidden: set **Prompt band** to Show.
- **Settings in the overlay** (Settings > Add-ons > Script library):

  | Overlay setting | Choices | Is |
  | --- | --- | --- |
  | Script nudges | Off, Nudge, Strict | `/scripts off`, `nudge`, `strict` |
  | Nudge after | 3, 4, 6, 8, 12 steps | `/scripts threshold <n>` |
  | Library shown | Both, Shared, This project | what the card counts |
  | Prompt band | Hide, Show | whether the band hides while the card shows (default Hide) |

- **Which setting wins**: the latest change. While the overlay is running, a choice made in its settings is applied (and stored like a `/scripts` change) the next time the card updates, within a turn. A `/scripts` command is written back to the overlay's `script-smith.settings.json`, so the panel shows it. At the start of a session the overlay's saved choices apply when the overlay is running; with the overlay closed its file is ignored and the stored `/scripts` settings stand, then the built-in defaults (nudge, threshold 4). A threshold set with `/scripts` that is not one of the overlay's choices (say 7) stays in force and shows as the overlay's default.

## Files

- `hooks/register.tsx`: the hooks (system prompt, prompts, tool calls, the builder, the band, the details pane, `/scripts`)
- `hooks/detect.ts`: tool-call signatures, bulk-request signals, thresholds, script descriptions, library paths
- `hooks/prompts.ts`: the system-prompt rule, the libraries, the chaining contract, the nudges and the builder's instructions
- `hooks/card.ts`, `hooks/overlay.tsx`: the overlay add-on card, its settings and the band check
- `tests/smith.test.ts`, `tests/overlay.test.ts`: run with `claude plugin test .`

## License

MIT. See [LICENSE](LICENSE).
