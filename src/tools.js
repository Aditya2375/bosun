// A tool registry. Each tool declares a JSON schema for its arguments and a
// handler. The agent can only call what is registered, and every call is
// validated before the handler runs.

export function createRegistry(index) {
  const registry = new Map();

  registry.set('search', {
    description: 'Search the corpus. Returns the top matching passages with chapter ids and scores.',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'words to look for' },
        limit: { type: 'integer', minimum: 1, maximum: 20, default: 5 },
      },
      required: ['query'],
    },
    run(args) {
      const hits = index.search(args.query, args.limit || 5);
      return {
        count: hits.length,
        hits: hits.map((h) => ({ chapter: h.docId, title: h.title, score: Number(h.score.toFixed(3)), snippet: h.text.replace(/\s+/g, ' ').slice(0, 160) })),
        totalChars: hits.reduce((n, h) => n + h.text.length, 0),
      };
    },
  });

  registry.set('chapter_stats', {
    description: 'Size facts for one chapter: characters, chunks, and its most used terms.',
    parameters: {
      type: 'object',
      properties: { chapter: { type: 'string', description: 'chapter id, e.g. ch04-02-references-and-borrowing' } },
      required: ['chapter'],
    },
    run(args) {
      const stats = index.chapterStats(args.chapter);
      if (!stats) throw new Error(`no chapter with id ${args.chapter}`);
      return stats;
    },
  });

  registry.set('calculate', {
    description: 'Evaluate an arithmetic expression. Numbers and + - * / ( ) % only.',
    parameters: {
      type: 'object',
      properties: { expression: { type: 'string', description: 'e.g. (12 * 3) / 7' } },
      required: ['expression'],
    },
    run(args) {
      return { expression: args.expression, value: evaluateExpression(args.expression) };
    },
  });

  registry.set('corpus_stats', {
    description: 'Size of the whole corpus: chapters, chunks, characters.',
    parameters: { type: 'object', properties: {} },
    run() {
      return index.size;
    },
  });

  registry.set('count_matches', {
    description: 'Count how many chunks contain a term, without returning the passages.',
    parameters: {
      type: 'object',
      properties: { term: { type: 'string' } },
      required: ['term'],
    },
    run(args) {
      return index.countTerm(args.term);
    },
  });

  return registry;
}

// A tiny recursive-descent parser. eval() on model output is how you get owned,
// so this accepts numbers, parentheses, four operators and modulo, and nothing else.
export function evaluateExpression(input) {
  const source = String(input).trim();
  // Refuse anything that is not arithmetic before tokenising, so a stray word
  // cannot quietly turn into a number.
  if (!/^[\d\s.+\-*/%()]+$/.test(source)) throw new Error('only numbers and + - * / % ( ) are allowed');
  const tokens = source.match(/\d+(?:\.\d+)?|[()+\-*/%]/g);
  if (!tokens) throw new Error('empty expression');
  let i = 0;
  const peek = () => tokens[i];
  const eat = (t) => { if (tokens[i] === t) { i++; return true; } return false; };
  function primary() {
    if (eat('(')) { const v = expr(); if (!eat(')')) throw new Error('unbalanced parenthesis'); return v; }
    if (eat('-')) return -primary();
    const t = peek();
    if (t === undefined || !/^\d/.test(t)) throw new Error(`unexpected token ${t}`);
    i++;
    return Number(t);
  }
  function term() {
    let v = primary();
    for (;;) {
      if (eat('*')) v *= primary();
      else if (eat('/')) { const d = primary(); if (d === 0) throw new Error('division by zero'); v /= d; }
      else if (eat('%')) { const d = primary(); if (d === 0) throw new Error('modulo by zero'); v %= d; }
      else return v;
    }
  }
  function expr() {
    let v = term();
    for (;;) {
      if (eat('+')) v += term();
      else if (eat('-')) v -= term();
      else return v;
    }
  }
  const value = expr();
  if (i !== tokens.length) throw new Error(`trailing input: ${tokens.slice(i).join(' ')}`);
  if (!Number.isFinite(value)) throw new Error('result is not finite');
  return value;
}

export function validate(registry, name, args) {
  const tool = registry.get(name);
  if (!tool) return { ok: false, error: `unknown tool ${name}` };
  const schema = tool.parameters;
  const out = {};
  for (const key of Object.keys(args || {})) {
    if (!(key in schema.properties)) return { ok: false, error: `unexpected argument ${key} for ${name}` };
  }
  for (const [key, spec] of Object.entries(schema.properties)) {
    const value = args ? args[key] : undefined;
    if (value === undefined) {
      if (schema.required?.includes(key)) return { ok: false, error: `missing required argument ${key}` };
      if (spec.default !== undefined) out[key] = spec.default;
      continue;
    }
    if (spec.type === 'integer') {
      if (!Number.isInteger(value)) return { ok: false, error: `${key} must be an integer` };
      if (spec.minimum !== undefined && value < spec.minimum) return { ok: false, error: `${key} below minimum` };
      if (spec.maximum !== undefined && value > spec.maximum) return { ok: false, error: `${key} above maximum` };
    }
    if (spec.type === 'string' && typeof value !== 'string') return { ok: false, error: `${key} must be a string` };
    if (spec.type === 'string' && value.length > 400) return { ok: false, error: `${key} is too long` };
    out[key] = value;
  }
  return { ok: true, args: out, tool };
}

export function toolList(registry) {
  return Array.from(registry.entries()).map(([name, t]) => ({ name, description: t.description, parameters: t.parameters }));
}
