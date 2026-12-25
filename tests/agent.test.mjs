// The loop is the product, so the loop is what is tested: tool sequences,
// budgets, retries, validation and policy.

import { readFileSync } from 'node:fs';
import { buildIndex } from '../src/index.js';
import { createRegistry, evaluateExpression } from '../src/tools.js';
import { runAgent, defaultPolicy } from '../src/agent.js';
import { planPlanner, DEMOS } from '../src/planner.js';

const book = JSON.parse(readFileSync(new URL('../data/book.json', import.meta.url)));
const index = buildIndex(book.docs);
const registry = createRegistry(index);
console.log(`index: ${index.size.chapters} chapters, ${index.size.chunks} chunks, ${index.size.chars} chars`);

let failures = 0;
const check = (name, condition, detail = '') => {
  if (condition) console.log(`ok   ${name}`);
  else { console.log(`FAIL ${name} ${detail}`); failures++; }
};

async function collect(gen) {
  const events = [];
  for await (const e of gen) events.push(e);
  return events;
}

// 1. every demo plan runs end to end and answers with real numbers
for (const demo of DEMOS) {
  const events = await collect(runAgent({ task: demo.question, planner: planPlanner(demo.plan, demo.final), registry }));
  const final = events.find((e) => e.type === 'final');
  const calls = events.filter((e) => e.type === 'call');
  check(`demo ${demo.id} reaches a final answer`, Boolean(final), JSON.stringify(events.map((e) => e.type)));
  check(`demo ${demo.id} used ${demo.plan.length} tools`, calls.length === demo.plan.length, `got ${calls.length}`);
  check(`demo ${demo.id} answer is not an error`, final && !/could not|failed/i.test(final.answer), final && final.answer);
  if (final) console.log(`     -> ${final.answer}`);
}

// 2. the step budget stops a planner that never finishes
const looping = async () => ({ type: 'tool', name: 'corpus_stats', args: {} });
const halted = await collect(runAgent({ task: 'loop', planner: looping, registry, limits: { maxSteps: 3 } }));
check('step budget halts the run', halted[halted.length - 1].type === 'halt', halted.map((e) => e.type).join(','));

// 3. a failing tool is retried, then reported, and the run continues
let attempts = 0;
const flaky = {
  description: 'fails twice then works',
  parameters: { type: 'object', properties: {} },
  run() { attempts++; if (attempts < 3) throw new Error('transient'); return { value: 42 }; },
};
registry.set('flaky', flaky);
const retryEvents = await collect(runAgent({
  task: 'retry',
  registry,
  limits: { retries: 2 },
  planner: planPlanner([{ tool: 'flaky', args: {} }]),
}));
check('flaky tool retried twice then succeeded', attempts === 3 && retryEvents.filter((e) => e.type === 'retry').length === 2, `attempts ${attempts}`);

// 4. bad arguments never reach the handler
const before = index.size.chunks;
const badEvents = await collect(runAgent({
  task: 'bad args',
  registry,
  planner: planPlanner([{ tool: 'search', args: { query: 'ownership', limit: 500 } }, { tool: 'nope', args: {} }]),
}));
check('schema rejects limit above maximum', badEvents.some((e) => e.type === 'invalid' && /maximum/.test(e.error)));
check('unknown tool is rejected', badEvents.some((e) => (e.type === 'denied' && /not registered/.test(e.reason)) || (e.type === 'invalid' && /unknown tool/.test(e.error))));
check('index untouched by rejected calls', index.size.chunks === before);

// 5. policy can block a tool even though it exists
const blocked = await collect(runAgent({
  task: 'policy',
  registry,
  policy: defaultPolicy(registry, ['calculate']),
  planner: planPlanner([{ tool: 'search', args: { query: 'ownership' } }, { tool: 'calculate', args: { expression: '1+1' } }]),
}));
check('allow list denies a registered tool', blocked.some((e) => e.type === 'denied' && e.tool === 'search'));
check('allow list permits the allowed tool', blocked.some((e) => e.type === 'observation' && e.tool === 'calculate'));

// 6. arithmetic tool refuses anything that is not arithmetic
let rejected = 0;
for (const bad of ['alert(1)', '1;2', 'process.exit()', '9**9**9']) {
  try { evaluateExpression(bad); } catch { rejected++; }
}
check('calculator rejects non-arithmetic input', rejected === 4, `rejected ${rejected}/4`);

// 7. references resolve from earlier observations
const refEvents = await collect(runAgent({
  task: 'refs',
  registry,
  planner: planPlanner([
    { tool: 'search', args: { query: 'borrow checker', limit: 3 } },
    { tool: 'chapter_stats', args: { chapter: '$1.hits.0.chapter' } },
  ]),
}));
const stats = refEvents.find((e) => e.type === 'observation' && e.tool === 'chapter_stats');
check('$1.hits.0.chapter resolved to a real chapter', Boolean(stats && stats.result && stats.result.chars > 0), JSON.stringify(stats && stats.result));

console.log(failures === 0 ? '\nall agent tests passed' : `\n${failures} failures`);
process.exit(failures === 0 ? 0 : 1);
