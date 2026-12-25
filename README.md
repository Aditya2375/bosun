# bosun

A tool-calling agent whose runtime you can read, and whose every step is on screen. Schema
validation, a policy gate, retries with backoff, step and time budgets, and a trace that shows the
exact arguments and the exact result of each call.

**Live:** https://aditya2375.github.io/bosun/

No API key. The default planner is a declarative plan, so the demo runs offline; point the page at
a local model (Ollama or any OpenAI-compatible endpoint) and the same loop asks a model for each
next action instead.

## The loop

```
plan → validate → policy → run (with retries) → observe → repeat → answer
```

Every arrow is a place where agents usually fail, so every arrow is explicit:

- **validate.** Tools declare a JSON schema. Extra arguments, wrong types, out-of-range values and
  unknown tools are rejected before the handler runs. A rejected call is an event, not an exception.
- **policy.** A tool can exist and still be denied. The page ships an allow list you can edit: put
  `calculate` in it and run a plan that searches, and the search call is refused before it touches
  the index.
- **retries.** A throwing tool is retried with linear backoff up to a configured limit, then
  reported and skipped so the run can continue. `tests/agent.test.mjs` uses a tool that fails twice
  and checks the third attempt succeeds.
- **budgets.** Steps, tool calls and wall time all have ceilings. A planner that never finishes is
  halted by the step budget, which is also tested.
- **trace.** `runAgent` is an async generator. The page renders each event as it happens; the tests
  collect the same events and assert the sequence.

## Tools

| tool | arguments | what it does |
| --- | --- | --- |
| `search` | `query`, `limit` 1–20 | BM25 over 1,334 chunks of the Rust book |
| `chapter_stats` | `chapter` | characters, chunk count, top terms |
| `corpus_stats` | none | chapters, chunks, characters |
| `count_matches` | `term` | how many chunks contain a term |
| `calculate` | `expression` | arithmetic only |

`calculate` is a recursive-descent parser over numbers, parentheses, `+ - * / %`. It rejects
anything else before tokenising, because `eval()` on model output is how you get owned.

## Plans

A plan is data: a list of tool calls. Later calls read earlier results by reference —
`$1.hits.0.chapter` is the chapter id returned by the first call — which the runtime resolves after
validating that the shape exists. You can edit the plan in the page.

The three shipped plans each need 2–4 calls, e.g. "Do lifetimes or traits get more coverage in the
book, and by how much?" → `count_matches(lifetime)`, `count_matches(trait)`, `calculate($1.count /
$2.count)` → 49 and 246, ratio 0.20.

## Model planner

```bash
OLLAMA_ORIGINS=* ollama serve
ollama pull llama3.2
```

Set the endpoint and model, press "run with model". The planner sends the tool schemas and the
observations so far, expects one JSON action back (`{"type":"tool","name":...,"args":...}` or
`{"type":"final","answer":...}`), and parses it defensively: fenced JSON is accepted, anything else
is a failed step. The loop, validation, policy and budgets are identical to the offline planner.

## Test it

```bash
node tests/agent.test.mjs
```

Covers: all three demo plans end to end with real answers; the step budget halting a looping
planner; a flaky tool retried twice then succeeding; a schema violation and an unknown tool both
refused without touching the index; an allow list denying a registered tool while permitting
another; the calculator refusing non-arithmetic input; and a `$1.hits.0.chapter` reference
resolving to a real chapter.

## If someone asks how it was built

- **Why a generator instead of callbacks?** The loop's output is a stream of events, and a
  generator makes that stream the API: the UI renders it, the tests assert on it, and nothing has
  to know about the DOM.
- **Why not LangChain or an agent framework?** The interesting part is the boundary between the
  model and the tools — validation, policy, budgets, failure. A framework hides exactly that.
- **How do you stop it doing something stupid?** Tools are the only capability, each is schema
  bound, the policy gate sits in front of them, and the budgets cap the blast radius. There is no
  shell, no network call, and no filesystem in the registry.
- **What breaks at scale?** Tool output goes into the model's context verbatim, so a large
  observation will blow the window. The next step is a summarise-on-observation policy, plus
  per-tool timeouts with cancellation.

## Licence

MIT. Corpus: *The Rust Programming Language*, MIT OR Apache-2.0, © The Rust Project Developers.
