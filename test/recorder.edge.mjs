// Hard cases for the Routine Recorder: the things a first real try is likely to hit.
//
//   1. Pressing Start on one of Chrome's own pages, which extensions cannot see.
//   2. A display scaled to 150%, where a picture's pixels are not the page's pixels.
//   3. A link that opens a second tab, and closing that tab again.
//   4. Going off to a tab that is not part of the recording.
//   5. Closing the recorded tab without pressing Stop.
//   6. Recording a second time in the same tab without reloading the page.
//   7. Chrome putting the extension's background worker to sleep mid-recording.
//
// Parts 1 to 6 run in Playwright. Part 7 runs in Puppeteer, because Playwright stays
// attached to the background worker and an attached worker is never put to sleep.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { startMock } from '../mock/server.js';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const out = path.join(root, 'test-output', 'recorder-edge');
const profile = path.join(root, '.test-profile', 'recorder-edge');
const profile2 = path.join(root, '.test-profile', 'recorder-edge-sleep');
for (const d of [out, profile, profile2]) fs.rmSync(d, { recursive: true, force: true });
fs.mkdirSync(out, { recursive: true });
const BASE = 'http://localhost:5599/';
const SCALE = 1.5;
const ELSEWHERE = 'typed-in-the-other-tab'; // typed in a tab that is not recorded; must not be in the file
process.env.PLAYWRIGHT_BROWSERS_PATH ||= path.join(root, '.browsers');
const { chromium } = await import('playwright');

const transcript = [];
const say = (line = '') => { console.log(line); transcript.push(line); };
let passed = 0;
const check = (cond, label) => { assert.ok(cond, label); passed++; say(`   PASS  ${label}`); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const errors = [];

const mock = await startMock(5599);
const ext = path.join(root, 'recorder');
const ctx = await chromium.launchPersistentContext(profile, {
  channel: 'chromium',
  headless: true,
  viewport: null, // the real window, so the display scale below is the real one
  args: [`--disable-extensions-except=${ext}`, `--load-extension=${ext}`, '--window-size=1280,900', `--force-device-scale-factor=${SCALE}`],
});
let [worker] = ctx.serviceWorkers();
worker ||= await ctx.waitForEvent('serviceworker');
const extId = new URL(worker.url()).host;
worker.on('console', (m) => { if (['error', 'warning'].includes(m.type())) errors.push(`worker: ${m.text()}`); });
const page = ctx.pages()[0] || (await ctx.newPage());
// A browser with no screen cannot show the Save As window: this chooses a folder for the person.
await (await ctx.newCDPSession(page)).send('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: path.join(out, 'chosen') });

// An extension page of our own, used to ask the recorder things and to open tabs the way a person would.
const desk = await ctx.newPage();
await desk.goto(`chrome-extension://${extId}/popup.html?tab=0`);
const ui = (msg) => desk.evaluate((m) => chrome.runtime.sendMessage(m), msg);
const tabIdOf = (prefix) => desk.evaluate(async (p) => (await chrome.tabs.query({})).find((t) => (t.url || t.pendingUrl || '').startsWith(p))?.id, prefix);

// The toolbar popup, in a window of its own so the recorded tab stays the visible one.
async function openPanel(urlPrefix) {
  const tabId = await tabIdOf(urlPrefix);
  assert.ok(tabId != null, `a tab at ${urlPrefix} exists`);
  const opened = ctx.waitForEvent('page');
  await desk.evaluate((id) => chrome.windows.create({ url: `popup.html?tab=${id}`, type: 'popup', width: 380, height: 540, focused: false }), tabId);
  const panel = await opened;
  await panel.waitForLoadState();
  return panel;
}

async function settle(status, ms = 300) {
  let last = -1;
  for (let i = 0; i < 40; i++) {
    await sleep(ms);
    const n = (await status()).steps;
    if (n === last) return n;
    last = n;
  }
  return last;
}

// A person's click: the pointer comes to rest, the button is held a moment, then a pause.
async function click(p, selector, { then = 1100 } = {}) {
  const loc = p.locator(selector);
  await loc.hover();
  await sleep(280);
  await loc.click({ delay: 90 });
  await sleep(then);
}

function unpack(zipPath) {
  const dir = zipPath.replace(/\.zip$/, '');
  fs.rmSync(dir, { recursive: true, force: true });
  if (process.platform === 'win32') execFileSync('powershell.exe', ['-NoProfile', '-Command', `Expand-Archive -LiteralPath '${zipPath}' -DestinationPath '${dir}' -Force`], { stdio: 'pipe' });
  else execFileSync('unzip', ['-q', zipPath, '-d', dir], { stdio: 'pipe' });
  const doc = JSON.parse(fs.readFileSync(path.join(dir, 'recording.json'), 'utf8'));
  for (const s of doc.steps) {
    say(`      ${String(s.n).padStart(2)}. [${(s.elapsedMs / 1000).toFixed(1).padStart(5)}s] tab ${s.page.tab + 1}  ${s.summary}${s.screenshots ? `  {picture ${s.screenshots.takenMs}ms${s.screenshots.after ? `, after +${s.screenshots.afterTakenMs}ms` : ''}}` : '  {no picture}'}`);
  }
  return { dir, doc, text: ['recording.json', 'steps.md', 'replay.json', 'report.html', 'README.md'].map((f) => fs.readFileSync(path.join(dir, f), 'utf8')).join('\n') };
}
const fileFor = (name) => path.join(out, `${name.toLowerCase().replace(/[^a-z0-9]+/g, '-')}.zip`);

// Saves the recording from its review page, as a person would, and unpacks it.
async function save(review, name) {
  await review.waitForSelector('#steps li');
  review.on('pageerror', (e) => errors.push(`review: ${e.message}`));
  await review.waitForSelector('#saved:not([hidden])'); // saved once already, when the recording stopped
  await review.fill('#title', name); // which hides the prompt until it is saved again
  await sleep(300);
  await review.click('#save');
  await review.waitForSelector('#saved:not([hidden])');
  fs.copyFileSync(await review.textContent('#file-name'), fileFor(name));
  await review.close();
  return unpack(fileFor(name));
}

async function stop(panel) {
  const opened = ctx.waitForEvent('page', (p) => p.url().includes('review.html'));
  await ui({ type: 'ui:stop' });
  const review = await opened;
  if (panel) await panel.close();
  return review;
}

// =====================================================================
say('1. Start is pressed on one of Chrome\'s own pages');
await page.goto('chrome://version');
let panel = await openPanel('chrome://version');
await panel.waitForSelector('#idle:not([hidden])');
await panel.screenshot({ path: path.join(out, 'popup-idle.png') });
await panel.click('#start');
await panel.waitForSelector('#live:not([hidden])');
const told = (await panel.textContent('#msg')) || '';
check(/does not let extensions see this page/i.test(told), `the popup explains: "${told}"`);
await page.bringToFront();
await page.goto(`${BASE}playground`);
await page.evaluate(() => localStorage.clear());
await sleep(900);
const metrics = await page.evaluate(() => ({ dpr: devicePixelRatio, w: innerWidth, h: innerHeight }));
check(metrics.dpr === SCALE, `the display is scaled to ${SCALE * 100}% (page ${metrics.w}x${metrics.h}, so a full picture is ${Math.round(metrics.w * SCALE)} pixels wide)`);

await click(page, '#first', { then: 300 });
await page.keyboard.type('Kim', { delay: 40 });
await sleep(700);
const addBox = await page.evaluate(() => { const r = document.querySelector('#add').getBoundingClientRect(); return { x: r.x, y: r.y, width: r.width, height: r.height }; });
await click(page, '#add');
await click(page, '#rows tr:nth-child(2) .edit');
await settle(() => ui({ type: 'ui:status' }));
await panel.reload();
await panel.waitForSelector('#live:not([hidden])');
await panel.screenshot({ path: path.join(out, 'popup-recording.png') });

let saved = await save(await stop(panel), 'Start on a Chrome page');
let { doc } = saved;
check(doc.steps[0].type === 'start' && doc.steps[0].page.url.startsWith('chrome://'), 'step 1 is the start on Chrome\'s own page');
const nav = doc.steps.find((s) => s.type === 'navigate');
check(nav?.navigation.url === `${BASE}playground` && nav.screenshots?.picture, 'going to the website is recorded, with a picture of the loaded page');
const typed = doc.steps.find((s) => s.type === 'change' && s.input?.after === 'Kim');
const addStep = doc.steps.find((s) => s.type === 'click' && s.target?.name === 'Add member');
const editStep = doc.steps.find((s) => s.type === 'click' && s.target?.name === 'Edit');
check(typed && addStep && editStep && typed.n < addStep.n && addStep.n < editStep.n, 'everything done on the website after that is recorded as usual');

say('2. On a display scaled to 150%, the marks still land on the right part of the picture');
const pic = addStep.screenshots;
const k = pic.width / metrics.w; // picture pixels per page pixel
const want = { x: addBox.x * k, y: addBox.y * k, width: addBox.width * k, height: addBox.height * k };
const o = pic.outlined;
const slack = 10;
check(pic.width === Math.min(1600, Math.round(metrics.w * SCALE)), `the picture is ${pic.width} pixels wide for a page ${metrics.w} wide`);
check(o && Math.abs(o.x - want.x) <= slack && Math.abs(o.y - want.y) <= slack && Math.abs(o.x + o.width - (want.x + want.width)) <= slack && Math.abs(o.y + o.height - (want.y + want.height)) <= slack,
  `the red outline (${o?.x},${o?.y} ${o?.width}x${o?.height}) surrounds the button, which is at ${Math.round(want.x)},${Math.round(want.y)} ${Math.round(want.width)}x${Math.round(want.height)} in the picture`);
check(Array.isArray(pic.changed) && pic.changed.length >= 1 && pic.changed.every((r) => r.x >= 0 && r.y >= 0 && r.x + r.width <= pic.width && r.y + r.height <= pic.height),
  `the "after" picture marks ${pic.changed?.length} changed area(s), all inside the picture`);
fs.copyFileSync(path.join(saved.dir, pic.picture), path.join(out, 'scaled-display-click.jpg'));
if (pic.after) fs.copyFileSync(path.join(saved.dir, pic.after), path.join(out, 'scaled-display-after.jpg'));

// =====================================================================
say('3. A link opens a second tab; the person works there, closes it and carries on');
await page.bringToFront();
await page.goto(`${BASE}playground?run=tabs`);
panel = await openPanel(`${BASE}playground?run=tabs`);
await panel.click('#start');
await panel.waitForSelector('#live:not([hidden])');
await page.bringToFront();
await sleep(400);
await click(page, '#first', { then: 300 });
await page.keyboard.type('Lee', { delay: 40 });
await sleep(500);
let opened = ctx.waitForEvent('page');
await click(page, '#guide');
const second = await opened;
await second.waitForLoadState();
await sleep(1300);
await click(second, '#back');
await second.waitForURL(/playground/);
await sleep(900);
await click(second, '#first', { then: 300 });
await second.keyboard.type('In the second tab', { delay: 30 });
await sleep(400);
await second.close(); // closed with the text still in the box, never "finished"
await sleep(900);
await click(page, '#rows tr:nth-child(1) .edit');

say('4. The person goes to a tab that is not part of the recording, then comes back');
const mainTab = await tabIdOf(`${BASE}playground?run=tabs`);
opened = ctx.waitForEvent('page');
await desk.evaluate(async ({ id, url }) => {
  const tab = await chrome.tabs.get(id);
  await chrome.tabs.create({ url, windowId: tab.windowId, active: true });
}, { id: mainTab, url: `${BASE}playground?elsewhere=1` });
const other = await opened;
await other.waitForLoadState();
await sleep(600);
await click(other, '#first', { then: 200 });
await other.keyboard.type(ELSEWHERE, { delay: 20 });
await click(other, '#add', { then: 600 });
await desk.evaluate((id) => chrome.tabs.update(id, { active: true }), mainTab);
await page.bringToFront();
await sleep(900);
await click(page, '#add');
await settle(() => ui({ type: 'ui:status' }));
await other.close();

saved = await save(await stop(panel), 'Second tab and time away');
doc = saved.doc;
const at = (test) => doc.steps.find(test);
const openedStep = at((s) => s.type === 'tab-opened');
check(openedStep && openedStep.openedFromTab === 0 && openedStep.page.tab === 1, 'the new tab is recorded as opened from the first one');
const backLink = at((s) => s.type === 'click' && s.target?.name === 'Back to members');
check(backLink?.page.tab === 1 && backLink.screenshots?.outlined, 'a click in the second tab is recorded as tab 2, with a picture of that tab and the link outlined');
const typedThere = at((s) => s.type === 'change' && s.input?.after === 'In the second tab');
check(typedThere?.page.tab === 1, 'text typed there is kept, although the tab was closed without leaving the box');
const closedStep = at((s) => s.type === 'tab-closed');
const cameBack = at((s) => s.type === 'switch-tab' && s.n > (closedStep?.n || 0));
check(closedStep?.page.tab === 1 && cameBack?.page.tab === 0, `closing it is recorded, and so is landing back on the first tab ("${cameBack?.summary}")`);
const editAgain = at((s) => s.type === 'click' && s.target?.name === 'Edit' && s.n > (closedStep?.n || 0));
check(editAgain?.page.tab === 0 && editAgain.screenshots?.outlined, 'the next click is back in tab 1, with the right picture');
const away = at((s) => s.type === 'away');
const returned = at((s) => s.type === 'switch-tab' && s.n > (away?.n || 1e9));
check(away && !away.screenshots && away.awayMs > 1000, `leaving for the other tab is one step, with no picture and the time away (${away?.awayMs} ms)`);
check(returned && returned.n === away.n + 1 && /Came back/.test(returned.summary), `nothing done in the other tab became a step; the next step is coming back: "${returned?.summary}"`);
check(!saved.text.includes(ELSEWHERE) && !saved.text.includes('elsewhere=1'), 'neither what was typed there nor its address is anywhere in the saved file');
check(/Time spent in another tab/.test(saved.text), 'the questions for the person include what they did in the other tab');
const lastAdd = at((s) => s.type === 'click' && s.target?.name === 'Add member' && s.n > returned.n);
check(lastAdd?.page.tab === 0 && lastAdd.screenshots?.takenMs < 0, 'recording carries on normally after coming back');
const replay = JSON.parse(fs.readFileSync(path.join(saved.dir, 'replay.json'), 'utf8'));
check(Array.isArray(replay.steps) && replay.steps.length > 5, `replay.json is still produced (${replay.steps.length} steps)`);

// =====================================================================
say('5. The recorded tab is closed without pressing Stop');
const solo = await ctx.newPage();
await solo.goto(`${BASE}playground?run=solo`);
panel = await openPanel(`${BASE}playground?run=solo`);
await panel.click('#start');
await panel.waitForSelector('#live:not([hidden])');
await solo.bringToFront();
await sleep(400);
await click(solo, '#first', { then: 300 });
await solo.keyboard.type('Bye', { delay: 40 });
await sleep(300);
opened = ctx.waitForEvent('page', (p) => p.url().includes('review.html'));
await solo.close();
const review = await opened;
await sleep(500);
check(!(await ui({ type: 'ui:status' })).recording, 'the recording ends by itself');
await panel.close();
saved = await save(review, 'Closed without stopping');
doc = saved.doc;
check(doc.steps.at(-1).type === 'tab-closed', 'the review page opens with the steps so far, ending in "Closed the tab"');
check(doc.steps.some((s) => s.type === 'change' && s.input?.after === 'Bye'), 'the text typed just before closing was not lost');
// =====================================================================
say('6. A second recording in a tab that was recorded before, without reloading the page');
await page.bringToFront();
check(page.url().includes('run=tabs'), 'the tab still shows the page from the earlier recording');
panel = await openPanel(`${BASE}playground?run=tabs`);
await panel.waitForSelector('#idle:not([hidden])');
check(/Last: .*steps/.test((await panel.textContent('#last-text')) || '') && (await panel.isVisible('#open-last')), `the popup offers the last recording: "${await panel.textContent('#last-text')}"`);
await panel.click('#start');
await panel.waitForSelector('#live:not([hidden])');
await page.bringToFront();
await sleep(400);
await click(page, '#notes', { then: 300 });
await page.keyboard.type('Again', { delay: 40 });
await sleep(500);
await click(page, '#rows tr:nth-child(1) .edit');
await settle(() => ui({ type: 'ui:status' }));
saved = await save(await stop(panel), 'Second recording in the same tab');
doc = saved.doc;
const count = (test) => doc.steps.filter(test).length;
check(count((s) => s.type === 'click' && s.target?.name === 'Notes') === 1 && count((s) => s.type === 'change' && s.input?.after === 'Again') === 1 && count((s) => s.type === 'click' && s.target?.name === 'Edit') === 1,
  'each action is recorded once, not twice: the page script from the first recording is not still listening');
check(doc.steps.length === 4, `the new recording holds only its own ${doc.steps.length} steps`);

check(errors.length === 0, `no errors from the extension in parts 1 to 6${errors.length ? `: ${errors.join(' | ')}` : ''}`);
await ctx.close();

// =====================================================================
say('7. Chrome puts the background worker to sleep in the middle of a recording');
{
  const { default: puppeteer } = await import('puppeteer');
  const browser = await puppeteer.launch({
    executablePath: chromium.executablePath(),
    headless: true,
    userDataDir: profile2,
    defaultViewport: null,
    ignoreDefaultArgs: ['--disable-extensions'],
    args: [`--disable-extensions-except=${ext}`, `--load-extension=${ext}`, '--window-size=1280,900', ...(process.platform === 'linux' ? ['--no-sandbox'] : [])], // Ubuntu blocks this Chromium's sandbox; Playwright turns it off too
  });
  const isWorker = (t) => t.type() === 'service_worker' && t.url().startsWith('chrome-extension://');
  const first = await browser.waitForTarget(isWorker, { timeout: 15000 });
  const id = new URL(first.url()).host;
  // With this Puppeteer and this Chromium build, a page load started in the first moments of a new tab is aborted.
  const fresh = async () => { const p = await browser.newPage(); await sleep(700); return p; };
  const p = await fresh();
  await p.goto(`${BASE}playground?run=sleep`);
  const desk2 = await fresh();
  await desk2.goto(`chrome-extension://${id}/popup.html?tab=0`);
  const ask = (msg) => desk2.evaluate((m) => chrome.runtime.sendMessage(m), msg);
  const tabId = await desk2.evaluate(async () => (await chrome.tabs.query({})).find((t) => (t.url || '').includes('run=sleep')).id);
  await p.bringToFront();
  const tap = async (sel, then = 1100) => { await p.hover(sel); await sleep(280); await p.click(sel, { delay: 90 }); await sleep(then); };

  check((await ask({ type: 'ui:start', tabId })).ok, 'recording starts');
  await sleep(400);
  await tap('#first', 300);
  await p.keyboard.type('Kim', { delay: 40 });
  await sleep(1300);
  const before = await ask({ type: 'ui:status' });

  // Chrome's documented way to test this: close the worker's target, as Chrome itself does after 30 idle seconds.
  await (await first.worker()).close();
  await sleep(1500);
  check(browser.targets().filter(isWorker).length === 0, 'the background worker is stopped; everything it held in memory is gone');

  await tap('#add'); // the first thing it hears is this click
  const woke = await browser.waitForTarget(isWorker, { timeout: 15000 });
  check(woke !== first, 'the click wakes a fresh worker');
  await tap('#rows tr:nth-child(2) .edit');
  await p.evaluate(() => history.replaceState({}, '', location.href)); // same address again: must not become a step
  await settle(() => ask({ type: 'ui:status' }));
  const after = await ask({ type: 'ui:status' });
  check(after.recording && after.id === before.id && after.startedAt === before.startedAt, 'the same recording carries on, with the same start time');
  check(after.steps >= before.steps + 3, `the steps done after the wake-up were added to it (${before.steps} steps before, ${after.steps} now)`);

  const reviewTarget = browser.waitForTarget((t) => t.url().includes('review.html'), { timeout: 15000 });
  await ask({ type: 'ui:stop' });
  const review2 = await (await reviewTarget).page();
  await review2.waitForSelector('#steps li');
  // The same builder the Save button uses, run in the review page; the file comes back here to be unpacked.
  const b64 = await review2.evaluate(async () => {
    const { KEYS, get, loadSteps } = await import('./lib/store.js');
    const { buildBundle } = await import('./lib/bundle.js');
    const rec = await get(KEYS.rec(new URLSearchParams(location.search).get('id')));
    const made = await buildBundle(rec, await loadSteps(rec));
    const bytes = new Uint8Array(await made.blob.arrayBuffer());
    let text = '';
    for (let i = 0; i < bytes.length; i += 0x8000) text += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    return btoa(text);
  });
  const zipPath = fileFor('Worker put to sleep');
  fs.writeFileSync(zipPath, Buffer.from(b64, 'base64'));
  await browser.close();

  const got = unpack(zipPath);
  const d = got.doc;
  const typedKim = d.steps.find((s) => s.type === 'change' && s.input?.after === 'Kim');
  const add = d.steps.find((s) => s.type === 'click' && s.target?.name === 'Add member');
  const edit = d.steps.find((s) => s.type === 'click' && s.target?.name === 'Edit');
  check(typedKim && add && edit && typedKim.n < add.n && add.n < edit.n, 'what was done before the sleep and after it is all there, in order');
  check(d.steps.every((s, i) => s.n === i + 1) && d.steps.every((s, i) => i === 0 || s.elapsedMs >= d.steps[i - 1].elapsedMs), 'the steps are numbered without a gap and the clock never runs backwards');
  check(add.screenshots?.picture && add.screenshots.outlined && edit.screenshots?.picture && edit.screenshots.takenMs < 0,
    `the clicks after the wake-up have their pictures (the waking click's was taken ${add.screenshots?.takenMs} ms from the click, the next one ${edit.screenshots?.takenMs} ms)`);
  check(d.steps.filter((s) => s.type === 'navigate').length === 0, 'no page change is invented when the worker has forgotten which address each tab was on');
}

say('');
say(`ALL ${passed} CHECKS PASSED`);
fs.writeFileSync(path.join(out, 'transcript.txt'), `${transcript.join('\n')}\n`);
mock.close();
