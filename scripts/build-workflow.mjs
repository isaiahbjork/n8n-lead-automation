// Generates workflow.json and error-workflow.json (no credentials inside).
//   node scripts/build-workflow.mjs           write both files
//   node scripts/build-workflow.mjs --check   exit 1 if either file differs from what this script builds
// Node ids are derived from the node names, so the output is the same on every run.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const id = (seed) => {
  const h = crypto.createHash('sha256').update(seed).digest('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20, 32)}`;
};

// ---------------------------------------------------------------- code nodes
const VALIDATE = String.raw`// Turn whatever the website form sends into one clean lead record.
const AREA = ['Columbus', 'Dublin', 'Westerville', 'Hilliard', 'Grove City', 'Worthington'];
const clean = s => String(s ?? '').replace(/\s+/g, ' ').trim();
const title = s => clean(s).toLowerCase().replace(/\b\w/g, c => c.toUpperCase());

const b = $json.body ?? $json;
const name = clean(b.name || [b.first_name, b.last_name].filter(Boolean).join(' '));
const [first = '', ...rest] = name.split(' ');
const digits = clean(b.phone).replace(/\D/g, '').replace(/^1(?=\d{10}$)/, '');
const email = clean(b.email).toLowerCase();
const city = title(b.city);
const message = clean(b.message);

const errors = [];
if (clean(b.company_website)) errors.push('spam: honeypot field was filled');
if (!name) errors.push('name is required');
if (digits.length !== 10) errors.push('phone must be a 10-digit US number');
if (!/^[^@\s]+@[^@\s]+\.[a-z]{2,}$/.test(email)) errors.push('a valid email is required');
if (message.length < 10) errors.push('describe the problem in a sentence or two');

const stamp = new Date();
return {
  json: {
    valid: errors.length === 0,
    errors,
    lead_id: 'RL-' + stamp.toISOString().slice(2, 10).replace(/-/g, '') + '-' + Math.random().toString(36).slice(2, 6).toUpperCase(),
    received_at: stamp.toISOString(),
    started_ms: stamp.getTime(),
    name: title(name),
    first_name: title(first),
    last_name: title(rest.join(' ')),
    phone: digits ? '+1' + digits : '',
    phone_display: digits.length === 10 ? '(' + digits.slice(0, 3) + ') ' + digits.slice(3, 6) + '-' + digits.slice(6) : '',
    email,
    address: clean(b.address),
    city,
    zip: clean(b.zip).slice(0, 5),
    in_service_area: AREA.includes(city),
    service_requested: clean(b.service),
    preferred_time: clean(b.preferred_time),
    message,
    source: clean(b.source) || 'website form',
  },
};`;

const BUILD_PROMPT = String.raw`// The prompt and the output schema for Claude. Tool use forces a strict JSON shape.
const lead = $json;
const system = [
  'You triage inbound leads for Ridgeline Plumbing & Drain, a local plumber in Columbus, OH.',
  'Service area: Columbus, Dublin, Westerville, Hilliard, Grove City, Worthington.',
  'Hours: Mon-Fri 7a-6p, Sat 8a-2p, 24/7 emergencies. Phone (614) 555-0142.',
  'Pricing facts you may quote: $89 diagnostic fee, waived with repair. Drain cleaning from $149. After-hours visits add $150.',
  'Emergency means active water damage, sewage in the home, no water at all, a burst or split pipe, or a gas smell. Everything else is standard.',
  'Estimate the job value band from the description using typical Columbus residential prices.',
  'Draft the first reply to the customer: warm, plain, 2-4 sentences, use their first name, refer to their actual problem,',
  'say what happens next and when. Never promise an exact price or arrival time. No exclamation marks, no emoji.',
].join('\n');

const tool = {
  name: 'qualify_lead',
  description: 'Record the triage decision for one plumbing lead.',
  input_schema: {
    type: 'object',
    required: ['urgency', 'service_type', 'job_value_band', 'confidence', 'summary', 'reply_draft'],
    properties: {
      urgency: { type: 'string', enum: ['emergency', 'standard'] },
      service_type: { type: 'string', description: 'e.g. Drain cleaning, Water heater, Burst / leaking pipe, Sewer backup, Fixture install, Sump pump, Leak repair, General plumbing' },
      job_value_band: { type: 'string', description: 'Dollar range, e.g. $149–$350' },
      confidence: { type: 'number', minimum: 0, maximum: 1 },
      summary: { type: 'string', description: 'One line for the owner' },
      in_service_area: { type: 'boolean' },
      reply_draft: { type: 'string' },
    },
  },
};

return {
  json: {
    ...lead,
    request: {
      model: $env.ANTHROPIC_MODEL || 'claude-haiku-5-5',
      max_tokens: 800,
      system,
      tools: [tool],
      tool_choice: { type: 'tool', name: 'qualify_lead' },
      messages: [{
        role: 'user',
        content: [{ type: 'text', text: 'Qualify this lead.\n<lead>' + JSON.stringify({
          lead_id: lead.lead_id, first_name: lead.first_name, city: lead.city, in_service_area: lead.in_service_area,
          service_requested: lead.service_requested, preferred_time: lead.preferred_time, message: lead.message,
          received_at: lead.received_at,
        }) + '</lead>' }],
      }],
    },
  },
};`;

const PARSE = String.raw`// Merge Claude's verdict back onto the lead.
const lead = { ...$('Build Claude prompt').item.json };
delete lead.request;
const call = ($json.content || []).find(c => c.type === 'tool_use' && c.name === 'qualify_lead');
if (!call) throw new Error('Claude did not return a qualify_lead call');
const v = call.input;
return {
  json: {
    ...lead,
    urgency: v.urgency === 'emergency' ? 'emergency' : 'standard',
    service_type: v.service_type,
    job_value_band: v.job_value_band,
    confidence: v.confidence,
    summary: v.summary,
    reply_draft: v.reply_draft,
    ai_source: 'claude',
    ai_model: $json.model,
    ai_tokens: ($json.usage?.input_tokens ?? 0) + ($json.usage?.output_tokens ?? 0),
  },
};`;

const FALLBACK = String.raw`// Claude unreachable after 3 tries: triage with plain rules so no lead is dropped.
const lead = { ...$('Build Claude prompt').item.json };
delete lead.request;
const text = (lead.service_requested + ' ' + lead.message).toLowerCase();
const emergency = /(burst|flood|sewage|backing up|water everywhere|no water|gas)/.test(text);
return {
  json: {
    ...lead,
    urgency: emergency ? 'emergency' : 'standard',
    service_type: lead.service_requested || 'General plumbing',
    job_value_band: 'needs review',
    confidence: 0.5,
    summary: 'Rule-based triage (AI unavailable): ' + lead.message.slice(0, 90),
    reply_draft: 'Hi ' + lead.first_name + ', thanks for contacting Ridgeline Plumbing & Drain. ' +
      (emergency ? 'We are paging our on-call tech now and will call you within 10 minutes.' : 'A dispatcher will call you today to set up a time.') +
      ' You can reach us any time at (614) 555-0142.',
    ai_source: 'rules-fallback',
    ai_error: $json.error?.message ?? 'unknown',
  },
};`;

const SUMMARIZE = String.raw`// One line per lead for the run log, plus the time from form submit to done.
const l = $('Route by urgency').item.json;
const ms = Date.now() - l.started_ms;
return {
  json: {
    lead_id: l.lead_id,
    name: l.name,
    city: l.city,
    urgency: l.urgency,
    service_type: l.service_type,
    job_value_band: l.job_value_band,
    ai_source: l.ai_source,
    actions: l.urgency === 'emergency'
      ? ['slack:owner-alert', 'sms:on-call', 'sms:customer-reply']
      : ['crm:row-appended', 'email:customer-reply'],
    elapsed_ms: ms,
    first_name: l.first_name,
    execution_id: $execution.id,
  },
};`;

// ---------------------------------------------------------------- email template
const EMAIL_HTML = `=<div style="background:#F6F3EE;padding:28px 0;font-family:Helvetica,Arial,sans-serif;color:#1B2431">
<table role="presentation" width="560" align="center" style="background:#ffffff;border-radius:10px;border:1px solid #E6E0D6;border-collapse:separate">
<tr><td style="background:#14233A;border-radius:10px 10px 0 0;padding:18px 28px;color:#ffffff;font-size:16px;font-weight:bold;letter-spacing:.2px">Ridgeline Plumbing &amp; Drain<span style="color:#C7834B;font-weight:normal"> · Columbus, OH</span></td></tr>
<tr><td style="padding:26px 28px 8px;font-size:15px;line-height:1.6">{{ $json.reply_draft }}</td></tr>
<tr><td style="padding:8px 28px 0">
<table role="presentation" width="100%" style="background:#F6F3EE;border-radius:8px;font-size:13px;line-height:1.7"><tr><td style="padding:14px 16px">
<b>Your request</b> · {{ $json.lead_id }}<br>
Service: {{ $json.service_type }}<br>
Address: {{ $json.address }}, {{ $json.city }}<br>
Typical range for this job: {{ $json.job_value_band }}<br>
$89 diagnostic, waived when we do the repair.
</td></tr></table></td></tr>
<tr><td style="padding:20px 28px 26px;font-size:13px;color:#5B6574">Reply to this email or call <b style="color:#14233A">(614) 555-0142</b>. Mon–Fri 7a–6p, Sat 8a–2p, emergencies 24/7.</td></tr>
</table></div>`;

// ---------------------------------------------------------------- nodes
const n = (name, type, typeVersion, position, parameters, extra = {}) =>
  ({ parameters, id: id(name), name, type, typeVersion, position, ...extra });

const retry = { retryOnFail: true, maxTries: 3, waitBetweenTries: 2000 };
const json = (expr) => ({ method: 'POST', sendBody: true, specifyBody: 'json', jsonBody: expr });

const nodes = [
  n('Lead form webhook', 'n8n-nodes-base.webhook', 2, [0, 320], {
    httpMethod: 'POST', path: 'ridgeline-lead', responseMode: 'responseNode', options: { allowedOrigins: '*' },
  }, { webhookId: '6a0c3f8e-7c1b-4a4e-9d55-2b1f0e5c9a11' }),

  n('Validate & normalize', 'n8n-nodes-base.code', 2, [240, 320], { mode: 'runOnceForEachItem', jsCode: VALIDATE }),

  n('Valid lead?', 'n8n-nodes-base.if', 2.2, [460, 320], {
    conditions: {
      options: { caseSensitive: true, leftValue: '', typeValidation: 'strict', version: 2 },
      conditions: [{ id: id('Valid lead? condition'), leftValue: '={{ $json.valid }}', rightValue: '', operator: { type: 'boolean', operation: 'true', singleValue: true } }],
      combinator: 'and',
    },
    options: {},
  }),

  n('Reply 422: fix fields', 'n8n-nodes-base.respondToWebhook', 1.1, [700, 540], {
    respondWith: 'json',
    responseBody: '={{ JSON.stringify({ ok: false, errors: $json.errors }) }}',
    options: { responseCode: 422 },
  }),

  n('Build Claude prompt', 'n8n-nodes-base.code', 2, [900, 320], { mode: 'runOnceForEachItem', jsCode: BUILD_PROMPT }),

  n('Claude: qualify lead', 'n8n-nodes-base.httpRequest', 4.2, [1120, 320], {
    method: 'POST',
    url: "={{ ($env.ANTHROPIC_BASE_URL || 'https://api.anthropic.com') + '/v1/messages' }}",
    sendHeaders: true,
    headerParameters: { parameters: [
      { name: 'x-api-key', value: '={{ $env.ANTHROPIC_API_KEY }}' },
      { name: 'anthropic-version', value: '2023-06-01' },
    ] },
    sendBody: true, specifyBody: 'json', jsonBody: '={{ JSON.stringify($json.request) }}',
    options: { timeout: 30000 },
  }, { ...retry, onError: 'continueErrorOutput' }),

  n('Read AI verdict', 'n8n-nodes-base.code', 2, [1360, 220], { mode: 'runOnceForEachItem', jsCode: PARSE }),
  n('Fallback: rule triage', 'n8n-nodes-base.code', 2, [1360, 460], { mode: 'runOnceForEachItem', jsCode: FALLBACK }),

  n('Route by urgency', 'n8n-nodes-base.switch', 3.2, [1600, 320], {
    rules: { values: ['emergency', 'standard'].map(u => ({
      conditions: {
        options: { caseSensitive: true, leftValue: '', typeValidation: 'strict', version: 2 },
        conditions: [{ id: id('Route by urgency condition ' + u), leftValue: '={{ $json.urgency }}', rightValue: u, operator: { type: 'string', operation: 'equals' } }],
        combinator: 'and',
      },
      renameOutput: true, outputKey: u === 'emergency' ? 'Emergency' : 'Standard',
    })) },
    options: { fallbackOutput: 1 },
  }),

  // emergency lane
  n('Slack: page the owner', 'n8n-nodes-base.httpRequest', 4.2, [1860, 200], {
    ...json(`={{ JSON.stringify({
  text: 'EMERGENCY lead ' + $json.lead_id + ': ' + $json.service_type + ' in ' + $json.city,
  blocks: [
    { type: 'header', text: { type: 'plain_text', text: 'Emergency: ' + $json.service_type + ' · ' + $json.city } },
    { type: 'section', fields: [
      { type: 'mrkdwn', text: '*Customer*\\n' + $json.name + ' · ' + $json.phone_display },
      { type: 'mrkdwn', text: '*Address*\\n' + $json.address + ', ' + $json.city },
      { type: 'mrkdwn', text: '*Est. value*\\n' + $json.job_value_band },
      { type: 'mrkdwn', text: '*Lead*\\n' + $json.lead_id }
    ] },
    { type: 'section', text: { type: 'mrkdwn', text: '> ' + $json.message } },
    { type: 'context', elements: [ { type: 'mrkdwn', text: 'AI: ' + $json.summary } ] }
  ]
}) }}`),
    url: '={{ $env.SLACK_WEBHOOK_URL }}',
    options: { timeout: 10000 },
  }, retry),

  n('SMS: on-call tech', 'n8n-nodes-base.httpRequest', 4.2, [2080, 200], {
    method: 'POST',
    url: "={{ $env.TWILIO_API_BASE + '/2010-04-01/Accounts/' + $env.TWILIO_ACCOUNT_SID + '/Messages.json' }}",
    authentication: 'predefinedCredentialType', nodeCredentialType: 'twilioApi',
    sendBody: true, contentType: 'form-urlencoded',
    bodyParameters: { parameters: [
      { name: 'To', value: '={{ $env.OWNER_MOBILE }}' },
      { name: 'From', value: '={{ $env.TWILIO_FROM }}' },
      { name: 'Body', value: "={{ 'RIDGELINE EMERGENCY ' + $('Route by urgency').item.json.lead_id + ': ' + $('Route by urgency').item.json.service_type + ', ' + $('Route by urgency').item.json.address + ', ' + $('Route by urgency').item.json.city + '. Call ' + $('Route by urgency').item.json.phone_display + ' now.' }}" },
    ] },
    options: { timeout: 10000 },
  }, retry),

  n('SMS: reply to customer', 'n8n-nodes-base.httpRequest', 4.2, [2300, 200], {
    method: 'POST',
    url: "={{ $env.TWILIO_API_BASE + '/2010-04-01/Accounts/' + $env.TWILIO_ACCOUNT_SID + '/Messages.json' }}",
    authentication: 'predefinedCredentialType', nodeCredentialType: 'twilioApi',
    sendBody: true, contentType: 'form-urlencoded',
    bodyParameters: { parameters: [
      { name: 'To', value: "={{ $('Route by urgency').item.json.phone }}" },
      { name: 'From', value: '={{ $env.TWILIO_FROM }}' },
      { name: 'Body', value: "={{ $('Route by urgency').item.json.reply_draft }}" },
    ] },
    options: { timeout: 10000 },
  }, retry),

  // standard lane
  n('CRM: append to Leads sheet', 'n8n-nodes-base.httpRequest', 4.2, [1860, 460], {
    ...json(`={{ JSON.stringify({ values: [[
  $json.received_at, $json.lead_id, $json.name, $json.phone_display, $json.email, $json.city,
  $json.service_type, $json.job_value_band, $json.preferred_time, $json.summary, 'New', $json.ai_source
]] }) }}`),
    url: "={{ $env.SHEETS_API_BASE + '/v4/spreadsheets/' + $env.CRM_SHEET_ID + '/values/Leads!A1:append?valueInputOption=USER_ENTERED' }}",
    options: { timeout: 10000 },
  }, retry),

  n('Email: reply to customer', 'n8n-nodes-base.emailSend', 2.1, [2080, 460], {
    fromEmail: 'Ridgeline Plumbing & Drain <hello@ridgelineplumbing.test>',
    toEmail: "={{ $('Route by urgency').item.json.name + ' <' + $('Route by urgency').item.json.email + '>' }}",
    subject: "={{ 'Re: your ' + $('Route by urgency').item.json.service_type.toLowerCase() + ' request, ' + $('Route by urgency').item.json.first_name }}",
    emailFormat: 'html',
    html: EMAIL_HTML.replace(/\$json\./g, "$('Route by urgency').item.json."),
    options: { appendAttribution: false },
  }, retry),

  // log + respond
  n('Summarize run', 'n8n-nodes-base.code', 2, [2560, 320], { mode: 'runOnceForEachItem', jsCode: SUMMARIZE }),
  n('Log: run record', 'n8n-nodes-base.httpRequest', 4.2, [2780, 320], {
    ...json('={{ JSON.stringify($json) }}'),
    url: '={{ $env.RUN_LOG_URL }}',
    options: { timeout: 10000 },
  }, { ...retry, onError: 'continueRegularOutput' }),
  n('Reply 200 to form', 'n8n-nodes-base.respondToWebhook', 1.1, [3000, 320], {
    respondWith: 'json',
    responseBody: `={{ JSON.stringify({
  ok: true,
  lead_id: $('Summarize run').item.json.lead_id,
  urgency: $('Summarize run').item.json.urgency,
  service_type: $('Summarize run').item.json.service_type,
  message: $('Summarize run').item.json.urgency === 'emergency'
    ? 'Thanks ' + $('Summarize run').item.json.first_name + '. Our on-call tech has been paged and will call you within 10 minutes.'
    : 'Thanks ' + $('Summarize run').item.json.first_name + '. Check your inbox; a dispatcher will call you today to set a time.',
  elapsed_ms: $('Summarize run').item.json.elapsed_ms
}) }}`,
    options: {},
  }),
];

// ---------------------------------------------------------------- sticky notes
const note = (content, x, y, w, h, color) =>
  n('Note: ' + content.split('\n')[0].replace(/^#+\s*/, ''), 'n8n-nodes-base.stickyNote', 1, [x, y], { content, width: w, height: h, color });

const TOP = 30, H = 620;
nodes.unshift(
  note(`# Ridgeline Plumbing & Drain · website lead to booked job in under a minute
A form submission is checked, qualified by Claude, and routed: emergencies page the owner and the on-call tech by Slack and SMS; standard jobs land in the CRM sheet and get a personal email reply. Every run is logged. Typical run: 1–3 s.`, -120, -140, 3260, 150, 7),
  note(`## 1 · Capture
The website form POSTs JSON here.

Answers the form itself (Respond to Webhook), so the visitor sees a real confirmation.`, -120, TOP, 300, H, 5),
  note(`## 2 · Validate
Trims and title-cases names, turns phones into +1 E.164, checks email, flags the service area, drops honeypot spam.

Bad input gets a 422 with the reason; nothing downstream runs.`, 200, TOP, 640, H, 5),
  note(`## 3 · Qualify with Claude
Claude (Haiku 5.5) returns urgency, service type, a job value band, a one-line summary and a drafted reply, forced into JSON by tool use.

**3 tries, 2 s apart.** If the API is still down, the error output hands the lead to plain rule-based triage, so no lead is lost.`, 860, TOP, 640, H, 6),
  note(`## 4 · Route and act
**Emergency** → Slack alert to the owner, SMS to the on-call tech (Twilio), SMS reply to the customer.

**Standard** → new row in the Leads sheet (Google Sheets API), branded email reply (SMTP).

Every outbound call retries 3×.`, 1520, TOP, 940, H, 4),
  note(`## 5 · Log and confirm
Writes a run record (lead, route, AI source, elapsed ms) and returns the confirmation to the form.

Anything that still fails triggers the **Error alert** workflow.`, 2480, TOP, 660, H, 2),
);

// ---------------------------------------------------------------- connections
const c = (to, index = 0) => ({ node: to, type: 'main', index });
const connections = {
  'Lead form webhook': { main: [[c('Validate & normalize')]] },
  'Validate & normalize': { main: [[c('Valid lead?')]] },
  'Valid lead?': { main: [[c('Build Claude prompt')], [c('Reply 422: fix fields')]] },
  'Build Claude prompt': { main: [[c('Claude: qualify lead')]] },
  'Claude: qualify lead': { main: [[c('Read AI verdict')], [c('Fallback: rule triage')]] },
  'Read AI verdict': { main: [[c('Route by urgency')]] },
  'Fallback: rule triage': { main: [[c('Route by urgency')]] },
  'Route by urgency': { main: [[c('Slack: page the owner')], [c('CRM: append to Leads sheet')]] },
  'Slack: page the owner': { main: [[c('SMS: on-call tech')]] },
  'SMS: on-call tech': { main: [[c('SMS: reply to customer')]] },
  'SMS: reply to customer': { main: [[c('Summarize run')]] },
  'CRM: append to Leads sheet': { main: [[c('Email: reply to customer')]] },
  'Email: reply to customer': { main: [[c('Summarize run')]] },
  'Summarize run': { main: [[c('Log: run record')]] },
  'Log: run record': { main: [[c('Reply 200 to form')]] },
};

const workflow = {
  name: 'Ridgeline · Website lead → qualified job',
  nodes, connections,
  settings: { executionOrder: 'v1', saveManualExecutions: true, saveDataSuccessExecution: 'all', saveDataErrorExecution: 'all', timezone: 'America/New_York' },
  pinData: {},
};

const errorWorkflow = {
  name: 'Ridgeline · Error alert',
  nodes: [
    n('On workflow error', 'n8n-nodes-base.errorTrigger', 1, [0, 0], {}),
    n('Slack: tell the owner', 'n8n-nodes-base.httpRequest', 4.2, [240, 0], {
      ...json(`={{ JSON.stringify({ text: 'n8n run failed: ' + $json.workflow.name + ' at "' + $json.execution.lastNodeExecuted + '": ' + $json.execution.error.message + ' (' + $json.execution.url + ')' }) }}`),
      url: '={{ $env.SLACK_WEBHOOK_URL }}',
    }, retry),
  ],
  connections: { 'On workflow error': { main: [[c('Slack: tell the owner')]] } },
  settings: { executionOrder: 'v1' },
  pinData: {},
};

const outputs = { 'workflow.json': workflow, 'error-workflow.json': errorWorkflow };
if (process.argv.includes('--check')) {
  const stale = Object.entries(outputs)
    .filter(([file, wf]) => fs.readFileSync(path.join(root, file), 'utf8') !== JSON.stringify(wf, null, 2) + '\n')
    .map(([file]) => file);
  if (stale.length) {
    console.error(`out of date: ${stale.join(', ')}. Run node scripts/build-workflow.mjs and commit the result.`);
    process.exit(1);
  }
  console.log('workflow.json and error-workflow.json match scripts/build-workflow.mjs');
} else {
  for (const [file, wf] of Object.entries(outputs)) fs.writeFileSync(path.join(root, file), JSON.stringify(wf, null, 2) + '\n');
  console.log(`wrote workflow.json (${nodes.length} nodes) and error-workflow.json`);
}
