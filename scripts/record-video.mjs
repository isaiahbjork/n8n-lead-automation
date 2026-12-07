// Records docs/walkthrough.mp4's raw footage: a standard lead and an emergency lead typed
// into the website form, then the emergency execution in n8n. Two browser pages are
// recorded into video-out/ with the time marks used to cut them together.
// Needs Playwright (npm i playwright), Chromium at $CH, and state.json, a Playwright
// storage state logged in to the local n8n.
//   CH=/path/to/chromium node scripts/record-video.mjs <workflow id>
import { chromium } from 'playwright';
import fs from 'node:fs';
const WF = process.argv[2];
const b = await chromium.launch({ executablePath: process.env.CH });
const size = { width: 1920, height: 1080 };
const ctx = await b.newContext({ viewport: size, recordVideo: { dir: 'video-out', size }, storageState: 'state.json' });
const sleep = ms => new Promise(r => setTimeout(r, ms));
const T0 = Date.now(); const marks = {};
const mark = k => (marks[k] = (Date.now() - T0) / 1000);
// page 2: n8n executions, preloaded off-camera
const n8n = await ctx.newPage(); mark('n8n_open');
await n8n.goto(`http://localhost:5688/workflow/${WF}/executions`); await sleep(4000);
const ign = n8n.getByText('Ignore for all workflows'); if (await ign.count()) { await ign.first().click(); await sleep(600); const c = n8n.getByRole('button', { name: 'Ignore for all workflows' }); if (await c.count()) await c.click(); await sleep(600); }
// page 1: the website form and the owner's view
const p = await ctx.newPage(); mark('site_open');
await p.goto('http://localhost:4710/'); await sleep(1500); mark('site_ready');
async function lead(d) {
  for (const [k, v] of Object.entries(d)) {
    const el = p.locator(`[name="${k}"]`);
    if ((await el.evaluate(e => e.tagName)) === 'SELECT') { await el.selectOption(v); await sleep(250); }
    else { await el.fill(''); await el.pressSequentially(v, { delay: k === 'message' ? 14 : 30 }); await sleep(120); }
  }
  await sleep(400);
  await p.click('#go');
  await p.waitForSelector('#confirm.show');
}
await lead({ name: 'Rachel Nguyen', phone: '614 555 0148', email: 'rachel.nguyen@example.com', city: 'Columbus', address: '1187 Neil Ave', service: 'Drain cleaning', preferred_time: 'This week, mornings', message: 'Both bathroom sinks drain slow and the tub takes forever to empty. Would like someone out this week.' });
await sleep(4500);
await p.evaluate(() => document.getElementById('confirm').classList.remove('show'));
await lead({ name: "Kevin O'Brien", phone: '(614) 555-0193', email: 'kobrien@example.com', city: 'Hilliard', address: '3920 Main St', service: 'Leak / burst pipe', preferred_time: 'Now', message: "Pipe under the kitchen split and water is everywhere, it's running into the basement. Can't find the shutoff." });
await sleep(5500); mark('site_end');
// switch to n8n
await n8n.bringToFront(); mark('n8n_show');
await sleep(800);
await n8n.locator('[data-test-id="execution-list-item"], .execution-card, a[href*="/executions/"]').first().click().catch(e => console.log('click list failed', e.message));
await sleep(1200);
await n8n.mouse.click(1300, 300); await n8n.keyboard.press('+'); await sleep(300); await n8n.keyboard.press('+'); await n8n.mouse.move(5, 700); await sleep(2500);
await n8n.locator('[data-test-id="canvas-node"]', { hasText: 'Read AI verdict' }).first().dblclick();
await sleep(5000); mark('n8n_end');
const v1 = await p.video().path(), v2 = await n8n.video().path();
await ctx.close(); await b.close();
fs.writeFileSync('video-out/marks.json', JSON.stringify({ marks, site: v1, n8n: v2 }, null, 2));
console.log(JSON.stringify(marks));
