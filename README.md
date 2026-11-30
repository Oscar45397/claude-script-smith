# script-smith

A Claude Code mod that stops Claude from doing the same step over and over by hand. When a job means many similar items (downloading a batch of videos, transcribing files, converting images, scraping pages, the same edit across many files, one API or CLI call per row), Claude writes a **local script** for it instead. The script runs every item at no token cost, faster and the same way each time, and it stays in the project for next time.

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

This repository is private. Installing needs read access to it on GitHub, and a git credential for github.com on your machine (an SSH key, or `gh auth login` then `gh auth setup-git`). The install never prompts for one.

Requires Claude Code 2.1.330 or newer: older versions cannot run a mod's hooks module.

## Which language the scripts are in

No language is fixed. Claude uses the language the project already uses: a Node project gets JavaScript or TypeScript, a Python project gets Python. In a folder with no clear language it uses Python 3 with only the standard library, or bash when the job is just a few commands. Scripts call the tools already on your machine (yt-dlp, ffmpeg, whisper, jq, curl, pandoc, ImageMagick and so on) and install nothing without asking.

## What it does

- **A system-prompt rule**: 5 or more similar items, or an unknown count, gets a script. The script lives in the project's `.claude/scripts/` and is listed in `.claude/scripts/INDEX.md`. It is resumable, skips finished items, keeps going past failures, runs in parallel where safe, has `--dry-run`, and prints a short summary instead of per-item output. Claude tests it on one item, then runs the rest. The text never changes between requests, so it keeps the prompt cache.
- **Spotting bulk requests**: a prompt with 5 or more links, a long list, "50 videos", "all the transcripts", "for each file" and the like gets the project's script library attached before Claude starts on the items.
- **Spotting repetition while it works**: each tool call gets a signature: the program for shell commands (`yt-dlp`, `ffmpeg`, `whisper`, `gh issue create`, `python convert.py`), the host for web fetches and browsing, the exact edit for edits, the folder and extension for file writes, the tool for MCP calls, and the task for subagents. After 4 distinct items of the same kind (a bit more for writes and fetches), Claude is told, right after the tool result, to switch to a script. Retries of the same call, and exploring, building and testing (`ls`, `grep`, `git`, `npm test`), don't count. Commands that already loop (`for`, `xargs`, `parallel`) count as batched.
- **Learning for each project**: when a script in `.claude/scripts/` is written or run after a nudge, the mod links that kind of step to that script for this project folder. Next time the same kind of step comes up there, even once, Claude is pointed to the existing script. That is how it gets specific to one codebase over time.
- **A builder helper**: `script-smith:builder` (Sonnet). It writes and tests the script and adds it to the index while the lead keeps working.
- **A line above the prompt**: scripts made and run, repeats caught, and the estimated tokens that went to repeated steps, with Details and Off buttons.
- **A details pane**: click the line, its Details button, or run `/scripts details`. It shows:
  - **Where the tokens went**: a bar per repeated step with its share of the tokens spent doing it again by hand.
  - **Repeats caught**: for each one, the step, how many different items were done by hand and whether by Claude or a subagent, when, what came of it (still counting, asked for a script, pointed to a known script, taken over by a script, or refused in strict mode), and up to three of the actual calls.
  - **Scripts**: each script written or run this session, what it does (its line in `INDEX.md`, or else the comment at its top), how often it ran, and which repeated steps it took over.

## Commands

| Command | Does |
| --- | --- |
| `/scripts` | Status for this session and project |
| `/scripts details` | Open the details pane |
| `/scripts on` / `off` | Turn it on or off |
| `/scripts nudge` | Remind Claude, and let it decide (the default) |
| `/scripts strict` | After 3× the threshold, refuse more of the same step by hand until a script is used |
| `/scripts threshold <n>` | Similar steps before the first nudge (2 to 50, default 4) |
| `/scripts list` | This project's known scripts, and the steps they took over |
| `/scripts forget` | Forget this project's links (the script files stay) |
| `/scripts reset` | Reset this session's stats |

## Files

- `hooks/register.tsx`: the hooks (system prompt, prompts, tool calls, the builder, the band, the details pane, `/scripts`)
- `hooks/detect.ts`: tool-call signatures, bulk-request signals, thresholds, script descriptions
- `hooks/prompts.ts`: the system-prompt rule, the nudges and the builder's instructions
- `tests/smith.test.ts`: run with `claude plugin test .`

