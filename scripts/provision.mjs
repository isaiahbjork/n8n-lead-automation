// Loads the workflows into the local n8n started by scripts/up.sh: creates the owner on a
// fresh instance, logs in, creates the two placeholder credentials (SMTP to Mailpit, Twilio
// with a dummy SID and token), imports both workflows, sets the error workflow and publishes both.
// Safe to re-run: earlier copies of the Ridgeline workflows are removed first.
//   node scripts/provision.mjs
import fs from 'node:fs';
import path from 'node:path';
import { root, env, api, login } from './lib/n8n.mjs';

await login();

for (const w of await api('GET', '/workflows')) {
  if (!w.name.startsWith('Ridgeline')) continue;
  if (w.active) await api('POST', `/workflows/${w.id}/deactivate`, {}).catch(() => {});
  await api('POST', `/workflows/${w.id}/archive`, {}).catch(() => {});
  await api('DELETE', `/workflows/${w.id}`).catch(() => {});
}

const creds = await api('GET', '/credentials');
const ensure = async (name, type, data) => creds.find((c) => c.name === name) ?? api('POST', '/credentials', { name, type, data });
const smtp = await ensure('Mailpit SMTP (local)', 'smtp', { user: '', password: '', host: 'ridgeline-mailpit', port: 1025, secure: false, disableStartTls: true });
const twilio = await ensure('Twilio (placeholder)', 'twilioApi', { authType: 'authToken', accountSid: 'ACxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx', authToken: 'placeholder-auth-token' });

const load = (f) => JSON.parse(fs.readFileSync(path.join(root, f), 'utf8'));
const publish = async (wf) => {
  const created = await api('POST', '/workflows', wf);
  await api('POST', `/workflows/${created.id}/activate`, { versionId: created.versionId });
  return created;
};

// n8n 3.x only runs an error workflow that is published.
const errorWf = await publish(load('error-workflow.json'));

const wf = load('workflow.json');
for (const node of wf.nodes) {
  if (node.type === 'n8n-nodes-base.emailSend') node.credentials = { smtp: { id: smtp.id, name: smtp.name } };
  if (node.parameters?.nodeCredentialType === 'twilioApi') node.credentials = { twilioApi: { id: twilio.id, name: twilio.name } };
}
wf.settings.errorWorkflow = errorWf.id;
const main = await publish(wf);
// give n8n a moment to register the production webhook before leads arrive
await new Promise((r) => setTimeout(r, 2000));

console.log(JSON.stringify({ main: main.id, error: errorWf.id, editor: `${env.N8N_URL}/workflow/${main.id}` }));
