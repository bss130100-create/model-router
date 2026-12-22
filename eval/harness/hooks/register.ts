// Eval harness: runs model-router's real classifier path over a cases file.
// run_eval.py copies the repo's hooks/route.ts, hooks/rules.ts and types next to this file first.
import type { EngineInterface, Register } from 'claude-code'

import { CLASSIFIER, LEVELS } from './rules'
import { buildClassifierRequest, parseClassifierReply, prepareClassifierInput, requestText, unwrap } from './route'
import type { SessionRow } from './route'

type Job = { id: string; mode: 'context' | 'thread'; run: number; prompt: string; rows: SessionRow[] }

async function classify($: EngineInterface, job: Job) {
  const context = prepareClassifierInput(job.rows, CLASSIFIER.contextMessages)
  const ask = buildClassifierRequest(requestText([unwrap(job.prompt)]), context, LEVELS)
  const started = Date.now()
  const call = () =>
    $.model.complete({
      model: CLASSIFIER.model,
      effort: CLASSIFIER.effort,
      timeoutMs: CLASSIFIER.timeoutMs,
      maxTokens: 100,
      system: ask.system,
      prompt: ask.prompt,
    })
  // One retry for a call that got no answer (a timeout, an overloaded API); a second failure is scored as a miss.
  const first = await call()
  const reply = first.isAnswered ? first : await call()
  const base = { id: job.id, mode: job.mode, run: job.run, ms: Date.now() - started, usage: reply.usage, retried: !first.isAnswered }
  if (!reply.isAnswered) {
    return { ...base, ok: false, error: reply.reason }
  }
  try {
    return { ...base, ok: true, ...parseClassifierReply(reply.text) }
  } catch (err) {
    return { ...base, ok: false, error: err instanceof Error ? err.message : String(err), raw: reply.text }
  }
}

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    await $.command.register({ name: 'router-eval', description: 'run the router eval over a jobs file' })
    return next(e)
  })

  on('command.run', { command: 'router-eval' }, async ($, e) => {
    const [inPath, outPath, width] = e.args.trim().split(/\s+/)
    if (!inPath || !outPath) {
      throw new Error('usage: /router-eval <jobs.json> <results.json> [parallel]')
    }
    const jobs = JSON.parse(await $.fs.read(inPath)) as Job[]
    const results: unknown[] = []
    let next = 0
    const worker = async () => {
      while (next < jobs.length) {
        results.push(await classify($, jobs[next++]))
      }
    }
    await Promise.all(Array.from({ length: Number(width ?? 6) }, worker))
    await $.fs.write(outPath, JSON.stringify(results, null, 1))
    return { text: `classified ${results.length} of ${jobs.length}` }
  })
}
