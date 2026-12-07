// Takes the raw screenshots in raw/: the whole canvas, a zoomed canvas, one execution
// (EXEC) and a node's input and output in it (NODE), and one email in Mailpit (MID).
// Needs Playwright (npm i playwright), Chromium at $CH, and state.json, a Playwright
// storage state logged in to the local n8n.
//   CH=/path/to/chromium EXEC=27 node scripts/screenshots.mjs <workflow id> <mailpit message id>
import { chromium } from 'playwright';
const [WF, MID] = process.argv.slice(2); const OUT = 'raw/'; (await import('node:fs')).mkdirSync(OUT, { recursive: true });
const b = await chromium.launch({ executablePath: process.env.CH });
const mk = async (w, h) => { const c = await b.newContext({ viewport: { width: w, height: h }, deviceScaleFactor: 2, storageState: 'state.json' }); return c.newPage(); };
const settle = ms => new Promise(r => setTimeout(r, ms));
const zoomAt = async (p, name, steps) => {
  const n = p.locator('[data-test-id="canvas-node"]', { hasText: name }).first();
  const bb = await n.boundingBox();
  await p.mouse.move(bb.x + bb.width/2, bb.y + bb.height/2);
  for (let i = 0; i < steps; i++) { await p.keyboard.down('Control'); await p.mouse.wheel(0, -100); await p.keyboard.up('Control'); await settle(120); }
  await settle(800);
};
// a) whole workflow, wide
let p = await mk(1800, 800);
await p.goto(`http://localhost:5688/workflow/${WF}`); await settle(4500);
await p.mouse.click(900, 200); await p.keyboard.press('1'); await settle(1000);
await p.screenshot({ path: OUT + 'wf-wide.png' });
// b) zoomed on qualify + route
p = await mk(+(process.env.VW||1600), +(process.env.VH||1200));
await p.goto(`http://localhost:5688/workflow/${WF}`); await settle(4500);
await p.mouse.click(800, 200); await p.keyboard.press('1'); await settle(800);
for (let i=0;i<+(process.env.Z||2);i++){ await p.keyboard.press('+'); await settle(300);} await p.mouse.move(5, 600); await settle(800);
await p.screenshot({ path: OUT + 'wf-zoom.png' });
// c) emergency execution with retry, Claude node output
p = await mk(1600, 1000);
await p.goto(`http://localhost:5688/workflow/${WF}/executions/${process.env.EXEC}`); await settle(5000);
await p.screenshot({ path: OUT + 'exec-list.png' });
await p.mouse.click(1000, 300); for (let i=0;i<2;i++){ await p.keyboard.press('+'); await settle(300);} await p.mouse.move(5, 900); await settle(800);
await p.screenshot({ path: OUT + 'exec-zoom.png' });
const fr = p.frameLocator('iframe').first();
const hasFrame = await p.locator('iframe').count();
const scope = hasFrame ? fr : p;
await scope.locator('[data-test-id="canvas-node"]', { hasText: process.env.NODE || 'Read AI verdict' }).first().dblclick();
await settle(2500);
await p.screenshot({ path: OUT + 'exec-ndv.png' });
// d) email
p = await mk(1600, 1000);
await p.goto(`http://localhost:8725/view/${MID}`); await settle(2500);
await p.screenshot({ path: OUT + 'mail.png' });
await b.close();
