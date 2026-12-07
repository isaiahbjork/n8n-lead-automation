// Local stand-ins for every outside service the workflow talks to, so the whole
// flow runs on one laptop with no accounts and no spend:
//
//   POST /v1/messages                         Anthropic Messages API (tool-use reply)
//   POST /slack/services/:a/:b/:c             Slack incoming webhook
//   POST /twilio/2010-04-01/Accounts/:sid/Messages.json   Twilio SMS
//   POST /sheets/v4/spreadsheets/:id/values/:range        Google Sheets values.append
//   POST /log                                 run log (JSONL)
//   POST /submit                              website form -> n8n webhook proxy
//   GET  /api/state                           everything above, for the owner's view
//   POST /_chaos {failNext:n, failSlack:m}    the next n AI calls return 529, the next m Slack posts 500
//   POST /_reset                              clear the in-memory state
//
// Email has no stand-in: n8n's Send Email node talks real SMTP to Mailpit.
//
// Run: node standins/server.mjs   (PORT=4710, N8N_WEBHOOK=http://localhost:5688/webhook/ridgeline-lead)

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT || 4710);
let N8N_WEBHOOK = process.env.N8N_WEBHOOK || 'http://localhost:5688/webhook/ridgeline-lead';
const MAILPIT = process.env.MAILPIT_API || 'http://localhost:8725';
const LOG_FILE = process.env.LOG_FILE || path.join(here, 'run-log.jsonl');

const state = { alerts: [], sms: [], crm: [], logs: [], ai: [], submissions: [] };
let failNext = 0;
let failSlack = 0;

// ---------------------------------------------------------------- AI stand-in
// Deterministic keyword triage that returns exactly what the real model is asked
// for (the qualify_lead tool input). Swap ANTHROPIC_BASE_URL to the real API and
// this file is never called.
const SERVICES = [
  { type: 'Burst / leaking pipe', noun: 'burst pipe', re: /(burst|pipe (broke|split|cracked)|leak(ing)? (from|through) (the )?ceiling|water (pouring|spraying|everywhere))/i, band: [350, 1200] },
  { type: 'Sewer backup', noun: 'sewer backup', re: /(sewage|sewer|backing up|backed up|floor drain)/i, band: [450, 3500] },
  { type: 'Water heater', noun: 'water heater', re: /(water heater|hot water|tankless|rust(y|-colored)? water)/i, band: [1400, 3200] },
  { type: 'Drain cleaning', noun: 'slow drain', re: /(clog|slow drain|drain(s)? (is|are)? ?slow|won'?t drain|draining slow|backed-up sink)/i, band: [149, 350] },
  { type: 'Fixture install', noun: 'fixture install', re: /(install|vanity|faucet|toilet replace|new sink|remodel)/i, band: [300, 900] },
  { type: 'Sump pump', noun: 'sump pump', re: /(sump)/i, band: [450, 1400] },
  { type: 'Leak repair', noun: 'leak', re: /(leak|drip)/i, band: [180, 700] },
];
const EMERGENCY = /(burst|flood|sewage|backing up into|water (pouring|everywhere|spraying)|no water at all|gas smell|smell gas|shut (off )?the main|ceiling is|right now)/i;

const soft = s => /^(mon|tue|wed|thu|fri|sat|sun|asap)/i.test(s) ? s : s[0].toLowerCase() + s.slice(1);
function money(n) { return '$' + n.toLocaleString('en-US'); }

function qualify(lead) {
  const text = `${lead.service_requested || ''} ${lead.message || ''}`;
  const svc = SERVICES.find(s => s.re.test(text)) || { type: 'General plumbing', noun: 'plumbing problem', band: [150, 600] };
  const emergency = EMERGENCY.test(text);
  const first = (lead.first_name || 'there').trim();
  const city = lead.city || 'your area';
  const [lo, hi] = svc.band;
  const band = `${money(lo + (emergency ? 150 : 0))}–${money(hi + (emergency ? 150 : 0))}`;
  let reply;
  if (emergency) {
    reply = `Hi ${first}, this is Ridgeline Plumbing & Drain. We got your message about the ${svc.noun} in ${city} and an on-call tech is being paged now. ` +
      (/(shut|turned)[a-z ]{0,12}(main|water)|main (is )?off/i.test(lead.message || '') ? `Good call shutting off the main; keep it off until we arrive. ` : `If you can, shut off the main water valve (usually near the meter in the basement). `) +
      `Expect a call from us within 10 minutes with an arrival time. After-hours visits carry a $150 fee; the $89 diagnostic is waived if we do the repair. If anything gets worse, call (614) 555-0142.`;
  } else {
    const ask = lead.preferred_time ? `You mentioned ${soft(lead.preferred_time)}; ` : '';
    reply = `Hi ${first}, thanks for reaching out to Ridgeline Plumbing & Drain about the ${svc.noun} in ${city}. ` +
      `${ask}our dispatcher will confirm a two-hour arrival window by phone today. Jobs like this usually run ${band}, and the $89 diagnostic is waived when we do the repair. ` +
      (svc.type === 'Drain cleaning' ? `Drain cleaning starts at $149. ` : '') +
      `Questions before then? Call or text (614) 555-0142.`;
  }
  return {
    urgency: emergency ? 'emergency' : 'standard',
    service_type: svc.type,
    job_value_band: band,
    confidence: emergency ? 0.93 : 0.86,
    summary: emergency
      ? `${svc.type} in ${city}; active water damage risk, needs same-hour dispatch.`
      : `${svc.type} in ${city}; routine booking${lead.preferred_time ? ', prefers ' + soft(lead.preferred_time) : ''}.`,
    in_service_area: lead.in_service_area !== false,
    reply_draft: reply,
  };
}

// ---------------------------------------------------------------- helpers
function body(req) {
  return new Promise(res => { let b = ''; req.on('data', c => (b += c)); req.on('end', () => res(b)); });
}
function send(res, code, obj, type = 'application/json') {
  res.writeHead(code, { 'content-type': type, 'access-control-allow-origin': '*' });
  res.end(typeof obj === 'string' ? obj : JSON.stringify(obj));
}
const sleep = ms => new Promise(r => setTimeout(r, ms));
const now = () => new Date().toISOString();

// ---------------------------------------------------------------- server
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  const p = url.pathname;
  try {
    if (req.method === 'GET' && (p === '/' || p === '/index.html')) {
      return send(res, 200, fs.readFileSync(path.join(here, 'public/index.html'), 'utf8'), 'text/html');
    }
    if (req.method === 'GET' && p.startsWith('/public/')) {
      const f = path.join(here, p);
      if (!f.startsWith(path.join(here, 'public'))) return send(res, 403, 'no');
      const type = f.endsWith('.svg') ? 'image/svg+xml' : f.endsWith('.css') ? 'text/css' : 'application/octet-stream';
      return send(res, 200, fs.readFileSync(f), type);
    }

    if (req.method === 'POST' && p === '/v1/messages') {
      const raw = await body(req);
      const j = JSON.parse(raw);
      if (failNext > 0) {
        failNext--;
        state.ai.push({ at: now(), status: 529 });
        console.log(`[ai] 529 overloaded (chaos), ${failNext} left`);
        return send(res, 529, { type: 'error', error: { type: 'overloaded_error', message: 'Overloaded' } });
      }
      const userText = j.messages?.[0]?.content?.[0]?.text ?? j.messages?.[0]?.content ?? '';
      const m = String(userText).match(/<lead>([\s\S]*?)<\/lead>/);
      const lead = m ? JSON.parse(m[1]) : {};
      await sleep(700 + Math.random() * 600);
      const input = qualify(lead);
      state.ai.push({ at: now(), status: 200, lead: lead.lead_id, urgency: input.urgency });
      console.log(`[ai] ${lead.lead_id} -> ${input.urgency} / ${input.service_type}`);
      return send(res, 200, {
        id: 'msg_local_' + Math.random().toString(36).slice(2, 12),
        type: 'message', role: 'assistant', model: j.model,
        content: [{ type: 'tool_use', id: 'toolu_local_' + Date.now(), name: 'qualify_lead', input }],
        stop_reason: 'tool_use', stop_sequence: null,
        usage: { input_tokens: 812, output_tokens: 236 },
      });
    }

    if (req.method === 'POST' && p.startsWith('/slack/services/')) {
      const j = JSON.parse(await body(req));
      if (failSlack > 0) {
        failSlack--;
        console.log(`[slack] 500 (chaos), ${failSlack} left`);
        return send(res, 500, 'internal_error', 'text/plain');
      }
      state.alerts.push({ at: now(), ...j });
      console.log('[slack] alert posted');
      return send(res, 200, 'ok', 'text/plain');
    }

    if (req.method === 'POST' && /^\/twilio\/2010-04-01\/Accounts\/[^/]+\/Messages\.json$/.test(p)) {
      const form = new URLSearchParams(await body(req));
      const msg = { sid: 'SM' + Math.random().toString(16).slice(2, 34).padEnd(32, '0'), to: form.get('To'), from: form.get('From'), body: form.get('Body'), status: 'queued', date_created: now() };
      state.sms.push(msg);
      console.log('[twilio] sms to', msg.to);
      return send(res, 201, msg);
    }

    if (req.method === 'POST' && p.startsWith('/sheets/v4/spreadsheets/')) {
      const j = JSON.parse(await body(req));
      const [, , , , id, , range] = p.split('/');
      for (const row of j.values || []) state.crm.push({ at: now(), row });
      const n = state.crm.length + 1;
      console.log('[sheets] appended', (j.values || []).length, 'row(s)');
      return send(res, 200, {
        spreadsheetId: id, tableRange: 'Leads!A1:L' + (n - 1),
        updates: { spreadsheetId: id, updatedRange: `Leads!A${n}:L${n}`, updatedRows: 1, updatedColumns: 12, updatedCells: 12 },
      });
    }

    if (req.method === 'POST' && p === '/log') {
      const j = JSON.parse(await body(req));
      const entry = { at: now(), ...j };
      state.logs.push(entry);
      fs.appendFileSync(LOG_FILE, JSON.stringify(entry) + '\n');
      return send(res, 200, { ok: true });
    }

    if (req.method === 'POST' && p === '/submit') {
      const raw = await body(req);
      const t0 = Date.now();
      const target = url.searchParams.get('test') ? N8N_WEBHOOK.replace('/webhook/', '/webhook-test/') : N8N_WEBHOOK;
      const r = await fetch(target, { method: 'POST', headers: { 'content-type': 'application/json' }, body: raw });
      const text = await r.text();
      const ms = Date.now() - t0;
      let out; try { out = JSON.parse(text); } catch { out = { raw: text }; }
      state.submissions.push({ at: now(), ms, status: r.status, out });
      return send(res, r.status, { ...out, round_trip_ms: ms });
    }

    if (req.method === 'POST' && p === '/_chaos') {
      const j = JSON.parse((await body(req)) || '{}');
      failNext = Number(j.failNext || 0);
      failSlack = Number(j.failSlack || 0);
      return send(res, 200, { failNext, failSlack });
    }
    if (req.method === 'POST' && p === '/_reset') {
      for (const k of Object.keys(state)) state[k] = [];
      return send(res, 200, { ok: true });
    }

    if (req.method === 'GET' && p === '/api/state') {
      let emails = [];
      try {
        const r = await fetch(`${MAILPIT}/api/v1/messages?limit=20`);
        const j = await r.json();
        emails = (j.messages || []).map(m => ({ at: m.Created, to: m.To?.[0]?.Address, subject: m.Subject, snippet: m.Snippet, id: m.ID }));
      } catch { /* mailpit not up */ }
      return send(res, 200, { ...state, emails });
    }

    send(res, 404, { error: 'not found', path: p });
  } catch (e) {
    console.error(e);
    send(res, 500, { error: String(e.message || e) });
  }
});

server.listen(PORT, () => console.log(`stand-in services on http://localhost:${PORT}  ->  n8n ${N8N_WEBHOOK}`));
