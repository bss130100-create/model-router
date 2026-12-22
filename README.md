# model-router

A Claude Code mod that picks the **effort level** for each message you send. A small, fast rating model (Haiku) reads the message and picks one of four levels. The mod never changes the model.

## Install

At the prompt of a Claude Code terminal session:

```
/plugin install model-router --marketplace bss130100-create/model-router
```

From a shell:

```
claude plugin marketplace add bss130100-create/model-router
claude plugin install model-router@mihai-mods
```

### In a cloud environment's setup script (pin a release)

Cloud environments cache the setup script's result for about seven days and
rebuild it only when the script text changes. So pin a release branch: the
script then changes with every update, which rebuilds the cache, and the last
line fails setup loudly if the wrong version got installed.

```
set -e
claude plugin marketplace add bss130100-create/model-router#release-1.0.0
claude plugin install model-router@mihai-mods
claude plugin list | grep -A1 "model-router@mihai-mods" | grep -q "Version: 1.0.0" || { echo "model-router: installed version is not 1.0.0" >&2; exit 1; }
```

To update: push a `release-<version>` branch, then change every `1.0.0` in the script.

## What it does

1. Before a message runs, Haiku reads it with the last 6 messages and picks a level.
   The context is how it understands short replies like "yes, do it".
2. Claude answers at that level. The status line shows it, for example `route: medium (rated)`.
3. The router watches the tests and type checks Claude runs, and steps up when Claude is stuck.

## Levels

| Level | For |
| --- | --- |
| low | thanks, yes/no, a status question |
| medium | explaining, and normal coding, also a feature with tests |
| high | planning, reviews, writing test cases, comparing options, a bug nobody understands yet, tricky design, security |
| xhigh | the same problem is still there after a failed fix |

**Your thread's own effort setting is the ceiling.** In a thread set to high, nothing rated runs
above high. A thread set to **max** stays on max, whatever the rating says. The router never asks
a question and never picks max itself.

**Stepping up.** When the same check (`pytest`, `npm test`, `tsc` and so on, see `CHECKS`) fails twice in
a row, Claude gets a hidden note to find the root cause before it edits again, and the next turn runs
one level higher, up to the thread's setting and never above xhigh. Once the check passes, the level
goes back to the rated one. A failing check that hasn't run for two turns is forgotten. Launchers in
front of a check (`uv run`, `uvx`, `xvfb-run`, `timeout`) are fine, and so is `| tail` behind it: then the
router reads the output, because the exit code is the one of `tail`.
The step waits for the next turn because Claude Code ignores a new effort in the middle of one.

**Tags.** Type `#low`, `#medium`, `#high`, `#xhigh` or `#max` anywhere in a message to force a level. A tag
skips the rating, beats the ceiling and lasts until your next message, also through turns you didn't
start. Only words you typed in this thread count: not a tag Claude wrote, one quoted from another
thread, one inside backticks, or `page.html#low` in a link.

**Turns you didn't start** (a background task finishing, a PR event, a scheduled wake) and slash commands
keep the level of your job, at least medium. A note from a colleague (another Claude) can raise that
level, never lower it, and never ends a tag.

**A restart** of a cloud container loses nothing: the level of your job and the failing checks are stored
with the conversation.

**A message you type while Claude works** can raise the running turn, but never lowers it. A tag always counts.

**Helper agents.** `Explore` only reads files, so it runs on Haiku 5.5 at low effort, unless Claude asked
for a certain model. Other helpers are left alone.

**Projects threads.** Messages there arrive wrapped in XML. The router reads your words, a colleague's
note and Claude's replies, and leaves out the rest. It also rates the hidden message that starts a thread.

If the rating fails (timeout, API error, unreadable answer), the message runs on medium, or on the running
turn's level when you typed it during a turn. The status line and Claude's reply say so. Your message is never blocked.

## The usage meter

After each turn the router adds one line to `<METER_DIR>/<session id>.jsonl`: the level and why it was picked,
the tokens, the time, how full the usage limits are, and how many checks passed and failed. Numbers only: never
a message, file name, command or rating reason. If the folder doesn't exist, the meter is off and the
status line says `meter off`. A failed write shows there too and never stops a turn.

```
python3 eval/meter_report.py <meter folder>
```

prints the use per level, how often the router stepped up, how often the check then passed, and
whether the router is worth keeping.

## Tuning it

Everything is in `hooks/rules.ts`: the guide Haiku reads for each level, the checks, the read-only helpers
and the meter's folder. Change a guide to move a kind of request up or down. A mistake in the guides
or the rating model's settings stops the mod from loading, and Claude Code shows the reason.

## Checking it

Ask Claude "which effort are you on?". The router adds a hidden one-line note to each message, so this
also works in Projects threads, where slash commands can't run. The proof is the session transcript
(`~/.claude/projects/<cwd>/<session>.jsonl`): each assistant row records the `effort` and
`message.model` that ran.

In terminal and desktop sessions:

- `/route` shows on or off, the last turn and every level.
- `/route off` stops the router; your own effort setting applies again. `/route on` starts it.

Each message costs one small Haiku call, about a second. It is separate, so it never touches the
conversation's prompt cache.

## Tests

```
claude plugin test .
python3 -m unittest discover eval
```

`eval/` also scores the rating model against real messages whose level was chosen before any run. See
`eval/README.md`.
