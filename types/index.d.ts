/** `nudge` tells Claude after a repeated step; `strict` also refuses the step once it has run far too often by hand. */
export type SmithMode = 'nudge' | 'strict'

export type SmithSettings = {
  enabled: boolean
  mode: SmithMode
  /** How many similar steps by hand before the first nudge (scaled per kind of step). */
  threshold: number
}

export type SmithStats = {
  /** Repeated steps Claude was nudged about this session. */
  caught: number
  /** Scripts written or edited in .claude/scripts/ this session. */
  made: number
  /** Runs of a .claude/scripts/ script this session. */
  runs: number
  /** Requests that looked like bulk work when they came in. */
  bulk: number
  /** Estimated tokens that went to repeated by-hand steps (their calls and results). */
  tokensOnRepeats: number
}

/** A script in a project's library, as the mod saw it written or run. */
export type SmithScript = {
  /** Relative to the project folder when it is inside it. */
  path: string
  at: number
  runs: number
}

/** What the mod remembers per project folder, across sessions. */
export type SmithProject = {
  scripts: SmithScript[]
  /** A kind of repeated step (its signature key) → the script that took it over. */
  links: Record<string, string>
}

/** What became of a repeated step: still counting, nudged, pointed to a known script, taken over, or refused. */
export type SmithOutcome = 'counting' | 'nudged' | 'nudged-again' | 'pointed' | 'script' | 'refused'

/** One run of the same kind of step done by hand this session, for the details pane. */
export type SmithRepeat = {
  id: string
  label: string
  kind: string
  /** Who did it: the lead or a subagent. */
  where: 'lead' | 'subagent'
  /** Distinct items done by hand. */
  count: number
  /** The step count at which the first nudge comes. */
  nudgeAt: number
  /** Estimated tokens its by-hand steps took, after the first. */
  tokens: number
  /** Up to three of the actual calls, clipped. */
  examples: string[]
  firstAt: number
  lastAt: number
  outcome: SmithOutcome
  /** The script that took it over, or that it was pointed to. */
  script: string | null
}

/** A library script written or run this session, for the details pane. */
export type SmithSessionScript = {
  path: string
  /** Written or edited this session (not only run). */
  isMade: boolean
  runs: number
  at: number
  /** Labels of the repeated steps it took over. */
  tookOver: string[]
  /** In the shared library (~/.claude/scripts/) rather than the project's. */
  isShared: boolean
}

declare module 'claude-code' {
  interface PluginState {
    'script-smith': {
      settings: SmithSettings
      stats: SmithStats
      /** The last thing the mod did, for the band above the prompt. */
      last: string | null
      repeats: Shaped<SmithRepeat[]>
      sessionScripts: Shaped<SmithSessionScript[]>
    }
  }
}
