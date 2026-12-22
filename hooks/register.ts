import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register, TurnStepInput } from 'claude-code'

import type { ModelRouterFailing, ModelRouterLevel, ModelRouterPick } from '../types'
import { writeMeter } from './meter'
import type { Turn } from './meter'
import {
  ROOT_CAUSE_NOTE,
  afterTurn,
  buildClassifierRequest,
  carryPick,
  checkOutcome,
  describeRouter,
  findCheck,
  findRequest,
  findTag,
  hasOnlyNotes,
  isStuck,
  levelFor,
  midTurnPick,
  parseClassifierReply,
  prepareClassifierInput,
  recordCheck,
  requestText,
  routeNote,
  typedWords,
  validateConfig,
} from './route'
import type { Message, SessionRow } from './route'
import { CLASSIFIER, DEFAULT_LEVEL, HELPER, LEVELS, READ_ONLY_AGENTS } from './rules'

// Change a shape tag when that value's fields change: it declines what an
// earlier version stored, which outlives a reload.
const pick = atom({ plugin: 'model-router', key: 'pick' } as const, null as ModelRouterPick | null, { shape: 'pick-1' })
const failing = atom({ plugin: 'model-router', key: 'failing' } as const, {} as ModelRouterFailing, {
  shape: 'failing-1',
})
const isOff = atom({ plugin: 'model-router', key: 'isOff' } as const, false)

const MAIN = 'main'

// The turns running now, by loop: the main conversation or a helper's id.
const turns = new Map<string, Turn & { isSteppedUp: boolean }>()
// The thread's own setting. Only a model request carries it, so it is not known before the first one.
let threadLevel: ModelRouterLevel | null = null
let status = 'none yet'
let meterStatus = ''

function showStatus($: EngineInterface): void {
  $.ui.status(status + meterStatus)
}

// Both are kept with the conversation, or a restart of the cloud container
// would lose them. The last write decides, so every write goes through here.
async function setPick($: EngineInterface, change: (job: ModelRouterPick | null) => ModelRouterPick | null) {
  await update($, pick, change, { lasts: 'transcript' })
}

async function setFailing($: EngineInterface, change: (checks: ModelRouterFailing) => ModelRouterFailing) {
  await update($, failing, change, { lasts: 'transcript' })
}

function failed(failure: string): ModelRouterPick {
  return { level: DEFAULT_LEVEL, by: 'error', isCarried: false, why: '', failure }
}

/** Asks the rating model which level the request needs. */
async function rate($: EngineInterface, request: string, rows: readonly SessionRow[]): Promise<ModelRouterPick> {
  const ask = buildClassifierRequest(request, prepareClassifierInput(rows, CLASSIFIER.contextMessages), LEVELS)
  const reply = await $.model.complete({
    model: CLASSIFIER.model,
    effort: CLASSIFIER.effort,
    timeoutMs: CLASSIFIER.timeoutMs,
    maxTokens: 100,
    system: ask.system,
    prompt: ask.prompt,
  })
  if (!reply.isAnswered) {
    return failed(reply.reason)
  }
  try {
    return { ...parseClassifierReply(reply.text), by: 'rated', isCarried: false, failure: null }
  } catch (err) {
    return failed(err instanceof Error ? err.message : String(err))
  }
}

/** The level for a request: the person's own #tag, or else the rating. */
async function choose(
  $: EngineInterface,
  messages: readonly Message[],
  rows: readonly SessionRow[],
): Promise<ModelRouterPick> {
  const tag = findTag(typedWords(messages))
  return tag === null
    ? rate($, requestText(messages), rows)
    : { level: tag, by: 'tag', isCarried: false, why: `#${tag}`, failure: null }
}

/** Whether a helper only reads files and runs on the cheap model. */
async function isCheapHelper($: EngineInterface, e: TurnStepInput): Promise<boolean> {
  const helper = (await $.agent.list()).find(a => a.id === e.agentId)
  return helper !== undefined && READ_ONLY_AGENTS.includes(helper.type) && e.model.includes('haiku')
}

/** The main conversation's request at the level the router picked. */
async function routeStep($: EngineInterface, e: TurnStepInput): Promise<TurnStepInput> {
  const own = typeof e.effort === 'string' ? e.effort : null
  threadLevel = own
  const running = turns.get(MAIN)
  // A level written after a tool result has no effect until the next turn,
  // so a step up is decided once, when the turn starts.
  const turn =
    running?.turnId === e.turnId
      ? running
      : { turnId: e.turnId, passed: 0, failed: 0, fixed: 0, isSteppedUp: isStuck(await read($, failing)) }
  const job = await read($, pick)
  if (job === null || own === null) {
    turns.set(MAIN, { ...turn, level: own, ceiling: own, why: 'thread' })
    return e
  }
  const run = levelFor(job, own, turn.isSteppedUp)
  turns.set(MAIN, { ...turn, ...run, ceiling: own })
  status = `route: ${run.level} (${run.why})${job.failure === null ? '' : ` RATING FAILED: ${job.failure}`}`
  showStatus($)
  return { ...e, effort: run.level }
}

async function helperStep($: EngineInterface, e: TurnStepInput, agentId: string): Promise<TurnStepInput> {
  const own = typeof e.effort === 'string' ? e.effort : null
  const level = own !== null && (await isCheapHelper($, e)) ? HELPER.effort : own
  const running = turns.get(agentId)
  const counts = running?.turnId === e.turnId ? running : { passed: 0, failed: 0, fixed: 0 }
  turns.set(agentId, { ...counts, turnId: e.turnId, level, ceiling: null, why: null, isSteppedUp: false })
  return level === own || level === null ? e : { ...e, effort: level }
}

export const register: Register = on => {
  // Fail fast: a broken rules.ts stops the mod from loading, with the reason.
  validateConfig(LEVELS, CLASSIFIER)

  on('session.start', async ($, e, next) => {
    await $.command.register({
      name: 'route',
      description: 'Model router: show the levels and the last turn; /route off or /route on',
    })
    return next(e)
  })

  // 1. Rate what the person asked. An event (a background task, a scheduled
  // wake) or a slash command keeps the level of their job.
  on('prompt.submit', async ($, e, next) => {
    if (await read($, isOff)) {
      return next(e)
    }
    const isMidTurn = e.turnId !== undefined
    const transcript = await $.session.messages({ as: 'api' })
    const request = e.command === undefined ? findRequest({ text: e.text, origin: e.origin.kind }, transcript) : []
    const job = await read($, pick)
    const isNote = hasOnlyNotes(request)

    // A #tag lasts until the person's own next message.
    if (request.length === 0 || (isNote && job?.by === 'tag')) {
      if (!isMidTurn) {
        await setPick($, carryPick)
      }
      return next(e)
    }

    // The waiting messages are the request, not earlier context.
    const rows = await $.session.messages()
    const before = rows.slice(0, rows.findLastIndex(r => r.role === 'assistant') + 1)
    const chosen = await choose($, request, before)
    const running = isMidTurn ? job : isNote && job !== null ? carryPick(job) : null
    const result = midTurnPick(running, chosen)
    await setPick($, () => result)
    const isSteppedUp = isMidTurn ? turns.get(MAIN)?.isSteppedUp === true : isStuck(await read($, failing))
    return next({ ...e, context: [...(e.context ?? []), routeNote(result, threadLevel, isSteppedUp)] })
  }).catch(async ($, e, next) => {
    // Say so, and let the prompt through. A new message never runs on the old job's level.
    const broken = failed('the router broke, see the debug log')
    await setPick($, job => (e.turnId === undefined ? broken : midTurnPick(job, broken)))
    return next(e)
  })

  // 2. Apply it to every request.
  on('turn.step', async function* ($, e, next) {
    if (await read($, isOff)) {
      return yield* next(e)
    }
    return yield* next(e.agentId === undefined ? await routeStep($, e) : await helperStep($, e, e.agentId))
  })

  // 3. Watch the checks. The same one failing twice gets the root-cause note
  // now and one level more on the next turn.
  on('tool.call', { tool: 'Bash' }, async ($, e, next) => {
    const ran = await next(e)
    const turn = turns.get(e.agentId ?? MAIN)
    const check = findCheck(e.command)
    if (check === null || turn === undefined || ran.deny !== undefined) {
      return ran
    }
    if (ran.isError !== true && ran.result.backgroundTaskId !== undefined) {
      return ran
    }
    const outcome = checkOutcome(check, ran.isError === true, ran.text ?? '')
    if (outcome === null) {
      return ran
    }
    turn[outcome] += 1
    if (e.agentId !== undefined) {
      return ran
    }
    const before = await read($, failing)
    const after = recordCheck(before, check.key, outcome)
    await setFailing($, () => after)
    if (isStuck(before) && !isStuck(after)) {
      turn.fixed += 1
    }
    return !isStuck(before) && isStuck(after) ? { ...ran, context: [...(ran.context ?? []), ROOT_CAUSE_NOTE] } : ran
  })

  // 4. Read-only helpers run on a cheap model.
  on('agent.spawn', async ($, e, next) => {
    const isCheap = READ_ONLY_AGENTS.includes(e.subagentType) && e.model === undefined && e.resume === undefined
    return next(isCheap && !(await read($, isOff)) ? { ...e, model: HELPER.model } : e)
  })

  // 5. Write the meter's line.
  on('turn.complete', async ($, e, next) => {
    const done = await next(e)
    const loop = e.agentId ?? MAIN
    const turn = turns.get(loop)
    if (turn?.turnId !== e.turnId) {
      return done
    }
    turns.delete(loop)
    if (loop === MAIN) {
      await setFailing($, afterTurn)
    }
    meterStatus = await writeMeter($, e, turn)
    showStatus($)
    return done
  })

  on('command.run', { command: 'route' }, async ($, e) => {
    const arg = e.args.trim().toLowerCase()
    if (arg === 'off' || arg === 'on') {
      await update($, isOff, () => arg === 'off')
      await setPick($, () => null)
      await setFailing($, () => ({}))
      turns.clear()
      $.ui.status(arg === 'off' ? 'route: off' : undefined)
      return { text: `Model router is now ${arg.toUpperCase()}.` }
    }
    if (arg !== '') {
      return { text: `Unknown option "${e.args.trim()}". Use /route, /route off or /route on.` }
    }
    return { text: describeRouter(await read($, isOff), status, LEVELS, CLASSIFIER) }
  })
}
