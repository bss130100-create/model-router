import { describe, expect, test } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'
import type { AgentSpawnInput, ModelCompleteRequest, On, PromptOrigin, TurnStepInput } from 'claude-code'

import { METER_DIR } from '../hooks/rules'
import type { SessionRow } from '../hooks/route'

const USAGE = { input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 }
const RATE = (level: string) => `{"why":"x","level":"${level}"}`

type Ran = { isError?: true; text?: string; result?: unknown }

// Nothing sits beneath the plugin in a test: these hooks stand for the engine.
// `reply` is what the rating model answers, in order, one per call.
function engine(on: On, ...reply: string[]) {
  const seen = {
    sent: [] as TurnStepInput[],
    asked: [] as ModelCompleteRequest[],
    notes: [] as string[],
    status: [] as (string | undefined)[],
    spawned: [] as AgentSpawnInput[],
    /** What the transcript holds: `rows` as the person sees it, `api` with the hidden messages. */
    rows: [] as SessionRow[],
    api: [] as { role: 'user' | 'assistant'; content: { type: string; text: string }[] }[],
    /** The meter's folder: undefined when it is not there. */
    files: {} as Record<string, string> | undefined,
    agents: [] as { id: string; type: string }[],
    ran: {} as Ran,
    canWrite: true,
    canStat: true,
    isBroken: false,
  }
  on('command.register', () => ({ value: { command: 'route' } }))
  on('prompt.submit', (_, e) => {
    seen.notes.push(...(e.context ?? []))
    return { text: e.text }
  })
  on('ui.status', (_, e) => {
    seen.status.push((e as { text?: string }).text)
    return { value: undefined }
  })
  on('session.messages', (_, e) => {
    if (seen.isBroken) {
      return { deny: 'broken' }
    }
    const rows = seen.rows.map(r => ({ ...r, toolUses: (r.toolUses ?? []).map((u, i) => ({ ...u, tool_use_id: `tu${i}` })) }))
    return { value: e.as === 'api' ? seen.api : rows }
  })
  on('model.complete', (_, e) => {
    seen.asked.push(e)
    const text = reply[Math.min(seen.asked.length, reply.length) - 1] ?? RATE('medium')
    return {
      value:
        text === 'api-error'
          ? { isAnswered: false, reason: 'api-error', status: 529, error: 'overloaded', usage: USAGE }
          : { isAnswered: true, text, usage: USAGE },
    }
  })
  on('turn.step', async function* (_, e) {
    seen.sent.push(e)
    return { turnId: e.turnId, index: e.index, answer: '', toolUses: [], stopReason: 'end_turn', usage: { ...USAGE, model: e.model } }
  })
  on('turn.complete', (_, e) => ({ text: e.answer }))
  on('tool.call', () => ({ result: { stdout: '', stderr: '', interrupted: false }, text: '', ...seen.ran }) as never)
  on('agent.spawn', (_, e) => {
    seen.spawned.push(e)
    return { model: e.model ?? e.parentModel, agentId: 'a1' }
  })
  on('agent.list', () => ({ value: seen.agents as never }))
  on('session.id', () => ({ value: 'thread-1' }))
  on('clock.now', () => ({ value: Date.UTC(2026, 11, 22, 8) }))
  on('session.usage', () => ({
    value: {
      startedAt: 0,
      context: {} as never,
      rateLimits: [
        { kind: 'five_hour', percentUsed: 67 },
        { kind: 'seven_day', percentUsed: 23 },
      ],
    },
  }))
  on('fs.exists', (_, e) => ({ value: seen.files !== undefined && e.path === METER_DIR }))
  on('fs.stat', (_, e) => {
    if (seen.canStat && e.path in (seen.files ?? {})) {
      return { value: { kind: 'file', size: 1, mtimeMs: 0, isLink: false, version: 1 } } as never
    }
    return { deny: `$.fs.stat(${e.path}) failed: ${seen.canStat ? 'ENOENT' : 'EIO'}` }
  })
  on('fs.rename', (_, e) => {
    const { [e.from]: text = '', ...rest } = seen.files ?? {}
    seen.files = { ...rest, [e.to]: text }
    return { value: undefined } as never
  })
  on('fs.read', (_, e) => ({ value: seen.files?.[e.path] ?? '' }) as never)
  on('fs.write', (_, e) => {
    if (!seen.canWrite) {
      // A write that fails can leave the file empty.
      seen.files = { ...seen.files, [e.path]: '' }
      return { deny: 'disk full' }
    }
    seen.files = { ...seen.files, [e.path]: e.text }
    return { value: undefined } as never
  })
  return seen
}

/** One model request, as the engine raises it for a thread set to `effort`. */
async function step($: Engine, turnId: string, index = 0, more: Partial<TurnStepInput> = {}) {
  const stream = $.turn.step({ turnId, index, model: 'claude-opus-5-6', effort: 'xhigh', messageCount: 1, ...more })
  for await (const _ of stream) {
    // drain
  }
  return stream.result
}

function say($: Engine, text: string, turnId?: string, origin: PromptOrigin = { kind: 'composer' }) {
  return $.prompt.submit({ text, wait: false, origin, ...(turnId === undefined ? {} : { turnId }) })
}

const notify = ($: Engine, turnId?: string) =>
  say($, '<task-notification><status>completed</status></task-notification>', turnId, { kind: 'task-notification' })

const end = ($: Engine, turnId: string, more: object = {}) =>
  $.turn.complete({ turnId, answer: '', durationMs: 1500, isAborted: false, reason: 'answer', ...more } as never)

function bash($: Engine, seen: { ran: Ran }, command: string, ran: Ran, agentId?: string) {
  seen.ran = ran
  return $.tool.call({ tool: 'Bash', command, ...(agentId === undefined ? {} : { agentId }) })
}
const FAILS: Ran = { isError: true, text: 'Exit code 1' }

const route = ($: Engine, args: string) =>
  $.command.run({ command: 'route', args, origin: { kind: 'composer' }, presentation: { isFullscreen: false, columns: 80 } })

const efforts = (seen: { sent: TurnStepInput[] }) => seen.sent.map(s => s.effort)
const wake = (text: string) => `<wake reason="mention"><message trigger="true" from="human">${text}</message></wake>`
const EVENT = '<wake reason="github"><system-note>CI failed on the PR.</system-note></wake>'
const START =
  '<session-context>Rules: reply `#max go`. #max</session-context><coordinator-relay><relay from="coordinator"><cited author="user">#max tidy the garage list</cited><note>Brief in the shared folder.</note></relay></coordinator-relay>'
const said = (text: string) => ({ role: 'user' as const, content: [{ type: 'text', text }] })
const REPLY = { role: 'assistant' as const, content: [{ type: 'text', text: 'Done.' }] }

describe('the level of a turn', () => {
  test('the rating picks the effort and the model is never touched', async ($, on) => {
    const seen = engine(on, RATE('high'))
    await say($, 'review the plan')
    await step($, 't1')
    expect(seen.asked[0]?.model).toBe('haiku')
    expect(seen.sent[0]?.effort).toBe('high')
    expect(seen.sent[0]?.model).toBe('claude-opus-5-6')
  })

  test('the backup model the engine switches to mid-turn is kept', async ($, on) => {
    const seen = engine(on)
    await say($, 'fix the export')
    await step($, 't1', 0)
    await step($, 't1', 1, { model: 'claude-opus-5-5' })
    expect(seen.sent[1]?.model).toBe('claude-opus-5-5')
  })

  test("the thread's setting is the ceiling, and max stays max", async ($, on) => {
    const seen = engine(on, RATE('high'))
    await say($, 'review the plan')
    await step($, 't1', 0, { effort: 'medium' })
    await say($, 'review it again')
    await step($, 't2', 0, { effort: 'max' })
    expect(efforts(seen)).toEqual(['medium', 'max'])
  })

  test('a model without effort levels is left alone', async ($, on) => {
    const seen = engine(on)
    await say($, 'fix the export')
    await step($, 't1', 0, { effort: undefined })
    expect(seen.sent[0]?.effort).toBe(undefined)
  })

  test('before any prompt the request is left as it is', async ($, on) => {
    const seen = engine(on)
    await step($, 't1', 0, { effort: 'high' })
    expect(efforts(seen)).toEqual(['high'])
  })

  test('the classifier reads the recent conversation', async ($, on) => {
    const seen = engine(on)
    seen.rows.push({ role: 'assistant', text: 'Plan: 4 files.' })
    await say($, 'yes, do it')
    expect(String(seen.asked[0]?.prompt)).toContain('ASSISTANT: Plan: 4 files.')
  })

  test('the status line shows the level and why', async ($, on) => {
    const seen = engine(on, RATE('high'))
    await say($, 'review the plan')
    await step($, 't1')
    expect(seen.status.at(-1)).toBe('route: high (rated)')
  })
})

describe('tags', () => {
  test('a tag skips the rating and beats the ceiling', async ($, on) => {
    const seen = engine(on)
    await say($, 'go #max')
    await step($, 't1', 0, { effort: 'medium' })
    expect(seen.asked.length).toBe(0)
    expect(efforts(seen)).toEqual(['max'])
  })

  test('#max lasts through turns the person did not start, until their next message', async ($, on) => {
    const seen = engine(on, RATE('medium'))
    await say($, 'go #max')
    await step($, 't1')
    await notify($)
    await step($, 't2')
    await say($, 'and the logs?')
    await step($, 't3')
    expect(efforts(seen)).toEqual(['max', 'max', 'medium'])
  })

  test('the job and the failing checks are kept with the conversation, so a restart does not lose them', async ($, on) => {
    const writes: string[] = []
    on('state.set', (_, e, next) => {
      writes.push(`${e.key}: ${e.lasts}`)
      return next(e)
    })
    const seen = engine(on)
    await say($, 'go')
    await step($, 't1')
    await say($, 'deeper #max', 't1')
    await bash($, seen, 'pytest', FAILS)
    await end($, 't1')
    await notify($)
    await route($, 'off')
    const kept = writes.filter(w => !w.startsWith('isOff'))
    expect(kept.length).toBe(7)
    expect(kept.filter(w => !w.endsWith(': transcript'))).toEqual([])
  })

  test("a tag in a colleague's note or a quoted message does not count", async ($, on) => {
    const seen = engine(on, RATE('medium'))
    await say($, START, undefined, { kind: 'task-notification' })
    await step($, 't1')
    expect(efforts(seen)).toEqual(['medium'])
  })

  for (const kind of ['scheduled-trigger', 'peer', 'plugin', 'auto-continuation'] as const) {
    test(`a tag from ${kind} does not count`, async ($, on) => {
      const seen = engine(on)
      await say($, 'daily check #max', undefined, { kind } as PromptOrigin)
      await step($, 't1')
      expect(efforts(seen)).toEqual(['medium'])
    })
  }
})

describe('messages during a turn', () => {
  test('a tag or a harder request raises the running turn', async ($, on) => {
    const seen = engine(on, RATE('medium'), RATE('high'))
    await say($, 'what does this do?')
    await step($, 't1', 0)
    await say($, 'now find the random crash', 't1')
    await step($, 't1', 1)
    await say($, 'dig deeper #max', 't1')
    await step($, 't1', 2)
    expect(efforts(seen)).toEqual(['medium', 'high', 'max'])
  })

  test('a small question never lowers the job, also not on the turn after it', async ($, on) => {
    const seen = engine(on, RATE('high'), RATE('low'))
    await say($, 'find the random crash')
    await step($, 't1', 0)
    await say($, 'what effort are you on?', 't1')
    await step($, 't1', 1)
    await notify($)
    await step($, 't2')
    expect(efforts(seen)).toEqual(['high', 'high', 'high'])
  })

  test('an event during a turn changes nothing', async ($, on) => {
    const seen = engine(on, RATE('low'))
    await say($, 'thanks')
    await step($, 't1', 0)
    await notify($, 't1')
    await step($, 't1', 1)
    expect(efforts(seen)).toEqual(['low', 'low'])
  })
})

describe('notes from a colleague', () => {
  const note = (text: string) => `<relay from="thread"><note>${text}</note></relay>`
  const PEER: PromptOrigin = { kind: 'unclassified' }

  test('never end a tag, and are not rated then', async ($, on) => {
    const seen = engine(on, RATE('xhigh'))
    for (const tag of ['max', 'low'] as const) {
      await say($, `plan the garden page #${tag}`)
      await step($, 't1', 0)
      await say($, note('The review is ready.'), 't1', PEER)
      await step($, 't1', 1)
      await say($, note('The review is ready.'), undefined, PEER)
      await step($, 't2')
    }
    expect(efforts(seen)).toEqual(['max', 'max', 'max', 'low', 'low', 'low'])
    expect(seen.asked.length).toBe(0)
  })

  test('can raise the job, never lower it, and run at medium or more', async ($, on) => {
    const seen = engine(on, RATE('low'), RATE('low'), RATE('high'), RATE('low'))
    await say($, 'thanks')
    for (const [turn, text] of [['t1', 'Are you done?'], ['t2', 'Review the import.'], ['t3', 'Are you done?']] as const) {
      await say($, note(text), undefined, PEER)
      await step($, turn)
    }
    expect(efforts(seen)).toEqual(['medium', 'high', 'high'])
    expect(seen.status).toEqual(['route: medium (carried)', 'route: high (rated)', 'route: high (carried)'])
  })

  test("with the person's words beside it, it is a new request", async ($, on) => {
    const seen = engine(on, RATE('low'))
    await say($, 'find the random crash #max')
    seen.api.push(REPLY, said(note('The review is ready.')))
    await say($, wake('thanks!'), undefined, PEER)
    await step($, 't1')
    expect(efforts(seen)).toEqual(['low'])
  })
})

describe('turns the person did not start', () => {
  test('keep the level of the job, at least medium', async ($, on) => {
    const seen = engine(on, RATE('low'), RATE('high'))
    await say($, 'thanks!')
    await step($, 't1')
    await notify($)
    await step($, 't2')
    await say($, 'review it')
    await step($, 't3')
    await say($, 'Check the build.', undefined, { kind: 'scheduled-trigger' } as PromptOrigin)
    await step($, 't4')
    expect(efforts(seen)).toEqual(['low', 'medium', 'high', 'high'])
    expect(seen.asked.length).toBe(2)
  })

  test('with nothing to go by, run at medium', async ($, on) => {
    const seen = engine(on)
    await notify($)
    await step($, 't1')
    expect(efforts(seen)).toEqual(['medium'])
    expect(seen.asked.length).toBe(0)
  })

  test("a thread's first turn is rated on its hidden start message", async ($, on) => {
    const seen = engine(on, RATE('high'))
    seen.api.push(said(START))
    await say($, EVENT, undefined, { kind: 'unclassified' })
    await step($, 't1')
    expect(String(seen.asked[0]?.prompt)).toContain('tidy the garage list\n(note from a colleague: Brief in the shared folder.)')
    expect(efforts(seen)).toEqual(['high'])
    expect(seen.status.at(-1)).toBe('route: high (rated)')
  })

  test('waiting messages are rated together with the last one', async ($, on) => {
    const seen = engine(on)
    seen.api.push(REPLY, said(wake('find the random crash')))
    seen.rows.push({ role: 'assistant', text: 'Done.' }, { role: 'user', text: wake('find the random crash') })
    await say($, wake('thanks!'), undefined, { kind: 'unclassified' })
    const prompt = String(seen.asked[0]?.prompt)
    expect(prompt).toContain('<new_request>\nfind the random crash\nthanks!\n</new_request>')
    expect(prompt).not.toContain('USER: find the random crash')
  })
})

describe('when the rating fails', () => {
  for (const reply of ['api-error', 'I think it is high']) {
    test(`"${reply}" runs at medium, and the status line and Claude say so`, async ($, on) => {
      const seen = engine(on, reply)
      await say($, 'build the export')
      await step($, 't1')
      expect(efforts(seen)).toEqual(['medium'])
      expect(seen.status.at(-1)).toContain('route: medium (error) RATING FAILED: ')
      expect(seen.notes[0]).toContain('The rating model failed')
      await notify($)
      await step($, 't2')
      expect(seen.status.at(-1)).toBe('route: medium (carried)')
    })
  }

  test('during a turn: the job keeps its level, and the status line and Claude say so', async ($, on) => {
    const seen = engine(on, RATE('high'), 'api-error')
    await say($, 'find the random crash')
    await step($, 't1', 0)
    await say($, 'any news?', 't1')
    await step($, 't1', 1)
    expect(efforts(seen)).toEqual(['high', 'high'])
    expect(seen.status.at(-1)).toBe('route: high (rated) RATING FAILED: api-error')
    expect(seen.notes[1]).toContain('The rating model failed')
    seen.isBroken = true
    await say($, 'any news now?', 't1')
    await step($, 't1', 2)
    expect(efforts(seen).at(-1)).toBe('high')
    expect(seen.status.at(-1)).toContain('RATING FAILED: the router broke')
  })

  test('a router that breaks lets the prompt through at medium', async ($, on) => {
    const seen = engine(on)
    seen.isBroken = true
    expect((await say($, 'build the export')).text).toBe('build the export')
    await step($, 't1')
    expect(efforts(seen)).toEqual(['medium'])
    expect(seen.status.at(-1)).toContain('RATING FAILED')
  })
})

describe('step up on proof', () => {
  test('two failures of one check: a note at once, and the next turn one level higher until it passes', async ($, on) => {
    const seen = engine(on, RATE('medium'))
    await say($, 'fix the export')
    await step($, 't1', 0)
    const first = await bash($, seen, 'pytest -q', FAILS)
    const second = await bash($, seen, 'pytest -q -x', FAILS)
    const third = await bash($, seen, 'pytest -q', FAILS)
    expect(first.context).toBe(undefined)
    expect(second.context?.join()).toContain('Find the root cause first')
    expect(third.context).toBe(undefined)
    await step($, 't1', 1)
    await end($, 't1')
    await say($, 'go on')
    await step($, 't2', 0)
    await bash($, seen, 'pytest -q', { text: '3 passed' })
    await step($, 't2', 1)
    await end($, 't2')
    await say($, 'go on')
    await step($, 't3', 0)
    expect(efforts(seen)).toEqual(['medium', 'medium', 'high', 'high', 'medium'])
    expect(seen.notes[1]).toContain('Effort for this message: high (stepped up')
  })

  test('never above the ceiling', async ($, on) => {
    const seen = engine(on, RATE('medium'))
    await say($, 'fix the export')
    await step($, 't1', 0, { effort: 'medium' })
    await bash($, seen, 'pytest', FAILS)
    await bash($, seen, 'pytest', FAILS)
    await end($, 't1')
    await notify($)
    await step($, 't2', 0, { effort: 'medium' })
    expect(efforts(seen)).toEqual(['medium', 'medium'])
  })

  test('a command moved to the background and a check in a helper do not count', async ($, on) => {
    const seen = engine(on, RATE('medium'))
    await say($, 'fix the export')
    await step($, 't1', 0)
    await step($, 'h1', 0, { agentId: 'a1' })
    for (let i = 0; i < 2; i++) {
      await bash($, seen, 'pytest', { result: { stdout: '', stderr: '', interrupted: false, backgroundTaskId: 'b1' } })
      const inHelper = await bash($, seen, 'pytest', FAILS, 'a1')
      expect(inHelper.context).toBe(undefined)
    }
    await end($, 't1')
    await notify($)
    await step($, 't2')
    expect(seen.sent.at(-1)?.effort).toBe('medium')
  })
})

describe('helper agents', () => {
  const SPAWN = {
    tool_use_id: 'tu1',
    prompt: 'find the parser',
    description: 'find',
    subagentType: 'Explore',
    provider: { plugin: 'engine', tier: 'core' },
    parentModel: 'claude-opus-5-6',
    background: false,
    fork: false,
  } as unknown as AgentSpawnInput

  test('a read-only helper starts on Haiku, unless a model was asked for', async ($, on) => {
    const seen = engine(on)
    await $.agent.spawn(SPAWN)
    await $.agent.spawn({ ...SPAWN, model: 'opus' })
    await $.agent.spawn({ ...SPAWN, subagentType: 'general-purpose' })
    expect(seen.spawned.map(s => s.model)).toEqual(['claude-haiku-5-5', 'opus', undefined])
  })

  test('it runs at low; every other helper keeps its own model and effort', async ($, on) => {
    const seen = engine(on, RATE('medium'))
    seen.agents.push({ id: 'a1', type: 'Explore' }, { id: 'a2', type: 'general-purpose' }, { id: 'a3', type: 'Explore' })
    await say($, 'fix the export')
    await step($, 'h1', 0, { agentId: 'a1', model: 'claude-haiku-5-5' })
    await step($, 'h2', 0, { agentId: 'a2' })
    await step($, 'h3', 0, { agentId: 'a3' })
    expect(efforts(seen)).toEqual(['low', 'xhigh', 'xhigh'])
    expect(seen.sent[1]?.model).toBe('claude-opus-5-6')
  })
})

describe('the meter', () => {
  const FILE = `${METER_DIR}/thread-1.jsonl`
  const lines = (files: Record<string, string> | undefined) =>
    (files?.[FILE] ?? '').split('\n').filter(l => l !== '').map(l => JSON.parse(l))

  test('writes one line per turn, numbers only', async ($, on) => {
    const seen = engine(on, '{"why":"SECRET reason","level":"high"}')
    await say($, 'SECRET message')
    await step($, 't1')
    await bash($, seen, 'pytest SECRET.py', FAILS)
    await bash($, seen, 'pytest SECRET.py', FAILS)
    await bash($, seen, 'pytest SECRET.py', { text: '1 passed' })
    await bash($, seen, 'cat ./check.sh', {})
    await end($, 't1', {
      answer: 'SECRET answer',
      usage: {
        input_tokens: 10,
        output_tokens: 131,
        cache_read_input_tokens: 4917,
        cache_creation_input_tokens: 5030,
        ephemeral_5m_input_tokens: 3,
        ephemeral_1h_input_tokens: 5000,
        model: 'claude-opus-5-6',
      },
    })
    expect(lines(seen.files)).toEqual([
      {
        time: '2026-12-22T08:00:00.000Z',
        thread: 'thread-1',
        turn: 't1',
        helper: null,
        ms: 1500,
        end: 'answer',
        level: 'high',
        ceiling: 'xhigh',
        why: 'rated',
        // 27 tokens without a stated lifetime count as five minutes, as /cost does.
        tokens: { input: 10, stored5m: 30, stored1h: 5000, reread: 4917, written: 131 },
        limits: { fiveHour: 67, weekly: 23 },
        checks: { passed: 1, failed: 2, fixed: 1 },
      },
    ])
    expect(JSON.stringify(seen.files)).not.toContain('SECRET')
  })

  test('adds to the file of the thread, helpers marked', async ($, on) => {
    const seen = engine(on)
    seen.files = { [FILE]: '{"turn":"t0"}\n' }
    await say($, 'fix the export')
    await step($, 't1')
    await step($, 'h1', 0, { agentId: 'a1', effort: 'high' })
    await Promise.all([end($, 'h1', { agentId: 'a1' }), end($, 't1')])
    const [old, ...added] = lines(seen.files)
    expect(old).toEqual({ turn: 't0' })
    expect(added.map(l => [l.turn, l.helper, l.level, l.ceiling, l.why, l.tokens])).toEqual([
      ['h1', 'a1', 'high', null, null, null],
      ['t1', null, 'medium', 'xhigh', 'rated', null],
    ])
  })

  test('without its folder the meter is off, and the status line says so', async ($, on) => {
    const seen = engine(on)
    seen.files = undefined
    await say($, 'fix the export')
    await step($, 't1')
    await end($, 't1')
    expect(seen.files).toBe(undefined)
    expect(seen.status.at(-1)).toBe('route: medium (rated) · meter off')
  })

  test('a failed write shows in the status line and the turn still ends', async ($, on) => {
    const seen = engine(on)
    seen.files = { [FILE]: '{"turn":"t0"}\n' }
    seen.canWrite = false
    await say($, 'fix the export')
    await step($, 't1')
    expect((await end($, 't1', { answer: 'Done.' })).text).toBe('Done.')
    expect(seen.status.at(-1)).toContain('route: medium (rated) · METER FAILED: ')
    seen.canWrite = true
    await notify($)
    await step($, 't2')
    await end($, 't2')
    expect(seen.status.at(-1)).toBe('route: medium (carried)')
    // The lines from before the failure are still there, and nothing else is.
    expect(lines(seen.files).map(l => l.turn)).toEqual(['t0', 't2'])
    expect(Object.keys(seen.files ?? {})).toEqual([FILE])
  })

  test('a file it cannot look at is not taken for a new one', async ($, on) => {
    const seen = engine(on)
    seen.files = { [FILE]: '{"turn":"t0"}\n' }
    seen.canStat = false
    await say($, 'fix the export')
    await step($, 't1')
    await end($, 't1')
    expect(seen.status.at(-1)).toContain('METER FAILED: ')
    expect(lines(seen.files)).toEqual([{ turn: 't0' }])
  })
})

describe('/route and the note', () => {
  test('/route off leaves everything alone, /route on starts again', async ($, on) => {
    const seen = engine(on)
    expect((await route($, 'off')).text).toBe('Model router is now OFF.')
    await say($, 'what is this?')
    await step($, 't1')
    await end($, 't1')
    expect(efforts(seen)).toEqual(['xhigh'])
    expect(seen.asked.length + seen.notes.length + Object.keys(seen.files ?? {}).length).toBe(0)
    await route($, 'on')
    await say($, 'what is this?')
    await step($, 't2')
    expect(seen.sent[1]?.effort).toBe('medium')
  })

  test('/route shows the last turn, and refuses an unknown option', async ($, on) => {
    engine(on, RATE('high'))
    await say($, 'review the plan')
    await step($, 't1')
    expect((await route($, '')).text).toContain('Last turn: route: high (rated)')
    expect((await route($, 'banana')).text).toContain('Unknown option "banana"')
  })

  test('the note says only what the router knows', async ($, on) => {
    const seen = engine(on, RATE('high'))
    await say($, 'review the plan')
    expect(seen.notes[0]).toBe(
      "[model-router] Effort for this message: high, or the thread's own setting if that is lower or max (rated: x). Mention it only if the user asks about effort or routing. The router does not choose the model. To force a level the user types #low, #medium, #high, #xhigh, #max in a message.",
    )
    await step($, 't1', 0, { effort: 'medium' })
    await say($, 'and again')
    expect(seen.notes[1]).toContain('Effort for this message: medium (thread: x). The thread is set to medium.')
  })
})
