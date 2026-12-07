// Settings and a small client for n8n's internal REST API (the calls the editor makes).
// Settings come from .env.example, then .env, then the process environment.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

function readEnvFile(file) {
  if (!fs.existsSync(file)) return {};
  return Object.fromEntries(
    fs.readFileSync(file, 'utf8').split('\n')
      .filter((line) => /^\w+=/.test(line))
      .map((line) => line.split(/=(.*)/s).slice(0, 2)),
  );
}

export const env = {
  N8N_URL: 'http://localhost:5688',
  ...readEnvFile(path.join(root, '.env.example')),
  ...readEnvFile(path.join(root, '.env')),
  ...process.env,
};

let cookie = '';
export async function api(method, p, body) {
  const r = await fetch(`${env.N8N_URL}/rest${p}`, {
    method,
    headers: { 'content-type': 'application/json', 'browser-id': 'ridgeline-scripts', cookie },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const set = r.headers.get('set-cookie');
  if (set) cookie = set.split(';')[0];
  const text = await r.text();
  if (!r.ok) throw new Error(`${method} ${p} -> ${r.status} ${text.slice(0, 400)}`);
  return text ? JSON.parse(text).data : null;
}

/** Logs in as the local owner, creating the owner on a fresh instance. Waits up to ~60 s for n8n. */
export async function login() {
  const creds = { emailOrLdapLoginId: env.N8N_OWNER_EMAIL, password: env.N8N_OWNER_PASSWORD };
  for (let attempt = 0; ; attempt++) {
    try {
      return await api('POST', '/login', creds);
    } catch (e) {
      const fresh = await fetch(`${env.N8N_URL}/rest/settings`)
        .then((r) => r.json()).then((j) => j.data?.userManagement?.showSetupOnFirstLoad).catch(() => undefined);
      if (fresh === true) {
        await api('POST', '/owner/setup', { email: env.N8N_OWNER_EMAIL, firstName: 'Ridgeline', lastName: 'Owner', password: env.N8N_OWNER_PASSWORD });
        continue;
      }
      if (attempt > 60) throw e;
      await new Promise((r) => setTimeout(r, 1000));
    }
  }
}
