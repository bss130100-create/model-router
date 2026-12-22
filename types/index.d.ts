/** How hard Claude thinks, from cheapest to most thorough. */
export type ModelRouterLevel = 'low' | 'medium' | 'high' | 'xhigh' | 'max'

/** The levels the rating model picks from. Max runs only when the person asks for it. */
export type ModelRouterRated = Exclude<ModelRouterLevel, 'max'>

/** The model that reads each message and rates it. */
export type ModelRouterClassifier = {
  model: string
  effort: ModelRouterLevel
  timeoutMs: number
  /** How many earlier messages it reads, so "yes, do it" is understood. */
  contextMessages: number
}

/** The level of the job the person asked for. */
export type ModelRouterPick = {
  level: ModelRouterLevel
  /** Rated by the model, forced with a #tag, or used because the rating failed. */
  by: 'rated' | 'tag' | 'error'
  /** Whether the running turn is one the person did not start. */
  isCarried: boolean
  /** The rating model's reason: shown, never written to the meter. */
  why: string
  /** Why the newest message could not be rated; null when it was. */
  failure: string | null
}

/** Why a turn ran at its level, as the meter writes it. */
export type ModelRouterWhy = 'rated' | 'tag' | 'stepped up' | 'thread' | 'carried' | 'error'

/** Each failing check: how often it failed in a row, and how many turns ended since it last ran. */
export type ModelRouterFailing = Record<string, { fails: number; idle: number }>

declare module 'claude-code' {
  interface PluginState {
    'model-router': {
      pick: Shaped<ModelRouterPick | null>
      failing: Shaped<ModelRouterFailing>
      isOff: boolean
    }
  }
}
