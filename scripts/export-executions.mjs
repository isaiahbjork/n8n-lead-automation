// Pulls the saved executions of the main workflow from the local n8n and writes a readable
// summary to executions/executions.json: per run, the status, the time, the lead, the outcome
// and the path through the nodes with per-node milliseconds.
//   node scripts/export-executions.mjs
import fs from 'node:fs';
import path from 'node:path';
import { root, api, login } from './lib/n8n.mjs';

await login();

// n8n stores run data "flatted": strings inside objects are indexes into the top-level array.
function unflatten(text) {
  const arr = JSON.parse(text);
  const memo = new Map();
  const rev = (i) => {
    if (memo.has(i)) return memo.get(i);
    const v = arr[i];
    if (v === null || typeof v !== 'object') return v;
    const out = Array.isArray(v) ? [] : {};
    memo.set(i, out);
    for (const [k, x] of Object.entries(v)) out[k] = typeof x === 'string' ? rev(+x) : x;
    return out;
  };
  return rev(0);
}

const wf = (await api('GET', '/workflows')).find((w) => w.name.startsWith('Ridgeline · Website'));
if (!wf) throw new Error('the Ridgeline workflow is not in this n8n; run node scripts/provision.mjs first');
const list = await api('GET', '/executions?' + new URLSearchParams({ filter: JSON.stringify({ workflowId: wf.id }), limit: '50' }));

const runs = [];
for (const e of (list.results || list).slice().reverse()) {
  const full = await api('GET', `/executions/${e.id}`);
  const rd = unflatten(full.data).resultData.runData;
  const nodes = Object.entries(rd)
    .map(([name, r]) => ({ name, ms: r.reduce((a, x) => a + (x.executionTime || 0), 0) }))
    .sort((a, b) => rd[a.name][0].startTime - rd[b.name][0].startTime);
  const sum = rd['Summarize run']?.[0]?.data?.main?.[0]?.[0]?.json;
  const v = rd['Validate & normalize']?.[0]?.data?.main?.[0]?.[0]?.json;
  runs.push({
    execution_id: e.id, status: full.status, mode: full.mode,
    started: full.startedAt, ms: new Date(full.stoppedAt) - new Date(full.startedAt),
    lead: v ? { name: v.name, city: v.city, valid: v.valid, errors: v.errors } : null,
    outcome: sum
      ? { lead_id: sum.lead_id, urgency: sum.urgency, service_type: sum.service_type, value: sum.job_value_band, ai_source: sum.ai_source, actions: sum.actions }
      : 'rejected (422)',
    path: nodes.map((n) => `${n.name} (${n.ms} ms)`),
  });
}
fs.writeFileSync(path.join(root, 'executions/executions.json'), JSON.stringify(runs, null, 2) + '\n');
console.log(runs.map((x) => `#${x.execution_id} ${x.status} ${x.ms}ms ${x.lead?.name} -> ${typeof x.outcome === 'string' ? x.outcome : x.outcome.urgency + ' / ' + x.outcome.service_type}`).join('\n'));
