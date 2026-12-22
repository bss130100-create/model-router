import type { EngineInterface, TurnCompleteInput } from 'claude-code'

import type { ModelRouterLevel, ModelRouterWhy } from '../types'
import { METER_DIR } from './rules'

/** What the router counts while a turn runs. */
export type Turn = {
  turnId: string
  level: ModelRouterLevel | null
  /** The thread's own setting. Null, like `why`, in a helper. */
  ceiling: ModelRouterLevel | null
  why: ModelRouterWhy | null
  passed: number
  failed: number
  /** Checks that passed after failing at least twice in a row. */
  fixed: number
}

/** One line of the meter. Never add text here: no message, file name, command or reason. */
async function meterLine($: EngineInterface, thread: string, e: TurnCompleteInput, turn: Turn): Promise<string> {
  const { rateLimits } = await $.session.usage()
  const percent = (kind: string) => rateLimits.find(l => l.kind === kind)?.percentUsed ?? null
  const stored1h = e.usage?.ephemeral_1h_input_tokens ?? 0
  return JSON.stringify({
    time: new Date(await $.clock.now()).toISOString(),
    thread,
    turn: e.turnId,
    helper: e.agentId ?? null,
    ms: e.durationMs,
    end: e.reason,
    level: turn.level,
    ceiling: turn.ceiling,
    why: turn.why,
    tokens:
      e.usage === undefined
        ? null
        : {
            input: e.usage.input_tokens,
            stored5m: e.usage.cache_creation_input_tokens - stored1h,
            stored1h,
            reread: e.usage.cache_read_input_tokens,
            written: e.usage.output_tokens,
          },
    limits: { fiveHour: percent('five_hour'), weekly: percent('seven_day') },
    checks: { passed: turn.passed, failed: turn.failed, fixed: turn.fixed },
  })
}

async function append($: EngineInterface, e: TurnCompleteInput, turn: Turn): Promise<string> {
  if (!(await $.fs.exists(METER_DIR))) {
    return ' · meter off'
  }
  const thread = await $.session.id()
  const file = `${METER_DIR}/${thread}.jsonl`
  const line = await meterLine($, thread, e, turn)
  const isNew = await $.fs.stat(file).then(
    () => false,
    (err: Error) => {
      if (/ failed: ENOENT$/.test(err.message)) {
        return true
      }
      throw err
    },
  )
  const before = isNew ? '' : await $.fs.read(file)
  // A write that fails can leave its file empty, so it never touches the real one.
  await $.fs.write(`${file}.tmp`, `${before}${line}\n`)
  await $.fs.rename(`${file}.tmp`, file)
  return ''
}

// One write at a time: a helper can end together with the main turn, and each
// write replaces the whole file.
let writing: Promise<unknown> = Promise.resolve()

/** Adds the turn's line. Never throws: it answers what the status line has to say about the meter. */
export function writeMeter($: EngineInterface, e: TurnCompleteInput, turn: Turn): Promise<string> {
  const written = writing
    .then(() => append($, e, turn))
    .catch((err: unknown) => ` · METER FAILED: ${err instanceof Error ? err.message : String(err)}`)
  writing = written
  return written
}
