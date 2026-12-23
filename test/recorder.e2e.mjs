// End-to-end test of the Routine Recorder extension.
//
// A real Chromium loads the extension, a scripted "person" does a task on the
// practice page with real mouse and keyboard input, and the file the extension
// saves is unpacked and checked. The saved replay.json is then run in a second,
// clean browser with Google's own replay library to prove the recording is
// enough to repeat the routine.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { startMock } from '../mock/server.js';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const out = path.join(root, 'test-output', 'recorder');
const profile = path.join(root, '.test-profile', 'recorder');
for (const d of [out, profile]) fs.rmSync(d, { recursive: true, force: true });
fs.mkdirSync(out, { recursive: true });
const BASE = 'http://localhost:5599/';
const PIN = '4821'; // typed into a password box; must never appear in the saved file
process.env.PLAYWRIGHT_BROWSERS_PATH ||= path.join(root, '.browsers');
const { chromium } = await import('playwright');

const transcript = [];
const say = (line = '') => { console.log(line); transcript.push(line); };
let passed = 0;
const check = (cond, label) => { assert.ok(cond, label); passed++; say(`   PASS  ${label}`); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const mock = await startMock(5599);
const ext = root; // the main folder; recorder.edge.mjs loads recorder/, so both ways of installing are tested
const ctx = await chromium.launchPersistentContext(profile, {
  channel: 'chromium',
  headless: true,
  viewport: { width: 1280, height: 900 },
  args: [`--disable-extensions-except=${ext}`, `--load-extension=${ext}`],
});
let [worker] = ctx.serviceWorkers();
worker ||= await ctx.waitForEvent('serviceworker');
const extId = new URL(worker.url()).host;
const page = ctx.pages()[0] || (await ctx.newPage());
// A browser with no screen cannot show the Save As window. "cancel" leaves it to Chrome, which then
// reports it as cancelled; "accept" has the test's folder chosen for the person.
const cdp = await ctx.newCDPSession(page);
const saveAsWindow = (answer) => cdp.send('Browser.setDownloadBehavior', answer === 'cancel' ? { behavior: 'default' } : { behavior: 'allow', downloadPath: path.join(out, 'chosen') });
await saveAsWindow('accept');
const errors = [];
worker.on('console', (m) => { if (['error', 'warning'].includes(m.type())) errors.push(`worker: ${m.text()}`); });

// The toolbar popup, opened in a window of its own so that the page being
// recorded stays the visible tab, as it does when a person clicks the button.
let panel = null;
async function openPanel(urlPrefix) {
  const boot = await ctx.newPage();
  await boot.goto(`chrome-extension://${extId}/recorder/popup.html`);
  const tabId = await boot.evaluate(async (prefix) => (await chrome.tabs.query({})).find((t) => (t.url || '').startsWith(prefix)).id, urlPrefix);
  const opened = ctx.waitForEvent('page');
  await boot.evaluate((id) => chrome.windows.create({ url: `/recorder/popup.html?tab=${id}`, type: 'popup', width: 380, height: 520, focused: false }), tabId);
  panel = await opened;
  await panel.waitForLoadState();
  await boot.close();
  await page.bringToFront();
}
const ui = (msg) => panel.evaluate((m) => chrome.runtime.sendMessage(m), msg);
const stepCount = async () => (await ui({ type: 'ui:status' })).steps;
// Wait until the recorder has taken in everything done so far.
async function settle(ms = 250) {
  let last = -1;
  for (let i = 0; i < 40; i++) {
    await sleep(ms);
    const n = await stepCount();
    if (n === last) return n;
    last = n;
  }
  return last;
}

async function startRecording(urlPrefix) {
  await openPanel(urlPrefix);
  await panel.click('#start');
  await panel.waitForSelector('#live:not([hidden])');
  await page.bringToFront();
  await sleep(300);
}

// Stops, then drives the review page that opens: name the routine, save the file.
// onStop answers the Save As window that opens by itself when the recording stops.
async function stopAndSave({ title, notes, edit, file, onStop = 'accept', afterStop }) {
  await saveAsWindow(onStop);
  const opened = ctx.waitForEvent('page', (p) => p.url().includes('review.html'));
  await ui({ type: 'ui:stop' });
  const review = await opened;
  await review.waitForSelector('#steps li');
  await review.waitForFunction(() => document.querySelectorAll('#steps img').length > 0);
  review.on('pageerror', (e) => errors.push(`review: ${e.message}`));
  await review.waitForFunction(() => /^(Saved|Not saved)/.test(document.getElementById('status').textContent));
  if (afterStop) await afterStop(review);
  await saveAsWindow('accept');
  await review.fill('#title', title);
  await review.fill('#notes', notes);
  if (edit) await edit(review);
  await sleep(400);
  await review.click('#save');
  await review.waitForSelector('#saved:not([hidden])');
  const savedTo = await review.textContent('#file-name');
  const zipPath = path.join(out, file);
  fs.copyFileSync(savedTo, zipPath);
  await panel.close();
  return { review, zipPath, savedTo, prompt: await review.inputValue('#message') };
}

function unpack(zipPath) {
  const dir = zipPath.replace(/\.zip$/, '');
  fs.rmSync(dir, { recursive: true, force: true });
  // On Windows, two independent unzip tools: its own, and Info-ZIP's integrity test. Elsewhere Info-ZIP does both.
  if (process.platform === 'win32') execFileSync('powershell.exe', ['-NoProfile', '-Command', `Expand-Archive -LiteralPath '${zipPath}' -DestinationPath '${dir}' -Force`], { stdio: 'pipe' });
  else execFileSync('unzip', ['-q', zipPath, '-d', dir], { stdio: 'pipe' });
  let tested = '';
  try {
    tested = execFileSync('unzip', ['-tq', zipPath], { encoding: 'utf8' });
  } catch (e) {
    tested = e.code === 'ENOENT' ? 'skipped (no unzip tool)' : `FAILED: ${e.stdout || e.message}`;
  }
  return { dir, tested };
}

// Width and height of a JPEG, read from its frame header.
function jpegSize(buf) {
  if (buf[0] !== 0xff || buf[1] !== 0xd8) return null;
  for (let i = 2; i < buf.length - 9; ) {
    if (buf[i] !== 0xff) return null;
    const marker = buf[i + 1];
    const len = buf.readUInt16BE(i + 2);
    if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) return { height: buf.readUInt16BE(i + 5), width: buf.readUInt16BE(i + 7) };
    i += 2 + len;
  }
  return null;
}

function checkPictures(dir, doc, label) {
  let count = 0;
  for (const s of doc.steps) {
    const pic = s.screenshots;
    if (!pic) continue;
    for (const key of ['picture', 'after']) {
      if (!pic[key]) continue;
      const size = jpegSize(fs.readFileSync(path.join(dir, pic[key])));
      assert.ok(size, `${pic[key]} is a JPEG`);
      if (key === 'picture') assert.deepEqual(size, { width: pic.width, height: pic.height }, `${pic[key]} has the stated size`);
      count++;
    }
  }
  if (doc.end.picture) {
    assert.ok(jpegSize(fs.readFileSync(path.join(dir, doc.end.picture))), 'final picture is a JPEG');
    count++;
  }
  check(count > 0, `${label}: all ${count} pictures named in the recording exist and are valid JPEGs of the stated size`);
  return count;
}

const find = (doc, test) => doc.steps.find(test);
const list = (doc) => doc.steps.forEach((s) => say(`      ${String(s.n).padStart(2)}. [${(s.elapsedMs / 1000).toFixed(1).padStart(5)}s] ${s.summary}${s.screenshots ? `  {picture ${s.screenshots.takenMs}ms${s.screenshots.after ? `, after +${s.screenshots.afterTakenMs}ms` : ''}}` : '  {no picture}'}`));

// =====================================================================
say('1. A person records a task on the practice page');
await page.goto(`${BASE}playground`);
await page.evaluate(() => localStorage.clear());
await page.reload();
await startRecording(`${BASE}playground`);
const type = (text) => page.keyboard.type(text, { delay: 35 });
// A person's click: the pointer comes to rest on the thing, the button is held for a moment,
// and there is a pause before the next action.
async function click(target, { then = 1100, ...opts } = {}) {
  const loc = typeof target === 'string' ? page.locator(target) : target;
  await loc.hover(opts.position ? { position: opts.position } : {});
  await sleep(280);
  await loc.click({ delay: 90, ...opts });
  await sleep(then);
}

await click('#first', { then: 300 });
await type('Sam');
await sleep(600);
await page.keyboard.press('Tab'); // moves to the email box
await sleep(300);
await type('sam@example.com');
await click('#pin', { then: 300 });
await type(PIN);
await sleep(600);
await page.keyboard.press('Tab'); // moves to the Plan dropdown
await sleep(500);
await page.keyboard.press('ArrowDown'); // Monthly -> Annual
await sleep(1100);
await click(page.locator('label', { hasText: 'Send welcome email' }), { position: { x: 90, y: 9 } });
await click('input[value="metric"]');
await click('#notes', { then: 300 });
await type('Prefers mornings');
await page.keyboard.press('Enter');
await type('Has a knee injury');
await click('.rich', { then: 300 });
await page.keyboard.press('Control+End');
await type(' Bring a towel.');
await click('#add', { then: 1500 }); // the "after" picture should catch the "Member added" message
await click(page.locator('#rows tr', { hasText: 'Priya Patel' }).locator('button'));
await click(page.locator('fancy-toggle button')); // inside a web component
await click(page.frameLocator('iframe').locator('#help')); // inside an embedded frame
await page.click('.cardlike'); // a plain <div> that acts as a button, clicked at machine speed with no pause first
await sleep(1100);
const cell = page.locator('#rows td', { hasText: 'Alex Chen' });
await cell.hover();
await sleep(280);
await cell.dblclick({ delay: 60 });
await sleep(1100);
await page.keyboard.press('Control+s');
await sleep(1100);
await click(page.getByRole('tab', { name: 'Billing' })); // changes the address without loading a page
await settle();
await ui({ type: 'ui:note', text: 'Search for whoever joined most recently, not always Priya.' });
await sleep(700);
await click('#q', { then: 300 });
await type('priya');
await sleep(700);
await page.keyboard.press('Enter'); // submits the form: a real page load
await page.waitForURL('**/done?q=priya');
await sleep(1500);
await click('#back', { then: 0 });
await page.waitForURL('**/playground');
await sleep(1500);
await click(page.locator('header h1'), { button: 'right' });
const recordedSteps = await settle();
const original = await page.evaluate(() => JSON.parse(localStorage.getItem('playground')));
check(recordedSteps > 25, `the toolbar counter shows ${recordedSteps} steps while recording`);
check(original.members.length === 1 && original.events.length >= 8, 'the practice page itself registered the task (1 member added, 8+ other actions)');

say('2. Stop, review, save the file');
const a = await stopAndSave({
  title: 'Add a new member',
  notes: 'I do this whenever someone joins.\nThe name and email are different each time.',
  file: 'playground.zip',
  onStop: 'cancel',
  afterStop: async (review) => {
    check(/^Not saved/.test(await review.textContent('#status')) && !(await review.isVisible('#saved')) && (await review.isEnabled('#save')), 'the Save As window opens by itself when the recording stops; Cancel there saves nothing and leaves the Save button ready');
    await review.reload();
    await review.waitForSelector('#steps img');
    check((await review.textContent('#status')) === '', 'reloading the review page does not open the Save As window again');
  },
  edit: async (review) => {
    await review.screenshot({ path: path.join(out, 'review-page.png') });
    // "This value is different each time" on the first name; remove the stray right-click.
    await review.locator('li.step', { hasText: 'Typed "Sam"' }).locator('input[type="checkbox"]').check();
    await review.locator('li.step', { hasText: 'Right-clicked' }).locator('button.drop').click();
    await review.locator('li.step', { hasText: 'Clicked the "Add member" button' }).locator('input[type="text"]').fill('Wait for the green "Member added" message before going on.');
    await review.keyboard.press('Tab');
  },
});
await sleep(1500); // the page scrolls up to the prompt
await a.review.screenshot({ path: path.join(out, 'review-saved.png') });
const [barEnds, headingAt, copyEnds] = await a.review.evaluate(() => [document.querySelector('.bar').getBoundingClientRect().bottom, document.querySelector('#saved h2').getBoundingClientRect().top, document.getElementById('copy').getBoundingClientRect().bottom]);
check(headingAt >= barEnds && copyEnds <= 900, 'after saving, the prompt box and its Copy button are on screen');
check(await a.review.evaluate(() => { const box = document.getElementById('message'); box.scrollTop = 1e6; const scrolls = box.scrollTop > 0; box.scrollTop = 0; return scrolls; }), 'the prompt is longer than its box, and the box scrolls');
check(path.dirname(a.savedTo) === path.join(out, 'chosen'), 'the file is in the folder chosen in the Save As window');
fs.writeFileSync(path.join(out, 'prompt.md'), a.prompt);
check(a.prompt.includes('called "Add a new member"') && a.prompt.includes('> The name and email are different each time.'), 'the prompt says what the recording is, with the name and notes');
check(a.prompt.split('\n').includes(a.savedTo), 'the prompt gives the full path of the saved file on a line of its own');
check(a.prompt.includes('A Hermes skill named "add-a-new-member"') && a.prompt.includes('take them from me on every run: First name.'), 'the prompt says what to build, and which value to ask for each time');
check(['Build nothing yet', '[Hermes decides]', '## 2. Let me change it by talking', 'DECISION NEEDED', 'You, Hermes, make every decision', 'use your question box (the clarify tool)', 'times out, I have not answered', 'at the size I used, 1'].every((part) => a.prompt.includes(part)), 'the prompt asks for an outline first, lets the person change it by talking, and gives mid-run decisions to Hermes');
await a.review.click('#copy');
await a.review.waitForFunction(() => document.getElementById('copied').textContent === 'Copied.');
const pasted = await a.review.evaluateHandle(() => document.body.appendChild(document.createElement('textarea')));
await pasted.focus();
await a.review.keyboard.press('Control+v');
check((await pasted.inputValue()) === a.prompt, 'the Copy button puts the whole prompt on the clipboard');
await pasted.evaluate((box) => box.remove());
const zipSize = fs.statSync(a.zipPath).size;
check(zipSize > 50_000 && zipSize < 9.5 * 1024 * 1024, `the file is ${(zipSize / 1024 / 1024).toFixed(2)} MB, small enough to attach to a chat message`);

say('3. The saved file opens with ordinary unzip tools and holds what it should');
const ua = unpack(a.zipPath);
check(!ua.tested.startsWith('FAILED'), `integrity test by a second unzip tool: ${ua.tested.trim() || 'ok'}`);
for (const f of ['README.md', 'steps.md', 'recording.json', 'replay.json', 'report.html']) check(fs.existsSync(path.join(ua.dir, f)), `${f} is in the file`);
const doc = JSON.parse(fs.readFileSync(path.join(ua.dir, 'recording.json'), 'utf8'));
say(`   The ${doc.steps.length} recorded steps:`);
list(doc);
check(doc.title === 'Add a new member' && doc.notes.includes('whenever someone joins'), 'the name and notes typed on the review page are in the recording');
checkPictures(ua.dir, doc, 'practice page');

say('4. Each kind of action was captured correctly');
const first = find(doc, (s) => s.type === 'change' && s.target?.name === 'First name');
check(first?.input.after === 'Sam' && first.input.before === '' && first.input.changesEachTime === true, 'typing: "Sam" in "First name", with before and after, marked as different each time');
check(first.target.selectors.aria?.role === 'textbox' && first.target.selectors.css[0] === '#first' && first.target.section === 'New member', 'the element is described by role, name, section and selector');
const email = find(doc, (s) => s.type === 'change' && s.input?.after === 'sam@example.com');
check(email?.target.name === 'Email address' && email.target.nameFrom === 'placeholder', 'a box with no label is named from its placeholder text');
const pin = find(doc, (s) => s.type === 'change' && s.target?.name === 'Staff PIN');
check(pin?.input.redacted === true && !('after' in pin.input), 'the password box is recorded as "hidden value", with no value');
const texts = ['README.md', 'steps.md', 'recording.json', 'replay.json', 'report.html'].map((f) => fs.readFileSync(path.join(ua.dir, f), 'utf8')).join('\n');
check(!texts.includes(PIN), `the PIN typed (${PIN}) appears nowhere in the saved text files`);
const plan = find(doc, (s) => s.type === 'change' && s.target?.name === 'Plan');
check(plan?.input.before === 'monthly' && plan.input.after === 'annual' && plan.input.optionLabel === 'Annual', 'dropdown: Monthly -> Annual, with the visible label');
check(!!find(doc, (s) => s.summary === 'Ticked the "Send welcome email" checkbox'), 'checkbox: "Ticked the Send welcome email checkbox"');
check(!!find(doc, (s) => s.summary === 'Selected the "Metric" radio button'), 'radio button: "Selected the Metric radio button"');
const notes = find(doc, (s) => s.type === 'change' && s.target?.name === 'Notes');
check(notes?.input.after === 'Prefers mornings\nHas a knee injury', 'multi-line text is kept whole, including the line break');
check(!doc.steps.some((s) => s.type === 'key' && s.key === 'Enter' && s.target?.name === 'Notes'), 'Enter inside the notes box is treated as typing, not as a step');
const rich = find(doc, (s) => s.type === 'change' && s.target?.name === 'Welcome message');
check(rich?.input.after.trim() === 'Welcome to the gym! Bring a towel.' && rich.input.before.trim() === 'Welcome to the gym!', 'rich text editor: before and after text');
const add = find(doc, (s) => s.type === 'click' && s.target?.name === 'Add member');
check(add?.screenshots?.picture && add.screenshots.after && add.screenshots.takenMs < 0, `the "Add member" click has a picture from before the click (${-add.screenshots.takenMs} ms before) and one from after (${add.screenshots.afterTakenMs} ms after)`);
const areas = add.screenshots.changed;
check(add.screenshots.outlined?.width > 10 && Array.isArray(areas) && areas.length >= 2 && areas.every((r) => r.width * r.height < 0.25 * add.screenshots.width * add.screenshots.height),
  `its pictures mark the button clicked (red) and each area that changed (blue): ${Array.isArray(areas) ? areas.length : 0} separate areas, none covering a quarter of the page`);
check(add.note?.includes('Member added'), 'the note added to that step on the review page is attached to it');
const edit = find(doc, (s) => s.type === 'click' && s.target?.name === 'Edit');
check(edit?.target.near.includes('Priya Patel') && !edit.target.selectors.aria && edit.target.selectors.cssIsUnique, 'one of two "Edit" buttons: told apart by the row text beside it and a unique selector');
const shadow = find(doc, (s) => s.type === 'click' && /Dark mode/.test(s.target?.name || ''));
check(shadow?.target.selectors.css.length === 2 && shadow.target.selectors.css[0] === 'fancy-toggle', 'a button inside a web component is addressed through its shadow root');
const framed = find(doc, (s) => s.type === 'click' && s.target?.name === 'Open help');
check(framed?.frame?.path.join() === '0' && framed.target.box && framed.screenshots?.outlined, 'a button inside an embedded frame: frame path recorded, position worked out on the whole page');
const card = find(doc, (s) => s.type === 'click' && /Morning class/.test(s.target?.name || ''));
check(card?.target.tag === 'div', 'a plain <div> acting as a button is captured as the thing clicked');
const dbl = doc.steps.filter((s) => /Alex Chen/.test(s.target?.name || ''));
check(dbl.length === 1 && dbl[0].type === 'dblclick', 'a double-click is one step, not two clicks and a double-click');
const ctrlS = find(doc, (s) => s.type === 'key' && s.key === 's');
check(ctrlS?.modifiers?.join() === 'Control' && ctrlS.summary.startsWith('Pressed Ctrl+s'), 'keyboard shortcut Ctrl+S');
const tab = find(doc, (s) => s.type === 'click' && s.target?.name === 'Billing');
const inPage = find(doc, (s) => s.type === 'navigate' && s.navigation.samePage);
check(inPage?.navigation.url.endsWith('?tab=billing') && inPage.navigation.causedByStep === tab.n, 'an address change without a page load is recorded and linked to the click that caused it');
check(!!find(doc, (s) => s.type === 'note' && s.text.includes('joined most recently')), 'a note left while recording is a step of its own');
const enter = find(doc, (s) => s.type === 'key' && s.key === 'Enter');
const searchNav = find(doc, (s) => s.type === 'navigate' && s.navigation.url.includes('/done?q=priya'));
check(enter?.ledTo?.includes('/done?q=priya') && searchNav?.navigation.cause === 'step' && searchNav.navigation.causedByStep === enter.n, 'pressing Enter in the search box is linked to the page load it caused');
check(typeof searchNav.navigation.loadMs === 'number' && searchNav.screenshots?.picture, 'the page load has a load time and a picture of the loaded page');
const back = find(doc, (s) => s.type === 'navigate' && s.navigation.url.endsWith('/playground') && s.navigation.cause === 'step');
check(!!back, 'clicking the "Back to members" link is linked to the page load it caused');
check(!doc.steps.some((s) => s.type === 'rightclick'), 'the step removed on the review page is not in the file');
check(doc.steps.every((s, i) => s.n === i + 1 && (i === 0 || s.elapsedMs >= doc.steps[i - 1].elapsedMs) && s.waitMs === (i ? s.elapsedMs - doc.steps[i - 1].elapsedMs : 0)), 'steps are numbered in order, each with a timestamp and the pause since the step before');
check(doc.steps.every((s) => !Number.isNaN(Date.parse(s.time))), 'every step has a clock time');
const clicks = doc.steps.filter((s) => s.type === 'click' && s.screenshots);
const before = clicks.filter((s) => s.screenshots.takenMs < 0);
check(before.length >= clicks.length - 2, `${before.length} of ${clicks.length} clicks have a picture taken before the click landed (the others were clicked with no pause, and say so)`);
check(enter.screenshots?.takenMs < 0, 'pressing Enter has a picture from before the key was pressed, showing what had been typed');
const withPic = doc.steps.filter((s) => s.screenshots?.picture).length;
check(withPic >= doc.steps.length - 2, `${withPic} of ${doc.steps.length} steps have a picture`);
const md = fs.readFileSync(path.join(ua.dir, 'steps.md'), 'utf8');
check(md.includes('## Questions to settle with the person before automating') && md.includes('Typed and chosen values') && md.includes('Hidden values') && md.includes('Items picked from a list'), 'steps.md ends with the questions the agent should ask');
fs.copyFileSync(path.join(ua.dir, 'steps.md'), path.join(out, 'playground-steps.md'));

// =====================================================================
say('5. The role-and-name selectors really find the same element (checked with Puppeteer)');
const puppeteer = (await import('puppeteer')).default;
const { createRunner, parse, PuppeteerRunnerExtension } = await import('@puppeteer/replay');
const browser = await puppeteer.launch({ executablePath: chromium.executablePath(), headless: true, args: ['--window-size=1280,900', ...(process.platform === 'linux' ? ['--no-sandbox'] : [])] }); // Ubuntu blocks this Chromium's sandbox; Playwright turns it off too
// With this Puppeteer and this Chromium build, a page load started in the first moments of a
// new tab is aborted (measured: 0 of 5 succeed at once, 5 of 5 after half a second). So new tabs get a moment.
const freshPage = async (owner) => {
  const p = await owner.newPage();
  await sleep(700);
  return p;
};
{
  const p = await freshPage(browser);
  await p.goto(`${BASE}playground`);
  let agree = 0;
  const tried = [];
  for (const s of doc.steps) {
    const sel = s.target?.selectors;
    if (!sel?.aria || s.frame || !s.page.url.includes('/playground') || sel.css.length !== 1) continue;
    const key = `${sel.aria.role}:${sel.aria.name}`;
    if (tried.includes(key)) continue;
    tried.push(key);
    const byName = await p.$$(`aria/${sel.aria.name}[role="${sel.aria.role}"]`);
    const byCss = await p.$(sel.css[0]);
    const same = byName.length === 1 && byCss && (await p.evaluate((x, y) => x === y, byName[0], byCss));
    assert.ok(same, `role+name selector for ${key} finds exactly the element the CSS selector finds (found ${byName.length})`);
    agree++;
  }
  check(agree >= 8, `${agree} distinct role-and-name selectors each find exactly one element, the same one as the CSS selector: ${tried.join(', ')}`);
  await p.close();
}

say('6. replay.json repeats the routine in a clean browser (Google\'s @puppeteer/replay)');
async function replay(dir, startUrl) {
  const context = await browser.createBrowserContext(); // nothing carried over from the recording
  const p = await freshPage(context);
  const recording = parse(JSON.parse(fs.readFileSync(path.join(dir, 'replay.json'), 'utf8')));
  const runner = await createRunner(recording, new PuppeteerRunnerExtension(browser, p, { timeout: 8000 }));
  await runner.run();
  await sleep(400);
  return { p, context, recording };
}
{
  const { p, context, recording } = await replay(ua.dir);
  const replayed = await p.evaluate(() => JSON.parse(localStorage.getItem('playground')));
  say(`   replay.json has ${recording.steps.length} steps; it ran to the end without an error`);
  const m = replayed.members[0];
  const o = original.members[0];
  check(replayed.members.length === 1, 'the replay added one member, as the person did');
  check(m.first === o.first && m.email === o.email && m.plan === o.plan && m.welcome === o.welcome && m.units === o.units && m.notes === o.notes && m.message === o.message,
    `the replayed member matches the original: ${m.first}, ${m.email}, ${m.planLabel}, welcome email ${m.welcome}, ${m.units}, notes and message identical`);
  check(o.pinEntered === true && m.pinEntered === false, 'the PIN was left out of the replay, because it was never recorded');
  const strip = (events) => events.filter((e) => !e.startsWith('Results page'));
  check(JSON.stringify(strip(replayed.events)) === JSON.stringify(strip(original.events)), `the page registered the same actions in the same order: ${strip(replayed.events).join(' | ')}`);
  check(replayed.events.some((e) => e === 'Results page: ?q=priya') && p.url() === `${BASE}playground`, 'the replay searched, landed on the results page, and came back, ending on the same page');
  await p.screenshot({ path: path.join(out, 'replay-end.png') });
  await context.close();
}

// =====================================================================
say('7. The same on the simulated Fitbox workout editor');
await page.goto(BASE);
await page.evaluate(() => localStorage.clear());
await page.reload();
await startRecording(BASE);
const retype = async (selector, text) => {
  await click(selector, { then: 250 });
  await page.keyboard.press('Control+a');
  await type(text);
  await sleep(600);
};
await retype('#sections-0-rx', '60');
await page.keyboard.press('Tab'); // to the unit dropdown
await sleep(400);
await page.keyboard.press('ArrowDown'); // lb -> kg
await sleep(900);
await retype('[data-bind="sections.0.movements.0.load"]', '102.5/70 kg');
await retype('[data-bind="sections.0.movements.1.load"]', '22.5/15 kg');
await retype('#sections-0-desc', 'Back Squat 5x5 @ 102.5 kg. Rest 2:00 between sets.');
await click('#save', { then: 1500 });
await settle();
const savedOriginal = await page.evaluate(() => localStorage.getItem('fitbox-sim-workout'));
const b = await stopAndSave({
  title: 'Convert the Strength section to metric',
  notes: 'The program arrives in pounds every week. I change each weight to kilograms and save.',
  file: 'fitbox-editor.zip',
  afterStop: async (review) => {
    const first = await review.textContent('#file-name');
    check((await review.isVisible('#saved')) && fs.existsSync(first) && (await review.inputValue('#message')).split('\n').includes(first), 'choosing a folder when the recording stops saves the file and shows the prompt straight away');
    await review.fill('#title', 'Something else');
    check(!(await review.isVisible('#saved')) && /Save again/.test(await review.textContent('#status')), 'changing something after saving hides the old prompt and says to save again');
  },
});
const ub = unpack(b.zipPath);
const docB = JSON.parse(fs.readFileSync(path.join(ub.dir, 'recording.json'), 'utf8'));
list(docB);
checkPictures(ub.dir, docB, 'workout editor');
const rx = find(docB, (s) => s.type === 'change' && s.target?.name === 'Rx weight');
check(rx?.input.before === '135' && rx.input.after === '60' && rx.target.section.startsWith('Section 1'), 'the Rx weight change is recorded as 135 -> 60 under "Section 1: Strength"');
const unit = find(docB, (s) => s.type === 'change' && s.target?.name === 'Rx weight unit');
check(unit?.input.before === 'lb' && unit.input.after === 'kg', 'the unit dropdown change is recorded as lb -> kg');
const load = find(docB, (s) => s.type === 'change' && s.input?.after === '102.5/70 kg');
check(load?.input.before === '225/155 lb' && load.target.nameFrom === 'column heading' && /Back Squat/.test(load.target.near), 'a table cell with no label is named from its column ("Load / distance") and its row ("Back Squat")');
const saveStep = find(docB, (s) => s.type === 'click' && s.target?.name === 'Save Workout');
check(saveStep?.screenshots?.after, 'the Save click has an "after" picture');
{
  const { p, context } = await replay(ub.dir);
  const savedReplay = await p.evaluate(() => localStorage.getItem('fitbox-sim-workout'));
  check(savedReplay === savedOriginal, 'replaying the recording in a clean browser saves exactly the same workout as the person did');
  await context.close();
}

await browser.close();
await ctx.close();
mock.close();
check(errors.length === 0, `no errors from the extension while it ran${errors.length ? `: ${errors.join(' | ')}` : ''}`);
say('');
say(`ALL ${passed} CHECKS PASSED`);
fs.writeFileSync(path.join(out, 'transcript.txt'), transcript.join('\n'));
