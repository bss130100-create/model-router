# Rating eval

Real messages, each with the level chosen **before** any run (`ideal`) and the levels that count as
right (`ok`). It measures the rating model, not the model that does the work.

```
python3 eval/run_eval.py --cases <cases.json>   # 3 runs per message, about $0.02 of Haiku
python3 -m unittest discover eval               # offline tests, free
```

The real messages are private and not in this repo. `sample-cases.json` holds made-up ones in the same
format, and covers the high and xhigh levels that the private set has few of: `context` holds plain
`{role, text}` messages; `thread_rows` holds raw session rows, where Claude's replies are reply-tool
calls (`toolUses`) with empty text.

Each message runs two ways:

- **context**: the typed words plus up to 6 earlier messages.
- **thread**: how a project thread delivers it: wrapped in XML, with rows in between that hold only tool
  calls. Messages from the project chat have no thread form, since the router never runs there.

The run copies `hooks/route.ts`, `hooks/rules.ts` and `types/` into a throwaway mod and rates each message
with the router's own functions. It exits 1 when either mode falls below its floor (95% context, 90%
thread). A call that still fails after one retry counts as a miss. Every miss is printed with the
rating model's reason.

A label may change only for a reason that doesn't depend on what the rating model picked. The case then
carries a `label_note` saying why.

Results of 1.0.0 (22 Dec 2026, 5 runs per message). Older versions had other levels, so their numbers
can't be compared.

| cases | context | thread |
| --- | --- | --- |
| 33 private | 162/165 (3 too high) | 116/120 (4 too high) |
| 12 made up | 60/60 | 60/60 |

The guides were reworded after a first run scored 144/165 and 92/120; no label changed. The reply is JSON with
the reason first: with the level first, about 1 in 100 replies ended in a stray comma, and as plain text
Haiku kept writing after the answer.
