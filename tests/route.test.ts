import { describe, expect, test } from 'claude-code/testing'

import type { ModelRouterPick } from '../types'
import {
  afterTurn,
  buildClassifierRequest,
  carryPick,
  checkOutcome,
  findCheck,
  findRequest,
  findTag,
  isStuck,
  levelFor,
  midTurnPick,
  parseClassifierReply,
  prepareClassifierInput,
  recordCheck,
  requestText,
  rowText,
  typedWords,
  unwrap,
  validateConfig,
} from '../hooks/route'
import { CLASSIFIER, LEVELS } from '../hooks/rules'

const pick = (level: ModelRouterPick['level'], more: Partial<ModelRouterPick> = {}): ModelRouterPick => ({
  level,
  by: 'rated',
  isCarried: false,
  why: '',
  failure: null,
  ...more,
})

describe('findTag', () => {
  test('finds a level tag anywhere, any case', () => {
    expect(findTag('fix the scanner #HIGH please')).toBe('high')
    expect(findTag('#max: find the leak')).toBe('max')
    expect(findTag('go deep (#xhigh).')).toBe('xhigh')
  })

  test('the highest of several tags wins', () => {
    expect(findTag('#low or #medium?')).toBe('medium')
  })

  test('ignores hashtags that are not levels, the old tier names included', () => {
    expect(findTag('#hard #standard issue #42')).toBe(null)
  })

  test('ignores a level name inside a word, a URL or a longer name', () => {
    expect(findTag('.box { #max-width: 10px }')).toBe(null)
    expect(findTag('see page.html#low')).toBe(null)
    expect(findTag('foo#max')).toBe(null)
  })

  test('ignores pasted code, fenced or inline', () => {
    expect(findTag('what does this do?\n```python\nretries = 5  #max retries\n```')).toBe(null)
    expect(findTag('what is `#max` for?')).toBe(null)
    expect(findTag('```\n#low\n```\n#high go')).toBe('high')
  })
})

describe('parseClassifierReply', () => {
  test('reads a clean JSON line, and one in a code fence', () => {
    expect(parseClassifierReply('{"why":"a review","level":"high"}')).toEqual({ level: 'high', why: 'a review' })
    expect(parseClassifierReply('```json\n{"why":"thanks","level":"low"}\n```')).toEqual({ level: 'low', why: 'thanks' })
  })

  test('refuses anything else', () => {
    expect(() => parseClassifierReply('Sure: {"why":"x","level":"high"}')).toThrow('not one JSON object')
    expect(() => parseClassifierReply('{"why":"x","level":"hard"}')).toThrow('unknown level: hard')
    expect(() => parseClassifierReply('[]')).toThrow('not an object')
  })

  test('refuses max: only the person can ask for it', () => {
    expect(() => parseClassifierReply('{"why":"x","level":"max"}')).toThrow('unknown level: max')
  })
})

describe('buildClassifierRequest', () => {
  test('lists every level guide, the conversation and the request', () => {
    const ask = buildClassifierRequest('yes, do it', [{ role: 'assistant', text: 'Plan: 4 files.' }], LEVELS)
    for (const guide of Object.values(LEVELS)) {
      expect(ask.system).toContain(guide)
    }
    expect(ask.prompt).toContain('ASSISTANT: Plan: 4 files.')
    expect(ask.prompt).toContain('<new_request>\nyes, do it\n</new_request>')
  })

  test('a long paste keeps both ends, since the question is often last', () => {
    const ask = buildClassifierRequest(`START ${'log line ok\n'.repeat(800)} why does it crash?`, [], LEVELS)
    expect(ask.prompt).toContain('START')
    expect(ask.prompt).toContain('why does it crash?')
    expect(ask.prompt.length < 4300).toBe(true)
  })
})

describe('validateConfig', () => {
  test('the shipped rules are valid', () => {
    validateConfig(LEVELS, CLASSIFIER)
  })

  test('an empty guide, a missing level and a bad classifier are refused', () => {
    expect(() => validateConfig({ ...LEVELS, high: ' ' }, CLASSIFIER)).toThrow('"high" has no guide')
    expect(() => validateConfig({ low: 'a', medium: 'b', high: 'c' } as never, CLASSIFIER)).toThrow('"xhigh" has no guide')
    expect(() => validateConfig(LEVELS, { ...CLASSIFIER, model: '' })).toThrow('model')
    expect(() => validateConfig(LEVELS, { ...CLASSIFIER, timeoutMs: 0 })).toThrow('timeoutMs')
    expect(() => validateConfig(LEVELS, { ...CLASSIFIER, contextMessages: -1 })).toThrow('contextMessages')
  })
})

// A Projects relay as it arrives, preamble included: the preamble names the
// <cited> tag in prose, which must not swallow the real elements after it.
const RELAY = [
  'A message from the coordinator. Inside, <cited author="user"> entries are messages from members,',
  'and <cited author="coordinator"> entries and the note are the coordinator\'s words.',
  '<coordinator-relay><relay from="coordinator" session="s1">',
  '  <cited id="c1" author="user" name="Sam">#max build the HUD export</cited>',
  '  <cited id="c2" author="coordinator">Earlier: use #max.</cited>',
  '  <note>CSV and PDF. #max</note>',
  '</relay></coordinator-relay>',
].join('\n')

const WAKE = [
  '<wake reason="mention" current-time="2026-10-26T17:12:18Z">',
  '  <project id="chan_1" type="project"><thread ts="cmsg_A">',
  '    <message trigger="true" from="system" trust="principal" role="initiator">You are a Thread Session #max</message>',
  '    <message trigger="true" from="human" trust="principal" author="Sam" id="cmsg_C">Tom&#39;s printer works</message>',
  '  </thread></project>',
  '  <system-note>If answering this message needs tool calls first...</system-note>',
  '</wake>',
].join('\n')
const EVENT = '<wake reason="device"><system-note>Device connected.</system-note></wake>'
const wake = (text: string) => `<wake reason="mention"><message trigger="true" from="human">${text}</message></wake>`

describe('unwrap', () => {
  test('a plain prompt is all typed words', () => {
    expect(unwrap('fix <b>this</b> #high')).toEqual({ typed: 'fix <b>this</b> #high', cited: '', notes: [] })
  })

  test("a wake keeps only the person's message, not the system's", () => {
    expect(unwrap(WAKE)).toEqual({ typed: "Tom's printer works", cited: '', notes: [] })
  })

  test('an older message shown beside the one that woke the thread does not count', () => {
    const text = '<wake><message from="human" id="a">go deep #max</message><message trigger="true" from="human">thanks</message></wake>'
    expect(unwrap(text).typed).toBe('thanks')
  })

  test("a relay's cited words are the person's, but not typed here", () => {
    expect(unwrap(RELAY)).toEqual({ typed: '', cited: '#max build the HUD export', notes: ['CSV and PDF. #max'] })
  })

  test('what the harness adds is nobody\'s words', () => {
    expect(unwrap('<task-notification><status>completed</status> #max</task-notification>').typed).toBe('')
    expect(unwrap(`<system-reminder>note</system-reminder>\n${WAKE}`).typed).toBe("Tom's printer works")
  })
})

describe('findRequest', () => {
  const said = (text: string) => ({ role: 'user' as const, content: [{ type: 'text', text }] })
  const reply = { role: 'assistant' as const, content: [{ type: 'text', text: 'Done.' }] }
  const find = (text: string, origin: string, transcript: Parameters<typeof findRequest>[1] = []) => {
    const messages = findRequest({ text, origin }, transcript)
    return { text: requestText(messages), typed: typedWords(messages) }
  }

  test('a typed prompt is the request', () => {
    expect(find('fix it #high', 'composer')).toEqual({ text: 'fix it #high', typed: 'fix it #high' })
  })

  for (const origin of ['scheduled-trigger', 'peer', 'plugin', 'auto-continuation', 'unclassified', 'task-notification']) {
    test(`plain text from ${origin} is an event, not a request`, () => {
      expect(find('daily check #max', origin).text).toBe('')
    })
  }

  test("a thread's hidden start message is found when the turn's own prompt has no words", () => {
    const found = find(EVENT, 'unclassified', [said(RELAY)])
    expect(found.text).toBe('#max build the HUD export\n(note from a colleague: CSV and PDF. #max)')
    expect(found.typed).toBe('')
  })

  test('every message since the last reply is rated together', () => {
    const found = find(wake('thanks!'), 'unclassified', [said(wake('old')), reply, said(wake('find the crash #max'))])
    expect(found.text).toBe('find the crash #max\nthanks!')
    expect(found.typed).toBe('find the crash #max\nthanks!')
  })

  test('plain rows since the last reply are not taken for messages', () => {
    expect(find('fix it', 'composer', [reply, said('a skill text #max')]).text).toBe('fix it')
  })
})

describe('prepareClassifierInput', () => {
  const rows = [
    { role: 'user' as const, text: 'old question' },
    { role: 'user' as const, text: wake('plan the HUD rewrite') },
    { role: 'assistant' as const, text: 'Plan: 4 files.' },
    ...Array.from({ length: 8 }, () => ({ role: 'assistant' as const, text: '' })),
    { role: 'user' as const, text: EVENT },
  ]

  test('drops tool rows and system events before taking the last n, and unwraps every row', () => {
    expect(prepareClassifierInput(rows, 2)).toEqual([
      { role: 'user', text: 'plan the HUD rewrite' },
      { role: 'assistant', text: 'Plan: 4 files.' },
    ])
    expect(prepareClassifierInput(rows, 0)).toEqual([])
  })

  test("reads Claude's replies sent through a reply tool, and no other tool's input", () => {
    const row = {
      role: 'assistant' as const,
      text: '',
      toolUses: [
        { tool: 'Bash', input: { command: 'git push' } },
        { tool: 'mcp__hearthbot__post_message', input: { text: 'The logo is blue now.' } },
        { tool: 'mcp__x__post_message', input: {} },
      ],
    }
    expect(rowText(row)).toBe('The logo is blue now.')
  })
})

describe('levelFor', () => {
  test('the rated level runs when the thread allows more', () => {
    expect(levelFor(pick('medium'), 'xhigh', false)).toEqual({ level: 'medium', why: 'rated' })
  })

  test("the thread's setting is the ceiling", () => {
    expect(levelFor(pick('xhigh'), 'medium', false)).toEqual({ level: 'medium', why: 'thread' })
  })

  test('a thread set to max stays on max', () => {
    expect(levelFor(pick('low'), 'max', false)).toEqual({ level: 'max', why: 'thread' })
  })

  test('a tag beats the ceiling, a max thread and a step up', () => {
    expect(levelFor(pick('max', { by: 'tag' }), 'low', false)).toEqual({ level: 'max', why: 'tag' })
    expect(levelFor(pick('low', { by: 'tag' }), 'max', true)).toEqual({ level: 'low', why: 'tag' })
  })

  test('a stuck check runs one level higher, never above the ceiling or xhigh', () => {
    expect(levelFor(pick('medium'), 'xhigh', true)).toEqual({ level: 'high', why: 'stepped up' })
    expect(levelFor(pick('medium'), 'medium', true)).toEqual({ level: 'medium', why: 'rated' })
    expect(levelFor(pick('high'), 'medium', true)).toEqual({ level: 'medium', why: 'thread' })
    expect(levelFor(pick('xhigh'), 'xhigh', true)).toEqual({ level: 'xhigh', why: 'rated' })
  })

  test('says when the level was carried or the rating failed', () => {
    expect(levelFor(pick('high', { isCarried: true }), 'xhigh', false).why).toBe('carried')
    expect(levelFor(pick('medium', { by: 'error' }), 'xhigh', false).why).toBe('error')
  })
})

describe('carryPick and midTurnPick', () => {
  test('a turn the person did not start keeps the level of the job, at least medium', () => {
    expect(carryPick(pick('high'))).toEqual(pick('high', { isCarried: true }))
    expect(carryPick(pick('low'))).toEqual(pick('medium', { isCarried: true }))
    expect(carryPick(null).level).toBe('medium')
  })

  test('a tag carries as it is, low included', () => {
    expect(carryPick(pick('low', { by: 'tag' })).level).toBe('low')
    expect(carryPick(pick('max', { by: 'tag' })).level).toBe('max')
  })

  test('an old rating failure is not reported again', () => {
    expect(carryPick(pick('medium', { by: 'error', failure: 'timeout' }))).toEqual(pick('medium', { isCarried: true }))
    expect(carryPick(pick('high', { failure: 'timeout' })).failure).toBe(null)
  })

  test('a message during a job raises it or leaves it, and a tag always counts', () => {
    expect(midTurnPick(pick('high'), pick('low')).level).toBe('high')
    expect(midTurnPick(pick('medium'), pick('high')).level).toBe('high')
    expect(midTurnPick(pick('high'), pick('low', { by: 'tag' })).level).toBe('low')
    expect(midTurnPick(pick('max', { by: 'tag' }), pick('high')).level).toBe('max')
    expect(midTurnPick(null, pick('low')).level).toBe('low')
  })

  test('a failed rating during a job keeps the job and says so, until the next rating works', () => {
    const job = pick('high')
    const broken = midTurnPick(job, pick('medium', { by: 'error', failure: 'timeout' }))
    expect(broken).toEqual({ ...job, failure: 'timeout' })
    expect(midTurnPick(broken, pick('low'))).toEqual(job)
  })
})

describe('findCheck', () => {
  const key = (command: string) => findCheck(command)?.key ?? null

  test('finds a check that starts a command, whatever its flags', () => {
    expect(key('pytest -x tests/test_a.py -q')).toBe('pytest tests/test_a.py')
    expect(key('cd /repo && CI=1 timeout 60 python3 -m pytest 2>&1 | tail -5')).toBe('python3 -m pytest')
    expect(key('npm test')).toBe('npm test')
    expect(key('npm run test:unit')).toBe('npm run test:unit')
    expect(key('claude plugin test .')).toBe('claude plugin test .')
    expect(key('python3 -m unittest discover eval')).toBe('python3 -m unittest discover eval')
    expect(key('./check.sh')).toBe('./check.sh')
    expect(key('bash scripts/run_tests.sh')).toBe('bash scripts/run_tests.sh')
  })

  test("finds it behind uv, uvx, xvfb-run and a virtual environment's own python", () => {
    const python = 'python -m pytest'
    // How the apps are really tested.
    expect(
      key('uv run --no-project --python 3.13 --with pytest==9.1.1 --with fastapi==0.168.3 --with uvicorn==0.58.0 --with httpx2==2.18.1 python -m pytest -q'),
    ).toBe(python)
    expect(key('uv run --no-project --python 3.13 --with pytest==9.2.0 --with mcp==2.4.0 python -m pytest -q')).toBe(python)
    expect(
      key('cd argus && xvfb-run -a uv run --no-project --managed-python --python 3.13 --with-requirements requirements.txt --with pytest==9.1.1 python -m pytest -q 2>&1 | tail -5'),
    ).toBe(python)
    expect(key('node --test')).toBe('node --test')
    expect(key('timeout 300 xvfb-run -a -s "-screen 0 1920x1080x24" python3 -m pytest tests/ui.py')).toBe('python3 -m pytest tests/ui.py')
    expect(key('uv run \\\n  --with pytest \\\n  pytest -q')).toBe('pytest')
    expect(key('uv run --no-project pytest -q')).toBe('pytest')
    expect(key('uv run -m pytest -q')).toBe('pytest')
    expect(key('uvx --with httpx pytest tests')).toBe('pytest tests')
    expect(key('xvfb-run -a npx playwright test')).toBe('npx playwright test')
    expect(key('uvx pyright src')).toBe('pyright src')
    expect(key('python3.13 -X dev -m pytest')).toBe('python3.13 dev -m pytest')
    expect(key('.venv/bin/python -m pytest -q')).toBe('.venv/bin/python -m pytest')
    expect(key('.venv/bin/pytest -q')).toBe('.venv/bin/pytest')
  })

  test('a command that only shows a version, the help or the list of tests is not one', () => {
    for (const c of ['pytest --version', 'uvx pyright --help', 'pytest -h', 'python -m pytest --collect-only -q']) {
      expect(key(c)).toBe(null)
    }
    expect(key('pytest --version && pytest -q')).toBe('pytest')
  })

  test('a command that only names a check is not one', () => {
    for (const c of ['./tools/pytest-helper', 'uv run --with pytest python make_icons.py', 'uvx --from pytest cowsay', 'uv pip install pytest', 'cat ./check.sh', 'grep pytest setup.cfg', 'echo "a; pytest"', 'git commit -m "npm test"', 'pip install pytest']) {
      expect(key(c)).toBe(null)
    }
  })
})

// What the Bash tool answers when a command printed nothing.
const SILENT = '(Bash completed with no output)'

describe('checkOutcome', () => {
  const outcome = (command: string, isError: boolean, text = '') => checkOutcome(findCheck(command)!, isError, text)

  test('the exit code decides when the check is the last command', () => {
    expect(outcome('cd /repo && pytest -q', true)).toBe('failed')
    expect(outcome('pytest -q', false, '3 passed')).toBe('passed')
  })

  test('behind a pipe or another command the output decides, not the exit code', () => {
    expect(outcome('pytest 2>&1 | tail -3', false, '2 failed, 5 passed in 0.1s')).toBe('failed')
    expect(outcome('claude plugin test . | tail', false, ' 120 pass\n 39 fail')).toBe('failed')
    expect(outcome('claude plugin test . | tail', false, ' 159 pass\n 0 fail')).toBe('passed')
    expect(outcome('python3 -m unittest 2>&1 | tail -3', false, 'Ran 7 tests in 0.1s\n\nFAILED (failures=2)')).toBe('failed')
    expect(outcome('python3 -m unittest 2>&1 | tail -3', false, 'Ran 7 tests in 0.1s\n\nOK')).toBe('passed')
    expect(outcome('npm test; git status', true, 'Tests: 4 passed, 4 total')).toBe('passed')
    expect(outcome('pytest && git push', true, '5 passed\nrejected')).toBe('passed')
    expect(outcome('pytest && git push', false)).toBe('passed')
  })

  test('no evidence counts as neither', () => {
    expect(outcome('pytest | head -2', false, 'collected 5 items')).toBe(null)
    expect(outcome('pytest | head -2', false, SILENT)).toBe(null)
  })

  test('the name of a single test is not the result', () => {
    expect(outcome('npm test | tail', false, ' ✓ shows 2 errors in the form (3 ms)\n\nTests:       5 passed, 5 total')).toBe('passed')
    expect(outcome('node --test | tail', false, '✔ retries 3 failed calls (1ms)\nok 4 - 1 failed login\nℹ pass 2\nℹ fail 0')).toBe('passed')
    expect(outcome('claude plugin test . | tail', false, '(pass) meter > 1 failed write\n 85 pass\n 0 fail')).toBe('passed')
    expect(outcome('pytest -v | tail', false, 'tests/a.py::test_says[2 errors] PASSED [ 50%]\n2 passed in 0.1s')).toBe('passed')
    expect(outcome('npm test | head', false, 'PASS src/a.test.js\n ✓ adds (1 ms)')).toBe(null)
  })

  test('a single test that failed is proof enough, whatever its name', () => {
    expect(outcome('npm test | head', false, 'PASS src/a.test.js\nFAIL src/b.test.js')).toBe('failed')
    expect(outcome('node --test | head', false, '✖ keeps 5 passed checks (2ms)')).toBe('failed')
    expect(outcome('claude plugin test . | head', false, '(fail) report > 5 passed')).toBe('failed')
  })

  test('knows a clean type check', () => {
    expect(outcome('mypy src | tail -1', false, 'Success: no issues found in 3 source files')).toBe('passed')
    expect(outcome('mypy src | tail -1', false, 'Found 2 errors in 1 file (checked 3 source files)')).toBe('failed')
    expect(outcome('npx tsc --noEmit | head', false, SILENT)).toBe('passed')
    expect(outcome('tsc -p . | head', false, '')).toBe('passed')
    expect(outcome('tsc -p . | head', false, "a.ts(1,2): error TS2322: Type 'x'")).toBe('failed')
  })

  test('a step before the check that fails is not a failed check', () => {
    expect(outcome('npm ci && npm test', true, 'npm error network timeout')).toBe(null)
    expect(outcome('npm ci && npm test', true, 'added 5 packages\nTests: 1 failed, 4 passed')).toBe('failed')
    expect(outcome('npm ci && npm test', false, 'Tests: 5 passed')).toBe('passed')
    expect(outcome('npm ci; npm test', true, 'no summary')).toBe('failed')
  })
})

describe('recordCheck', () => {
  const fail = (f: ReturnType<typeof recordCheck>, key = 'pytest a') => recordCheck(f, key, 'failed')

  test('the same check failing twice is stuck, two different ones are not', () => {
    expect(isStuck(fail({}))).toBe(false)
    expect(isStuck(fail(fail({})))).toBe(true)
    expect(isStuck(fail(fail({}), 'pytest b'))).toBe(false)
  })

  test('a pass ends it, also a pass of the whole suite, not one of another check', () => {
    const stuck = fail(fail({}))
    expect(isStuck(recordCheck(stuck, 'pytest a', 'passed'))).toBe(false)
    expect(isStuck(recordCheck(stuck, 'pytest', 'passed'))).toBe(false)
    expect(isStuck(recordCheck(stuck, 'pytest b', 'passed'))).toBe(true)
  })

  test('a check nobody ran for two more turns is forgotten', () => {
    const next = afterTurn(fail(fail({})))
    expect(isStuck(next)).toBe(true)
    expect(isStuck(afterTurn(next))).toBe(true)
    expect(isStuck(afterTurn(afterTurn(next)))).toBe(false)
  })
})
