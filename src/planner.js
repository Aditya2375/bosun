// Two planners, one runtime.
//
// planPlanner walks a declarative plan: a list of tool calls where later calls can
// refer to earlier results with $1.hits.0.chapter. It needs no model, which is
// why the demo works offline and why the tests can assert exact sequences.
//
// modelPlanner asks an OpenAI-compatible endpoint for the next action as JSON.
// Same loop, same validation, same budgets.

export function planPlanner(plan, final) {
  let index = 0;
  return async function next(state) {
    if (index >= plan.length) {
      return { type: 'final', answer: final ? final(state.observations) : summarise(state.observations) };
    }
    const step = plan[index++];
    return { type: 'tool', name: step.tool, args: step.args, thought: step.thought };
  };
}

export function summarise(observations) {
  if (!observations.length) return 'No tool ran.';
  const last = observations[observations.length - 1];
  if (last.error) return `The last tool failed: ${last.error}`;
  return JSON.stringify(last.result).slice(0, 400);
}

export function modelPlanner({ endpoint, model, tools, fetchImpl = fetch }) {
  const messages = [];
  return async function next(state) {
    if (!messages.length) {
      messages.push({
        role: 'system',
        content: [
          'You are an agent with tools. Reply with JSON only, no prose.',
          'To call a tool: {"type":"tool","name":"<tool>","args":{...},"thought":"<one short sentence>"}',
          'To finish: {"type":"final","answer":"<the answer, with the numbers you found>"}',
          'Use the smallest number of tool calls that answers the question. Never invent a result you did not observe.',
          `Tools: ${JSON.stringify(tools)}`,
        ].join('\n'),
      });
      messages.push({ role: 'user', content: state.task });
    }
    for (const obs of state.observations.slice(messages.filter((m) => m.role === 'tool').length)) {
      messages.push({ role: 'tool', content: JSON.stringify(obs.error ? { error: obs.error } : obs.result).slice(0, 2000) });
    }
    const res = await fetchImpl(`${endpoint.replace(/\/$/, '')}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model, messages, temperature: 0, stream: false }),
    });
    if (!res.ok) throw new Error(`model endpoint returned HTTP ${res.status}`);
    const data = await res.json();
    const text = data.choices?.[0]?.message?.content ?? '';
    messages.push({ role: 'assistant', content: text });
    const json = extractJson(text);
    if (!json) throw new Error('model did not return a JSON action');
    return json;
  };
}

export function extractJson(text) {
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/);
  const candidate = fenced ? fenced[1] : text;
  const start = candidate.indexOf('{');
  const end = candidate.lastIndexOf('}');
  if (start === -1 || end <= start) return null;
  try {
    return JSON.parse(candidate.slice(start, end + 1));
  } catch {
    return null;
  }
}

export const DEMOS = [
  {
    id: 'lifetimes-vs-traits',
    question: 'Do lifetimes or traits get more coverage in the book, and by how much?',
    plan: [
      { tool: 'count_matches', args: { term: 'lifetime' }, thought: 'Count chunks that mention lifetimes.' },
      { tool: 'count_matches', args: { term: 'trait' }, thought: 'Count chunks that mention traits.' },
      { tool: 'calculate', args: { expression: '$1.count / $2.count' }, thought: 'Divide one count by the other.' },
    ],
    final: (obs) => {
      const a = obs[0]?.result?.count ?? 0;
      const b = obs[1]?.result?.count ?? 0;
      const ratio = obs[2]?.result?.value;
      return `Lifetimes appear in ${a} chunks and traits in ${b}, a ratio of ${Number(ratio).toFixed(2)}.`;
    },
  },
  {
    id: 'borrow-checker-biggest-chapter',
    question: 'Which chapter talks about the borrow checker the most, and how long is it?',
    plan: [
      { tool: 'search', args: { query: 'borrow checker', limit: 6 }, thought: 'Find the passages that discuss the borrow checker.' },
      { tool: 'chapter_stats', args: { chapter: '$1.hits.0.chapter' }, thought: 'Get the size of the top chapter.' },
    ],
    final: (obs) => {
      const top = obs[0]?.result?.hits?.[0];
      const stats = obs[1]?.result;
      if (!top || !stats) return 'I could not find a chapter for that.';
      return `${top.title} (${top.chapter}) ranks first, with ${stats.chars.toLocaleString()} characters across ${stats.chunks} chunks.`;
    },
  },
  {
    id: 'ownership-share',
    question: 'What share of the book is the ownership chapter?',
    plan: [
      { tool: 'chapter_stats', args: { chapter: 'ch04-01-what-is-ownership' }, thought: 'Measure the chapter.' },
      { tool: 'chapter_stats', args: { chapter: 'ch04-02-references-and-borrowing' }, thought: 'Measure its neighbour for comparison.' },
      { tool: 'corpus_stats', args: {}, thought: 'Get the size of the whole book.' },
      { tool: 'calculate', args: { expression: '($1.chars + $2.chars) / $3.chars * 100' }, thought: 'Two chapters as a percentage of the corpus.' },
    ],
    final: (obs) => {
      const share = obs[3]?.result?.value;
      return share === undefined ? 'I could not compute that.' : `Ownership and borrowing together are ${Number(share).toFixed(2)}% of the corpus.`;
    },
  },
];
