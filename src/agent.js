// The loop. A planner decides the next action, the runtime validates it, checks
// it against policy, runs it with retries, records the observation, and repeats
// until the planner answers or a budget runs out. Every step is an event, which
// is what the page draws.

import { validate } from './tools.js';

export const DEFAULT_LIMITS = {
  maxSteps: 8,
  maxMs: 15000,
  retries: 2,
  maxToolCalls: 10,
};

export function defaultPolicy(registry, allow = null) {
  return (action) => {
    if (!registry.has(action.name)) return { ok: false, reason: `tool ${action.name} is not registered` };
    if (allow && !allow.includes(action.name)) return { ok: false, reason: `tool ${action.name} is not on the allow list` };
    return { ok: true };
  };
}

// `$1` means the first call that produced a result. Denied and rejected calls
// are events on the trace, not results, so they do not shift the numbering.
function resultsOnly(observations) {
  return observations.filter((o) => o.result !== undefined);
}

function resolve(value, observations) {
  if (typeof value === 'string') {
    const results = resultsOnly(observations);
    return value.replace(/\$(\d+)((?:\.[A-Za-z0-9_]+)*)/g, (whole, idx, path) => {
      const obs = results[Number(idx) - 1];
      if (!obs) return whole;
      let cur = obs.result;
      for (const key of path.split('.').filter(Boolean)) {
        if (cur == null) return whole;
        cur = cur[key];
      }
      return cur === undefined ? whole : String(cur);
    });
  }
  if (Array.isArray(value)) return value.map((v) => resolve(v, observations));
  if (value && typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) out[k] = resolve(v, observations);
    return out;
  }
  return value;
}

// Async generator: yields one event per thing that happened, so a UI can render
// the run while it is happening and a test can assert the sequence.
export async function* runAgent({ task, planner, registry, limits = {}, policy, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) }) {
  const config = { ...DEFAULT_LIMITS, ...limits };
  const check = policy || defaultPolicy(registry);
  const state = { task, observations: [], steps: [], toolCalls: 0, retries: 0, startedAt: Date.now() };
  yield { type: 'start', task, limits: config };

  for (let step = 1; step <= config.maxSteps; step++) {
    if (Date.now() - state.startedAt > config.maxMs) {
      yield { type: 'halt', reason: `time budget of ${config.maxMs} ms exhausted`, step };
      return;
    }
    if (state.toolCalls >= config.maxToolCalls) {
      yield { type: 'halt', reason: `tool call budget of ${config.maxToolCalls} exhausted`, step };
      return;
    }
    let action;
    try {
      action = await planner(state);
    } catch (err) {
      yield { type: 'halt', reason: `planner failed: ${err.message}`, step };
      return;
    }
    if (!action) { yield { type: 'halt', reason: 'planner returned nothing', step }; return; }
    if (action.type === 'final') {
      yield { type: 'final', answer: action.answer, steps: step, toolCalls: state.toolCalls, ms: Date.now() - state.startedAt };
      return;
    }
    if (action.type !== 'tool') { yield { type: 'halt', reason: `unknown action ${action.type}`, step }; return; }

    if (action.thought) yield { type: 'thought', text: action.thought, step };
    const decision = check(action);
    if (!decision.ok) {
      yield { type: 'denied', tool: action.name, reason: decision.reason, step };
      state.observations.push({ tool: action.name, error: decision.reason });
      continue;
    }
    const args = resolve(action.args, state.observations);
    const validated = validate(registry, action.name, args);
    if (!validated.ok) {
      yield { type: 'invalid', tool: action.name, error: validated.error, args, step };
      state.observations.push({ tool: action.name, error: validated.error });
      continue;
    }

    const callId = `call_${state.toolCalls + 1}`;
    yield { type: 'call', id: callId, tool: action.name, args: validated.args, step };
    let attempt = 0;
    for (;;) {
      const started = Date.now();
      try {
        const result = validated.tool.run(validated.args, { signal: null });
        state.toolCalls++;
        const observation = { id: callId, tool: action.name, args: validated.args, result, ms: Date.now() - started };
        state.observations.push(observation);
        yield { type: 'observation', ...observation, step };
        break;
      } catch (err) {
        attempt++;
        if (attempt > config.retries) {
          state.toolCalls++;
          state.observations.push({ id: callId, tool: action.name, error: err.message });
          yield { type: 'error', id: callId, tool: action.name, error: err.message, step, gaveUp: true };
          break;
        }
        state.retries++;
        yield { type: 'retry', id: callId, tool: action.name, error: err.message, attempt, step };
        await sleep(120 * attempt);
      }
    }
    state.steps.push(step);
  }
  yield { type: 'halt', reason: `step budget of ${config.maxSteps} exhausted` };
}
