import type { ModelRouterClassifier, ModelRouterLevel, ModelRouterRated } from '../types'

// EDIT THIS FILE to tune the router.
//
// Before each message runs, a small fast model (the CLASSIFIER) reads it with
// the last few messages and picks one of the LEVELS. That is the effort Claude
// answers with. The thread's own effort setting is the ceiling.
//
// Override it: type #low, #medium, #high, #xhigh or #max anywhere in a message.

/** What the classifier reads to recognise each level. Plain English. */
export const LEVELS: Record<ModelRouterRated, string> = {
  low: 'Thanks, chit-chat, a yes/no answer, or a question about status or settings (are you done, are you stuck, is it on, which one is active), and the assistant has nothing left to do.',
  medium:
    'All normal coding: add, build or change features, one or many, of any kind, with tests; visual changes; a bug with a known cause. Also: explain what something is or how it works, summarize, translate, give ideas or an opinion, set something up, run a check, start a task or a thread.',
  high: 'The user asks to make a plan, review something, write test cases, or compare options before a decision; to find the cause of a crash or bug nobody understands yet; to solve a tricky design or architecture problem; or to write or check code that protects something (login, permissions, encryption, secrets).',
  xhigh: 'The user says the same problem is still there after a fix for it was tried and failed.',
}

export const CLASSIFIER: ModelRouterClassifier = {
  model: 'haiku',
  effort: 'low',
  timeoutMs: 8000,
  contextMessages: 6,
}

// Used when the rating fails, and the least for a turn you did not start (a
// background task finishing, a PR event): such a turn usually does real work.
export const DEFAULT_LEVEL: ModelRouterRated = 'medium'

// Helper agents of these types only read files, so they run on a cheap model.
export const READ_ONLY_AGENTS: readonly string[] = ['Explore']
export const HELPER: { model: string; effort: ModelRouterLevel } = { model: 'claude-haiku-5-5', effort: 'low' }

// Commands that count as a check, matched at the start of a command, after what
// only launches it (`timeout 60`, `xvfb-run -a`, `uv run --with x`). When the
// same one fails twice, the next turn runs one level higher.
export const CHECKS: readonly RegExp[] = [
  /^(?:[\w./-]*\/)?(?:python[\d.]* (?:-[^m\s]\S* (?:[^-\s]\S* )?)*-m )?(?:pytest|unittest|pyright|mypy)(?![\w-])/,
  /^(?:npx |bunx |pnpm exec )?(?:jest|vitest|tsc|playwright test)\b/,
  /^(?:npm|pnpm|yarn|bun) (?:run )?test\b/,
  /^(?:go|cargo|dotnet|flutter|make|claude plugin|node --) ?test\b/,
  /^(?:bash |sh )?[\w./-]*(?:check|tests?)\.sh\b/,
]

// The usage meter: one file per thread, numbers only. Where this folder does
// not exist the meter is off, and the status line says so.
export const METER_DIR = '/mnt/project-files/model-router/meter'
