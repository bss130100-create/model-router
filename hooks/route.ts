import type {
  ModelRouterClassifier,
  ModelRouterFailing,
  ModelRouterLevel,
  ModelRouterPick,
  ModelRouterRated,
  ModelRouterWhy,
} from '../types'
import { CHECKS, DEFAULT_LEVEL } from './rules'

const RATED: readonly ModelRouterRated[] = ['low', 'medium', 'high', 'xhigh']
const ALL: readonly ModelRouterLevel[] = [...RATED, 'max']
const PROMPT_CHARS = 4000
const CONTEXT_CHARS = 500

type Guides = Record<ModelRouterRated, string>

/** One earlier message, as the classifier reads it. */
export type ContextMessage = { role: 'user' | 'assistant'; text: string }

/** Throws on the first mistake in rules.ts, so a bad edit never loads silently. */
export function validateConfig(levels: Guides, classifier: ModelRouterClassifier): void {
  for (const level of RATED) {
    if (!levels[level]?.trim()) {
      throw new Error(`model-router: level "${level}" has no guide`)
    }
  }
  if (classifier.model.trim() === '') {
    throw new Error('model-router: CLASSIFIER has an empty model')
  }
  if (!Number.isInteger(classifier.timeoutMs) || classifier.timeoutMs <= 0) {
    throw new Error('model-router: CLASSIFIER.timeoutMs must be a whole number above 0')
  }
  if (!Number.isInteger(classifier.contextMessages) || classifier.contextMessages < 0) {
    throw new Error('model-router: CLASSIFIER.contextMessages must be a whole number, 0 or more')
  }
}

// ---- Levels ----

function rank(level: ModelRouterLevel): number {
  return ALL.indexOf(level)
}

function lower(a: ModelRouterLevel, b: ModelRouterLevel): ModelRouterLevel {
  return rank(a) < rank(b) ? a : b
}

/**
 * The level a turn runs at, and why. The person's #tag wins. A thread set to
 * max stays there, since they asked for that too. Otherwise the thread's own
 * setting is the ceiling, and a stuck check adds one level, up to xhigh.
 */
export function levelFor(
  pick: ModelRouterPick,
  threadLevel: ModelRouterLevel,
  isSteppedUp: boolean,
): { level: ModelRouterLevel; why: ModelRouterWhy } {
  const source = pick.isCarried ? 'carried' : pick.by
  if (pick.by === 'tag') {
    return { level: pick.level, why: source }
  }
  if (threadLevel === 'max') {
    return { level: 'max', why: 'thread' }
  }
  const plain = lower(pick.level, threadLevel)
  const raised = lower(RATED[rank(pick.level) + 1] ?? 'xhigh', threadLevel)
  if (isSteppedUp && raised !== plain) {
    return { level: raised, why: 'stepped up' }
  }
  return { level: plain, why: plain === pick.level ? source : 'thread' }
}

/** A turn the person did not start keeps the level of their job, at least DEFAULT_LEVEL; a #tag stays as it is. */
export function carryPick(pick: ModelRouterPick | null): ModelRouterPick {
  if (pick?.by === 'tag') {
    return { ...pick, isCarried: true, failure: null }
  }
  if (pick === null || pick.by === 'error' || rank(pick.level) < rank(DEFAULT_LEVEL)) {
    return { level: DEFAULT_LEVEL, by: 'rated', isCarried: true, why: '', failure: null }
  }
  return { ...pick, isCarried: true, failure: null }
}

/**
 * A message during a job (typed while a turn runs, or a colleague's note) can
 * raise the job, never lower it; a #tag always counts.
 */
export function midTurnPick(running: ModelRouterPick | null, pick: ModelRouterPick): ModelRouterPick {
  return running === null || pick.by === 'tag' || rank(pick.level) > rank(running.level)
    ? pick
    : { ...running, failure: pick.failure }
}

/**
 * A #level tag in the person's words; with several, the highest wins. Only a
 * tag of its own counts: not one inside a word, URL or file name
 * (`page.html#low`), a longer name (`#max-width`) or pasted code.
 */
export function findTag(words: string): ModelRouterLevel | null {
  const prose = words.replace(/```[\s\S]*?```|`[^`\n]*`/g, '')
  const found = [...prose.toLowerCase().matchAll(/(?<![\w.\/#-])#([a-z]+)(?![\w-])/g)].map(m => m[1])
  return ALL.findLast(level => found.includes(level)) ?? null
}

// ---- Reading messages ----

const ENTITIES: Record<string, string> = {
  '&#39;': "'",
  '&#34;': '"',
  '&quot;': '"',
  '&lt;': '<',
  '&gt;': '>',
  '&amp;': '&',
}

function unescape(text: string): string {
  return text.replace(/&#39;|&#34;|&quot;|&lt;|&gt;|&amp;/g, e => ENTITIES[e] ?? e)
}

/**
 * The texts of every <tag> element whose attributes include `attr`. The
 * content may not hold another opening <tag>: a wrapper's preamble mentions
 * the tag in prose ("Inside, <cited author="user"> entries are ..."), and
 * that mention must not swallow the real element after it.
 */
function inner(text: string, tag: string, attr: RegExp): string[] {
  const element = new RegExp(`<${tag}\\b([^>]*)>((?:(?!<${tag}\\b)[\\s\\S])*?)</${tag}>`, 'g')
  return [...text.matchAll(element)]
    .filter(m => attr.test(m[1] ?? ''))
    .map(m => unescape((m[2] ?? '').trim()))
    .filter(t => t !== '')
}

/**
 * A prompt as the router reads it: what the person typed in this thread, their
 * words quoted from elsewhere, and colleagues' notes. Only typed words can
 * carry a #tag: a quoted one was meant for another thread.
 */
export type Message = { typed: string; cited: string; notes: string[] }

// What the harness adds to a user row (a background task's notification, a
// reminder): never the person's words.
const HARNESS_BLOCK = /<(task-notification|system-reminder)\b[\s\S]*?<\/\1>/g

/** Whether a prompt is a Projects delivery (a wake or a relay), outside what the harness adds. */
function isWrapped(text: string): boolean {
  return /<(wake|relay|coordinator-relay)\b/.test(text.replace(HARNESS_BLOCK, ''))
}

/**
 * In a Projects thread a prompt arrives wrapped in XML: a <wake> holding
 * <message>s, or a <relay> holding <cited> messages and a <note>. The person's
 * words are the from="human" message that woke the thread and the cited
 * author="user" ones; notes are what another Claude wrote. Everything else
 * (ids, system notes, what the harness adds) is left out. A prompt with no
 * wrapper is all typed.
 */
export function unwrap(text: string): Message {
  const own = text.replace(HARNESS_BLOCK, '')
  if (!isWrapped(own)) {
    return { typed: own.trim(), cited: '', notes: [] }
  }
  return {
    typed: inner(own, 'message', /^(?=.*\btrigger="true").*\bfrom="human"/s).join('\n'),
    cited: inner(own, 'cited', /\bauthor="user"/).join('\n'),
    notes: inner(own, 'note', /^/),
  }
}

/** What the classifier reads as the request: the person's words, then each note marked as a colleague's. */
export function requestText(messages: readonly Message[]): string {
  return messages
    .flatMap(m => [m.typed, m.cited, ...m.notes.map(n => `(note from a colleague: ${n})`)])
    .filter(t => t !== '')
    .join('\n')
}

/** The words the person typed in this thread: the only ones a #tag counts in. */
export function typedWords(messages: readonly Message[]): string {
  return messages.map(m => m.typed).join('\n')
}

/** Whether nothing in these messages is the person's own: only colleagues' notes, or nothing at all. */
export function hasOnlyNotes(messages: readonly Message[]): boolean {
  return messages.every(m => m.typed === '' && m.cited === '')
}

/** Origins whose plain text a person typed; any other plain prompt is an event. */
const PERSON_ORIGINS = ['composer', 'bridge', 'sdk', 'slack-ping']

/**
 * The conversation as `$.session.messages({ as: 'api' })` gives it. That form
 * holds the start message of a thread, which the plain rows leave out.
 */
export type Transcript = readonly { role: 'user' | 'assistant'; content: readonly { type: string; text?: unknown }[] }[]

/** The Projects messages in a stretch of the transcript that hold something to rate. */
function delivered(transcript: Transcript): Message[] {
  return transcript
    .filter(m => m.role === 'user')
    .flatMap(m => m.content)
    .map(b => (b.type === 'text' && typeof b.text === 'string' ? b.text : ''))
    .filter(isWrapped)
    .map(unwrap)
    .filter(m => requestText([m]) !== '')
}

/**
 * What a turn has to answer: every Projects message since Claude's last reply
 * (several can wait in line, and only the last one raises a prompt), then this
 * prompt. Empty for an event with nothing to rate.
 */
export function findRequest(prompt: { text: string; origin: string }, transcript: Transcript): Message[] {
  const queued = delivered(transcript.slice(transcript.findLastIndex(m => m.role === 'assistant') + 1))
  const isEvent = !isWrapped(prompt.text) && !PERSON_ORIGINS.includes(prompt.origin)
  return (isEvent ? queued : [...queued, unwrap(prompt.text)]).filter(m => requestText([m]) !== '')
}

/** A session row as the router reads it: its text, and the tool calls it made. */
export type SessionRow = {
  role: 'user' | 'assistant'
  text: string
  toolUses?: readonly { tool: string; input: Record<string, unknown> }[]
}

/**
 * What a row says. In a Projects thread Claude answers the person through a
 * reply tool (a name ending in post_message), so its words are that call's
 * `text` input and the row's own text is empty.
 */
export function rowText(row: SessionRow): string {
  const replies = (row.toolUses ?? [])
    .filter(u => u.tool.endsWith('post_message') && typeof u.input.text === 'string')
    .map(u => u.input.text as string)
  return [row.text, ...replies].filter(t => t.trim() !== '').join('\n')
}

/**
 * The last `n` messages as the person and Claude see them: every row
 * unwrapped, and rows left with no text (tool calls, tool results, system
 * events) dropped BEFORE the last `n` are taken.
 */
export function prepareClassifierInput(rows: readonly SessionRow[], n: number): ContextMessage[] {
  const visible = rows
    .map(r => ({ role: r.role, text: requestText([unwrap(rowText(r))]) }))
    .filter(r => r.text !== '')
  return n === 0 ? [] : visible.slice(-n)
}

// ---- The rating model ----

function cut(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max)} [...cut]`
}

/** Both ends of a long request: a paste often has the question last. */
function cutMiddle(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max / 2)} [...cut] ${text.slice(-max / 2)}`
}

/** The system prompt and user message the classifier gets. */
export function buildClassifierRequest(
  request: string,
  context: readonly ContextMessage[],
  levels: Guides,
): { system: string; prompt: string } {
  const system = [
    'You sort requests to a coding assistant by kind. Each kind has a level.',
    'Read the recent conversation only to understand the NEW REQUEST: a short reply',
    'such as "yes, do it" continues the work discussed before it.',
    '',
    'Levels, cheapest first:',
    ...RATED.map(level => `- ${level}: ${levels[level]}`),
    '',
    'Rules:',
    '- Go by what the user asks for, not by how hard, long or risky it looks. A request to add',
    '  features is medium, also when the list is long, a feature is technical, or it includes a',
    '  remark or a question.',
    '- When unsure between two levels, pick the one closest to medium.',
    '- Trouble earlier in the conversation counts only when the new request asks to keep working',
    '  on it. A plain question asked in the middle of trouble is still low or medium.',
    '- When the user confirms a step the assistant said it would act on next (for example',
    '  "the printer works again" after "once it prints I will make the labels"), pick the',
    '  level of that work. An acknowledgement that leaves the assistant nothing to do stays low.',
    '- "What is X?" asks for an explanation: medium.',
    '',
    'Reply with one line of JSON and nothing else:',
    '{"why": "<at most 8 words>", "level": "<level>"}',
  ].join('\n')
  const history = context.map(m => `${m.role.toUpperCase()}: ${cut(m.text, CONTEXT_CHARS)}`)
  const prompt = [
    '<recent_conversation>',
    history.length === 0 ? '(none)' : history.join('\n\n'),
    '</recent_conversation>',
    '',
    '<new_request>',
    cutMiddle(request, PROMPT_CHARS),
    '</new_request>',
  ].join('\n')
  return { system, prompt }
}

/**
 * Reads the classifier's answer: one JSON object and nothing else (a code
 * fence around it is allowed). Throws on anything else, or an unknown level.
 */
export function parseClassifierReply(text: string): { level: ModelRouterRated; why: string } {
  const body = text.trim().replace(/^```(?:json)?\s*([\s\S]*?)\s*```$/, '$1')
  let parsed: unknown
  try {
    parsed = JSON.parse(body)
  } catch {
    throw new Error(`classifier reply is not one JSON object: ${cut(text, 80)}`)
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error('classifier reply is not an object')
  }
  const { level, why } = parsed as { level?: unknown; why?: unknown }
  const known = RATED.find(l => l === level)
  if (known === undefined) {
    throw new Error(`classifier picked unknown level: ${String(level)}`)
  }
  return { level: known, why: typeof why === 'string' ? cut(why.trim(), 60) : '' }
}

// ---- Checks ----

export type Outcome = 'passed' | 'failed'

/** A check found in a command: its name without flags, and what else can set the command's exit code. */
export type Check = {
  key: string
  /** Whether another step runs first and can fail before the check starts (`npm ci && npm test`). */
  hasStepBefore: boolean
  after: 'nothing' | 'and' | 'other'
}

// What only launches a check: variables, a time limit, a virtual screen, uv.
const LAUNCHERS: readonly RegExp[] = [
  /^\w+=\S*\s+/,
  /^timeout\s+(?:-\S+\s+)*\S+\s+/,
  /^time\s+/,
  /^xvfb-run\s+(?:(?:-[al]|--auto-servernum|--\S+=\S*)\s+|-\S+\s+\S+\s+)*/,
  // The word after a flag is its value, unless python or a check starts there.
  // After --with, --from and --python it always is: `uv run --with pytest python x.py`.
  /^(?:uvx|uv\s+(?:tool\s+)?run|poetry\s+run)\s+(?:(?:--(?:with[\w-]*|from|python)|-p)\s+\S+\s+|-\S+\s+(?:(?!\S*python|pytest|unittest|pyright|mypy)[^-\s]\S*\s+)?)*/,
]
const RUNS_NOTHING = /\s(?:--version|--help|-h|--collect-only|--co)(?=\s|$)/

function withoutLaunchers(part: string): string {
  const cut = LAUNCHERS.reduce((left, launcher) => left.replace(launcher, ''), part)
  return cut === part ? part : withoutLaunchers(cut)
}

/** The check a shell command runs, if one of its parts starts with one; `cat ./check.sh` does not. */
export function findCheck(command: string): Check | null {
  // A separator inside quotes does not split the command, and neither does a line ending in a backslash.
  const flat = command
    .trim()
    .replace(/\\\n\s*/g, ' ')
    .replace(/'[^']*'|"(?:\\.|[^"\\])*"/g, q => q.replace(/[|;&\s]/g, '_'))
  const parts = flat.split(/(&&|\|\||[|;\n]|(?<!>)&(?!>))/)
  for (let i = 0; i < parts.length; i += 2) {
    const part = withoutLaunchers((parts[i] ?? '').trim())
    if (CHECKS.some(c => c.test(part)) && !RUNS_NOTHING.test(part)) {
      const rest = parts.slice(i + 1).filter((_, n) => n % 2 === 0)
      return {
        // -m and node's --test are part of the name; other flags and redirections are not.
        key: part.split(/\s+/).filter(w => /^(?:-m|--test)$/.test(w) || !/^-|[<>]/.test(w)).join(' '),
        hasStepBefore: parts[i - 1] === '&&' && !/^\s*cd\s/.test(parts[i - 2] ?? ''),
        after: rest.length === 0 ? 'nothing' : rest.every(s => s === '&&') ? 'and' : 'other',
      }
    }
  }
  return null
}

// Lines about one test that passed: its name can hold any words.
const ONE_PASSED = /^[ \t]*(?:[✓✔√]|\(pass\)|ok \d|PASS \S|\S+::.* PASSED\b|.* \.\.\. ok$).*$/gm
const SAYS_FAILED =
  /^[ \t]*(?:[✗✘✖×✕]|\(fail\)|not ok \d)|\b[1-9]\d* (?:tests? )?(?:fail|errors?\b)|\bfail(?:ed|ures?)?:? [1-9]|\bFAIL(?:ED)?\b|\berror TS\d/m
const SAYS_PASSED =
  /\b[1-9]\d* (?:tests? )?pass|\bpass(?:ed)?:? [1-9]|^OK\b|^PASS$|^Success: no issues|test result: ok|\b0 errors\b/m
// What the Bash tool answers for a command that printed nothing.
const SILENT = /^(?:\(Bash completed with no output\))?$/

/**
 * Whether a check passed. The command's exit code tells only when nothing but
 * the check can set it: `pytest | tail` always exits with 0. Otherwise the
 * output decides, and null means it does not say.
 */
export function checkOutcome(check: Check, isError: boolean, text: string): Outcome | null {
  if (check.after === 'nothing' && !(isError && check.hasStepBefore)) {
    return isError ? 'failed' : 'passed'
  }
  if (check.after === 'and' && !isError) {
    return 'passed'
  }
  // tsc prints errors only.
  if (/(?:^| )tsc\b/.test(check.key) && SILENT.test(text.trim())) {
    return 'passed'
  }
  const summary = text.replace(ONE_PASSED, '')
  return SAYS_FAILED.test(summary) ? 'failed' : SAYS_PASSED.test(summary) ? 'passed' : null
}

const STUCK_AT = 2
// A check that has not run for this many turns belongs to work that was dropped.
const FORGET_AFTER = 2

/** The failing checks after one more run. A pass clears the check, and a pass of the whole suite clears its parts. */
export function recordCheck(failing: ModelRouterFailing, key: string, outcome: Outcome): ModelRouterFailing {
  if (outcome === 'failed') {
    return { ...failing, [key]: { fails: (failing[key]?.fails ?? 0) + 1, idle: 0 } }
  }
  return Object.fromEntries(Object.entries(failing).filter(([k]) => k !== key && !k.startsWith(`${key} `)))
}

/** The failing checks once a turn has ended. */
export function afterTurn(failing: ModelRouterFailing): ModelRouterFailing {
  return Object.fromEntries(
    Object.entries(failing)
      .map(([k, c]) => [k, { ...c, idle: c.idle + 1 }] as const)
      .filter(([, c]) => c.idle <= FORGET_AFTER),
  )
}

/** Whether a check has failed twice in a row: the proof that more thinking is needed. */
export function isStuck(failing: ModelRouterFailing): boolean {
  return Object.values(failing).some(c => c.fails >= STUCK_AT)
}

export const ROOT_CAUSE_NOTE =
  '[model-router] The same check has now failed twice. Stop editing. Find the root cause first: read the whole error, check the assumption behind the last fix, and only then make one change.'

// ---- What the router says ----

const TAGS = ALL.map(level => `#${level}`).join(', ')

/** The hidden note Claude reads beside the message, so it can answer "which effort are you on?". */
export function routeNote(pick: ModelRouterPick, threadLevel: ModelRouterLevel | null, isSteppedUp: boolean): string {
  const run = threadLevel === null ? null : levelFor(pick, threadLevel, isSteppedUp)
  const reason = pick.why === '' ? '' : `: ${pick.why}`
  return [
    run === null
      ? `[model-router] Effort for this message: ${pick.level}, or the thread's own setting if that is lower or max (${pick.by}${reason}).`
      : `[model-router] Effort for this message: ${run.level} (${run.why}${reason}). The thread is set to ${threadLevel}.`,
    pick.failure !== null
      ? 'The rating model failed: tell the user so in one short line of your reply.'
      : 'Mention it only if the user asks about effort or routing.',
    `The router does not choose the model. To force a level the user types ${TAGS} in a message.`,
  ].join(' ')
}

/** The text /route prints. */
export function describeRouter(
  isOff: boolean,
  status: string,
  levels: Guides,
  classifier: ModelRouterClassifier,
): string {
  return [
    `Model router is ${isOff ? 'OFF (your /effort setting applies)' : 'ON'}.`,
    `Last turn: ${status}`,
    '',
    ...RATED.map(level => `  ${level}: ${levels[level]}`),
    '',
    `Rated by ${classifier.model} with the last ${classifier.contextMessages} messages. If that fails: ${DEFAULT_LEVEL}.`,
    `The thread's own setting is the ceiling. Type ${TAGS} in a message to force a level.`,
    'Edit hooks/rules.ts to change this. /route off or /route on to switch.',
  ].join('\n')
}
