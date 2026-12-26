// bosun — the page. The loop lives in src/agent.js; this file draws the trace.

import { buildIndex } from './index.js';
import { createRegistry, toolList } from './tools.js';
import { runAgent, defaultPolicy } from './agent.js';
import { planPlanner, modelPlanner, summarise, DEMOS } from './planner.js';

const $ = (s) => document.querySelector(s);
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

let registry = null;
let current = DEMOS[0];
let running = false;

/* ---------- boot ---------- */

async function boot() {
  const res = await fetch('data/book.json');
  const book = await res.json();
  const index = buildIndex(book.docs);
  registry = createRegistry(index);
  $('#m-index').textContent = `${index.size.chunks} chunks`;
  $('#m-tools').textContent = String(registry.size);
  renderTasks();
  renderTools();
  selectTask(DEMOS[0]);
}

function renderTasks() {
  $('#tasks').innerHTML = DEMOS.map((d, i) => `
    <div class="task${i === 0 ? ' on' : ''}" data-i="${i}">
      <div class="q">${esc(d.question)}</div>
      <div class="n">${d.plan.length} tool calls · ${d.plan.map((s) => s.tool).join(' → ')}</div>
    </div>`).join('');
  document.querySelectorAll('.task').forEach((n) => n.addEventListener('click', () => {
    if (running) return;
    document.querySelectorAll('.task').forEach((x) => x.classList.toggle('on', x === n));
    selectTask(DEMOS[Number(n.dataset.i)]);
  }));
}

function renderTools() {
  $('#tools').innerHTML = toolList(registry).map((t) => {
    const args = Object.keys(t.parameters.properties || {}).join(', ') || 'no arguments';
    return `<div><b>${esc(t.name)}</b>(${esc(args)})<br /><span style="color:var(--dimmer)">${esc(t.description)}</span></div>`;
  }).join('');
}

function selectTask(demo) {
  current = demo;
  $('#plan').value = JSON.stringify(demo.plan, null, 2);
  $('#answer').className = 'answer empty';
  $('#answer').textContent = demo.question;
  $('#answer-state').textContent = 'not run';
  $('#trace').innerHTML = `<div class="ev start"><div class="t">ready</div><div class="b">${esc(demo.question)}</div></div>`;
  setStats({ steps: 0, calls: 0, retries: 0, ms: 0 });
}

function setStats({ steps, calls, retries, ms }) {
  $('#s-steps').textContent = steps;
  $('#s-calls').textContent = calls;
  $('#s-retries').textContent = retries;
  $('#s-ms').textContent = `${Math.round(ms)} ms`;
}

/* ---------- trace rendering ---------- */

function addEvent(ev) {
  const node = document.createElement('div');
  node.className = `ev ${ev.type}`;
  const label = {
    start: 'start', thought: 'think', call: 'call', observation: 'result',
    retry: 'retry', error: 'error', denied: 'denied', invalid: 'invalid',
    final: 'final', halt: 'halt',
  }[ev.type] || ev.type;

  let body = '';
  if (ev.type === 'start') body = `<div>${esc(ev.task)}</div><div style="color:var(--dimmer);margin-top:4px">limits: ${ev.limits.maxSteps} steps, ${ev.limits.retries} retries, ${ev.limits.maxMs} ms</div>`;
  else if (ev.type === 'thought') body = esc(ev.text);
  else if (ev.type === 'call') body = `<div><span class="pill green">${esc(ev.tool)}</span><span style="color:var(--dimmer)">${esc(ev.id)}</span></div><pre>${esc(JSON.stringify(ev.args, null, 2))}</pre>`;
  else if (ev.type === 'observation') body = `<div><span class="pill">${esc(ev.tool)}</span><span style="color:var(--dimmer)">${ev.ms} ms</span></div><pre>${esc(JSON.stringify(ev.result, null, 2).slice(0, 1400))}</pre>`;
  else if (ev.type === 'retry') body = `<span class="pill amber">${esc(ev.tool)}</span> attempt ${ev.attempt} failed: ${esc(ev.error)}`;
  else if (ev.type === 'error') body = `<span class="pill red">${esc(ev.tool)}</span> ${esc(ev.error)}${ev.gaveUp ? ' — out of retries, moving on' : ''}`;
  else if (ev.type === 'denied') body = `<span class="pill red">${esc(ev.tool)}</span> blocked by policy: ${esc(ev.reason)}`;
  else if (ev.type === 'invalid') body = `<span class="pill red">${esc(ev.tool)}</span> schema rejected the call: ${esc(ev.error)}<pre>${esc(JSON.stringify(ev.args || {}, null, 2))}</pre>`;
  else if (ev.type === 'final') body = `<span class="pill green">answer</span> ${esc(ev.answer)}<div style="color:var(--dimmer);margin-top:4px">${ev.toolCalls} tool calls · ${ev.ms} ms</div>`;
  else if (ev.type === 'halt') body = `<span class="pill amber">stopped</span> ${esc(ev.reason)}`;

  node.innerHTML = `<div class="t">${label}</div><div class="b">${body}</div>`;
  const trace = $('#trace');
  trace.appendChild(node);
  trace.scrollTop = trace.scrollHeight;
  return node;
}

/* ---------- running ---------- */

async function run(plannerFactory, label) {
  if (running || !registry) return;
  running = true;
  $('#run').disabled = true;
  $('#run-model').disabled = true;
  $('#trace').innerHTML = '';
  $('#answer').className = 'answer empty';
  $('#answer').textContent = 'running…';
  $('#answer-state').innerHTML = '<span class="spinner"></span>';

  const limits = {
    maxSteps: Math.max(1, Math.min(20, Number($('#max-steps').value) || 8)),
    retries: Math.max(0, Math.min(5, Number($('#retries').value) || 0)),
  };
  const allow = $('#allow').value.split(',').map((s) => s.trim()).filter(Boolean);
  const policy = allow.length ? defaultPolicy(registry, allow) : undefined;

  const started = performance.now();
  let final = null;
  let calls = 0;
  let retries = 0;
  let steps = 0;
  try {
    const planner = plannerFactory();
    for await (const ev of runAgent({ task: current.question, planner, registry, limits, policy })) {
      if (ev.type === 'observation' || ev.type === 'error') calls++;
      if (ev.type === 'retry') retries++;
      if (ev.step) steps = Math.max(steps, ev.step);
      if (ev.type === 'final') final = ev;
      addEvent(ev);
      setStats({ steps, calls, retries, ms: performance.now() - started });
      await new Promise((r) => setTimeout(r, 140));
    }
  } catch (err) {
    addEvent({ type: 'error', tool: label, error: err.message });
  }
  setStats({ steps, calls, retries, ms: performance.now() - started });
  $('#answer').className = 'answer';
  $('#answer').textContent = final ? final.answer : 'The run ended without an answer. Check the trace for the reason.';
  $('#answer-state').textContent = final ? 'answered' : 'halted';
  running = false;
  $('#run').disabled = false;
  $('#run-model').disabled = false;
}

function planFromEditor() {
  const text = $('#plan').value;
  let steps;
  try {
    steps = JSON.parse(text);
  } catch (err) {
    throw new Error(`the plan is not valid JSON: ${err.message}`);
  }
  if (!Array.isArray(steps)) throw new Error('the plan must be a list of tool calls');
  for (const step of steps) {
    if (!step || typeof step.tool !== 'string') throw new Error('every step needs a "tool" name');
  }
  return steps;
}

$('#run').addEventListener('click', () => {
  let steps;
  try {
    steps = planFromEditor();
  } catch (err) {
    $('#trace').innerHTML = `<div class="ev error"><div class="t">error</div><div class="b">${esc(err.message)}</div></div>`;
    return;
  }
  // Only the shipped plan has a hand-written answer. An edited plan is answered
  // from what actually ran, so the answer cannot describe a run that did not happen.
  const edited = JSON.stringify(steps) !== JSON.stringify(current.plan);
  const final = edited ? summarise : current.final;
  run(() => planPlanner(steps, final), 'plan');
});

$('#run-model').addEventListener('click', () => {
  const endpoint = $('#endpoint').value.trim();
  const model = $('#model').value.trim();
  if (!endpoint || !model) return;
  $('#model-note').textContent = `Asking ${model} at ${endpoint} for one JSON action per step. If it is not running, the trace will say so.`;
  run(() => modelPlanner({ endpoint, model, tools: toolList(registry) }), 'model');
});

boot().catch((err) => {
  $('#trace').innerHTML = `<div class="ev error"><div class="t">error</div><div class="b">Could not build the index: ${esc(err.message)}</div></div>`;
});
