// Runs the workflow outside n8n: the Code nodes and the node expressions from workflow.json,
// node by node along the same connections, with the HTTP nodes sent to the stand-in services.
// Checks each sample lead takes the route the recorded run took (executions/executions.json),
// that a 529 from the Claude endpoint is answered on the next try, that the rule-based
// fallback still routes, and that bad input is rejected with the recorded reasons.
// No Docker and no API key. n8n itself is checked by the CI job that runs the real stack.
//   node scripts/check.mjs
import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (f) => JSON.parse(fs.readFileSync(path.join(root, f), 'utf8'));
const wf = read('workflow.json');
const leads = read('samples/leads.json');
const invalid = read('samples/invalid-lead.json');
const recorded = read('executions/executions.json');
const node = (name) => wf.nodes.find((n) => n.name === name) ?? assert.fail(`no node "${name}" in workflow.json`);

// ---------------------------------------------------------------- the stand-ins
const PORT = Number(process.env.CHECK_PORT || 4719);
const BASE = `http://localhost:${PORT}`;
fs.mkdirSync(path.join(root, 'out'), { recursive: true });
const standins = spawn(process.execPath, [path.join(root, 'standins/server.mjs')], {
  env: { ...process.env, PORT: String(PORT), LOG_FILE: path.join(root, 'out/check-run-log.jsonl'), MAILPIT_API: 'http://127.0.0.1:9' },
  stdio: ['ignore', 'pipe', 'inherit'],
});
await new Promise((resolve, reject) => {
  standins.stdout.on('data', (d) => String(d).includes('stand-in services on') && resolve());
  standins.on('exit', (code) => reject(new Error(`standins/server.mjs exited with ${code}`)));
});

const ENV = {
  ANTHROPIC_BASE_URL: BASE,
  ANTHROPIC_API_KEY: '',
  SLACK_WEBHOOK_URL: `${BASE}/slack/services/T0000000/B0000000/placeholder`,
  TWILIO_API_BASE: `${BASE}/twilio`,
  TWILIO_ACCOUNT_SID: 'ACxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx',
  TWILIO_FROM: '+16145550100',
  OWNER_MOBILE: '+16145550199',
  SHEETS_API_BASE: `${BASE}/sheets`,
  CRM_SHEET_ID: '1RidgelineLeadsSheetPlaceholder',
  RUN_LOG_URL: `${BASE}/log`,
};

// ---------------------------------------------------------------- n8n, minimally
// A run is the items each node produced; $('Node').item.json reads one of them.
function scope(run, json) {
  return { $json: json, $env: ENV, $: (name) => ({ item: { json: run[name] } }), $execution: { id: 'check' } };
}
// "={{ expr }}" is one JavaScript expression; "=text {{ expr }} text" is a template.
function evaluate(value, s) {
  if (typeof value !== 'string' || !value.startsWith('=')) return value;
  const js = (src) => new Function('$json', '$env', '$', '$execution', `return (${src});`)(s.$json, s.$env, s.$, s.$execution);
  const whole = value.slice(1).match(/^\{\{([\s\S]*)\}\}$/);
  return whole ? js(whole[1]) : value.slice(1).replace(/\{\{([\s\S]*?)\}\}/g, (_, src) => String(js(src)));
}
// Code node in "Run Once for Each Item" mode.
function code(name, run, json) {
  const s = scope(run, json);
  const out = new Function('$json', '$env', '$', '$execution', node(name).parameters.jsCode)(s.$json, s.$env, s.$, s.$execution);
  return (run[name] = out.json);
}
// HTTP Request node: url, headers and body evaluated, sent for real.
async function http(name, run, json) {
  const p = node(name).parameters;
  const s = scope(run, json);
  const headers = Object.fromEntries((p.headerParameters?.parameters ?? []).map((h) => [h.name, evaluate(h.value, s)]));
  let body;
  if (p.contentType === 'form-urlencoded') {
    headers['content-type'] = 'application/x-www-form-urlencoded';
    body = new URLSearchParams(p.bodyParameters.parameters.map((b) => [b.name, evaluate(b.value, s)])).toString();
  } else {
    headers['content-type'] = 'application/json';
    body = evaluate(p.jsonBody, s);
  }
  const r = await fetch(evaluate(p.url, s), { method: p.method, headers, body });
  const text = await r.text();
  let out; try { out = JSON.parse(text); } catch { out = { data: text }; }
  return { status: r.status, json: out };
}
const retries = (name) => (node(name).retryOnFail ? node(name).maxTries : 1);

// One lead through the main workflow, following its connections.
async function runLead(lead) {
  const run = {};
  run['Lead form webhook'] = { body: lead };
  const v = code('Validate & normalize', run, run['Lead form webhook']);
  if (!v.valid) {
    return { status: 422, response: JSON.parse(evaluate(node('Reply 422: fix fields').parameters.responseBody, scope(run, v))), run };
  }
  const prompt = code('Build Claude prompt', run, v);
  let ai;
  for (let attempt = 1; attempt <= retries('Claude: qualify lead'); attempt++) {
    ai = await http('Claude: qualify lead', run, prompt);
    if (ai.status < 300) break;
  }
  const verdict = ai.status < 300
    ? code('Read AI verdict', run, ai.json)
    : code('Fallback: rule triage', run, { error: { message: `HTTP ${ai.status}` } });
  run['Route by urgency'] = verdict;
  const lane = verdict.urgency === 'emergency'
    ? ['Slack: page the owner', 'SMS: on-call tech', 'SMS: reply to customer']
    : ['CRM: append to Leads sheet'];
  let input = verdict;
  for (const name of lane) {
    const r = await http(name, run, input);
    assert.ok(r.status < 300, `${name} -> HTTP ${r.status}`);
    input = run[name] = r.json;
  }
  if (verdict.urgency !== 'emergency') {
    const p = node('Email: reply to customer').parameters;
    const s = scope(run, input);
    run.email = { to: evaluate(p.toEmail, s), subject: evaluate(p.subject, s), html: evaluate(p.html, s) };
  }
  const summary = code('Summarize run', run, {});
  const log = await http('Log: run record', run, summary);
  assert.equal(log.status, 200, 'run log');
  const response = JSON.parse(evaluate(node('Reply 200 to form').parameters.responseBody, scope(run, log.json)));
  return { status: 200, response, run, attempts: ai.status < 300 ? undefined : 'fallback' };
}

// ---------------------------------------------------------------- checks
const results = [];
const check = async (label, fn) => {
  try { await fn(); results.push(['ok', label]); } catch (e) { results.push(['FAIL', label, e.message]); }
};

const expected = Object.fromEntries(recorded.filter((r) => r.lead?.valid).map((r) => [r.lead.name, r]));
let aiCalls = 0;

for (const [i, lead] of leads.entries()) {
  await check(`lead ${i + 1}, ${lead.name}: same route as the recorded run`, async () => {
    if (i === 3) await fetch(`${BASE}/_chaos`, { method: 'POST', body: JSON.stringify({ failNext: 1 }) });
    const { status, response, run } = await runLead(lead);
    const want = expected[run['Validate & normalize'].name].outcome;
    const got = run['Summarize run'];
    assert.equal(status, 200);
    assert.equal(run['Build Claude prompt'].request.model, 'claude-haiku-5-5', 'model id');
    assert.deepEqual(run['Build Claude prompt'].request.tool_choice, { type: 'tool', name: 'qualify_lead' });
    assert.equal(got.urgency, want.urgency, 'urgency');
    assert.equal(got.service_type, want.service_type, 'service type');
    assert.equal(got.job_value_band, want.value, 'value band');
    assert.equal(got.ai_source, want.ai_source, 'AI source');
    assert.deepEqual(got.actions, want.actions, 'actions');
    assert.equal(response.ok, true);
    assert.match(response.message, got.urgency === 'emergency' ? /on-call tech has been paged/ : /Check your inbox/);
    if (got.urgency === 'standard') {
      assert.match(run.email.subject, new RegExp(`^Re: your ${got.service_type.toLowerCase()} request, `));
      assert.ok(run.email.html.includes(run['Route by urgency'].reply_draft), 'email carries the drafted reply');
    }
  });
}

await check('lead 4 got a 529 first and was answered on the retry', async () => {
  const { ai } = await (await fetch(`${BASE}/api/state`)).json();
  aiCalls = ai.length;
  assert.deepEqual(ai.map((c) => c.status), [200, 200, 200, 529, 200, 200]);
});

await check('Claude down for all 3 tries: rule-based triage still routes the lead', async () => {
  await fetch(`${BASE}/_chaos`, { method: 'POST', body: JSON.stringify({ failNext: 3 }) });
  const { run, response } = await runLead(leads[0]);
  assert.equal(run['Route by urgency'].ai_source, 'rules-fallback');
  assert.equal(run['Route by urgency'].urgency, 'emergency');
  assert.equal(response.ok, true);
});

await check('invalid lead: 422 with the recorded reasons, nothing sent', async () => {
  const before = await (await fetch(`${BASE}/api/state`)).json();
  const { status, response } = await runLead(invalid);
  const want = recorded.find((r) => r.lead && !r.lead.valid).lead.errors;
  assert.equal(status, 422);
  assert.deepEqual(response.errors, want);
  const after = await (await fetch(`${BASE}/api/state`)).json();
  assert.equal(after.ai.length, before.ai.length);
});

await check('honeypot field filled: rejected as spam', async () => {
  const { status, response } = await runLead({ ...leads[1], company_website: 'http://spam.example' });
  assert.equal(status, 422);
  assert.ok(response.errors.includes('spam: honeypot field was filled'));
});

await check('the stand-ins received what the workflow sent', async () => {
  const s = await (await fetch(`${BASE}/api/state`)).json();
  // five sample leads plus the fallback run: three emergencies, three standard jobs
  assert.equal(s.alerts.length, 3, 'Slack alerts');
  assert.equal(s.sms.length, 6, 'text messages');
  assert.equal(s.crm.length, 3, 'CRM rows');
  assert.equal(s.logs.length, 6, 'run log records');
  assert.ok(s.alerts.every((a) => a.blocks?.[0]?.text?.text?.startsWith('Emergency: ')), 'Slack Block Kit header');
  assert.ok(s.crm.every((c) => c.row.length === 12), 'CRM rows have 12 columns');
});

standins.kill();
for (const [status, label, why] of results) console.log(`${status.padEnd(4)} ${label}${why ? `\n     ${why}` : ''}`);
const failed = results.filter((r) => r[0] === 'FAIL').length;
console.log(failed ? `\n${failed} of ${results.length} checks failed` : `\nall ${results.length} checks pass (${aiCalls} calls to the Claude stand-in for the sample leads)`);
process.exit(failed ? 1 : 0);
