// Routine Recorder: background worker.
//
// Keeps the recording. It numbers the steps the page script reports, takes the
// pictures, and adds what only the browser knows: page loads, new tabs and
// downloads. Everything is written to this extension's storage as it happens,
// because Chrome may shut this worker down between events.
import { KEYS, get, set, remove, removeRecording } from './lib/store.js';

const SCRIPT_ID = 'routine-recorder';
const HERE = new URL('.', self.location).pathname.slice(1); // 'recorder/' when the folder above was loaded, else ''
const WINDOW = 1100; // Chrome allows two screenshots in any one second; a little is added for safety
const SETTLE = 900; // how long after a step the "after" picture is taken
const KEEP = 5; // finished recordings kept on this computer
const BY_HAND = new Set(['click', 'dblclick', 'rightclick', 'key', 'change', 'type']);
const ICON = (name) => ({ 16: `icons/${name}16.png`, 32: `icons/${name}32.png`, 48: `icons/${name}48.png` });

let state = { activeId: null, ids: [] };
let rec = null; // the recording in progress, or null
let chain = Promise.resolve(); // steps are stored one at a time, in order
let afterTimer = null;
const cap = { job: null, last: null, times: [] };
const pres = new Map(); // a token -> a picture that a step may name as its own
let announced = 0;
let wantAfter = null; // a step waiting for the next picture to be its "after"
const cids = new Map(); // the page script's id for a step -> its number here
const navs = new Map(); // tab -> the page load whose picture is still to come
const navStart = new Map(); // tab -> when the page load in progress began
const gens = new Map(); // tab -> how many pages it has loaded; a picture belongs to one of them
const tabUrl = new Map();
const downloads = new Map();

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const saveState = () => set(KEYS.state, state);
const saveRec = () => (rec ? set(KEYS.rec(rec.id), rec) : null);
const recorded = (tabId) => !!rec && tabId != null && rec.tabIds.includes(tabId) && !rec.closed.includes(tabId);

function serial(fn) {
  const run = chain.then(fn);
  chain = run.catch((err) => console.warn('[routine-recorder]', err));
  return run;
}

const ready = (async () => {
  state = (await get(KEYS.state)) || state;
  rec = state.activeId ? (await get(KEYS.rec(state.activeId))) || null : null;
  if (rec) {
    // After a browser restart the recorded tabs no longer exist: close the recording as it stands.
    const open = await Promise.all(rec.tabIds.map((id) => chrome.tabs.get(id).catch(() => null)));
    if (!open.some(Boolean)) await seal(rec.lastT || rec.startedAt);
    else for (const tab of open) if (tab) tabUrl.set(tab.id, tab.url || ''); // this worker was restarted mid-recording
  } else if (state.activeId) {
    state.activeId = null;
    await saveState();
  }
  if (!rec) await unregister();
  await paint();
})();

// ---------- toolbar button ----------

async function paint() {
  const on = !!rec;
  try {
    await chrome.action.setIcon({ path: ICON(on ? 'rec' : 'icon') });
    await chrome.action.setBadgeBackgroundColor({ color: '#b42318' });
    await chrome.action.setBadgeTextColor({ color: '#ffffff' });
    await chrome.action.setBadgeText({ text: on ? String(rec.stepCount) : '' });
    await chrome.action.setTitle({ title: on ? 'Recording. Click to stop.' : 'Routine Recorder' });
  } catch { /* the toolbar is not ready yet */ }
}

// ---------- the page script ----------

async function unregister() {
  try {
    await chrome.scripting.unregisterContentScripts({ ids: [SCRIPT_ID] });
  } catch { /* it was not registered */ }
}

// While recording, new pages get the page script as they load. A page script
// only starts watching once it has asked and been told its tab is recorded.
async function register() {
  await unregister();
  await chrome.scripting.registerContentScripts([{
    id: SCRIPT_ID,
    js: [`${HERE}content.js`],
    matches: ['<all_urls>'],
    allFrames: true,
    matchOriginAsFallback: true,
    runAt: 'document_start',
    persistAcrossSessions: false,
  }]);
}

// ---------- pictures ----------

// Resolves to a picture of the tab as it looks from now on, or null if none can be taken.
// Chrome limits how often pictures may be taken, so requests that arrive together share one.
// A picture is held in memory until a step uses it; only then is it stored (see keep).
function capture(tabId) {
  if (!rec || tabId == null) return Promise.resolve(null);
  const gen = gens.get(tabId) || 0;
  const running = cap.job;
  if (running && running.tabId === tabId && running.gen === gen) return running.promise;
  const mine = { tabId, gen };
  mine.promise = (async () => {
    if (running) await running.promise.catch(() => null);
    return snap(tabId);
  })().finally(() => {
    if (cap.job === mine) cap.job = null;
  });
  cap.job = mine;
  return mine.promise;
}

// Waits until Chrome will accept another screenshot: no more than two in any one second.
// Two in quick succession are fine, which is what a click soon after the last "after" picture needs.
async function turn() {
  for (;;) {
    const now = Date.now();
    cap.times = cap.times.filter((t) => now - t < WINDOW);
    if (cap.times.length < 2) break;
    await sleep(cap.times[0] + WINDOW - now);
  }
  cap.times.push(Date.now());
}

async function snap(tabId, again = true) {
  const mine = rec;
  try {
    const tab = await chrome.tabs.get(tabId);
    if (!mine || !tab.active) return null; // only ever photographs the tab the person is looking at
    await turn();
    let data;
    try {
      data = await chrome.tabs.captureVisibleTab(tab.windowId, { format: 'jpeg', quality: 82 });
    } catch (err) {
      if (!again || !/MAX_CAPTURE_VISIBLE_TAB_CALLS_PER_SECOND/.test(String(err?.message))) throw err;
      console.warn('[routine-recorder] Chrome refused a screenshot as one too many; trying once more');
      await sleep(600);
      return snap(tabId, false);
    }
    const t = Date.now();
    const now = await chrome.tabs.get(tabId);
    if (rec !== mine || !now.active) return null; // they switched tabs meanwhile: not ours to keep
    const last = cap.last;
    if (last && last.tabId === tabId && last.data === data) {
      last.t = t; // the screen looks exactly as it did: the same picture serves
    } else {
      // mixed: the page changed address while the picture was being taken, so it may show either page.
      cap.last = { id: null, t, tabId, tab: mine.tabIds.indexOf(tabId), url: now.url || '', mixed: (tab.url || '') !== (now.url || ''), data };
    }
    announce(tabId, cap.last);
    return cap.last;
  } catch {
    return null; // a page Chrome will not photograph
  }
}

// Tells the page a picture now exists. If nothing changes on the page before the next
// click, that click can name this picture as its "before", instead of asking for a new
// one that might not be taken until the click has landed.
function announce(tabId, shot) {
  shot.token ||= `b${++announced}`;
  remember(shot.token, Promise.resolve(shot));
  if (wantAfter && Date.now() < wantAfter.until) {
    const { seq } = wantAfter;
    serial(() => giveAfter(seq, shot));
  }
  wantAfter = null;
  chrome.tabs.sendMessage(tabId, { type: 'pictured', token: shot.token, t: shot.t }).catch(() => {});
}

function remember(token, promise) {
  pres.delete(token);
  pres.set(token, promise);
  if (pres.size > 12) pres.delete(pres.keys().next().value);
}

// Stores a picture the first time a step uses it, and returns its number.
async function keep(shot) {
  if (!shot || !rec) return null;
  if (shot.id == null) {
    shot.id = rec.nextShot++;
    const stored = { id: shot.id, t: shot.t, tab: shot.tab, url: shot.url, data: shot.data };
    if (shot.mixed) stored.mixed = true;
    await set(KEYS.shot(rec.id, shot.id), stored);
  }
  return { id: shot.id, t: shot.t };
}

// ---------- steps ----------

async function patchStep(seq, fn) {
  if (!rec || !seq) return;
  const key = KEYS.step(rec.id, seq);
  const step = await get(key);
  if (!step) return;
  fn(step);
  await set(key, step);
}

async function findSeq(cid) {
  if (cids.has(cid)) return cids.get(cid);
  for (let n = rec.nextSeq - 1; n > 0 && n >= rec.nextSeq - 8; n--) {
    const step = await get(KEYS.step(rec.id, n));
    if (step?.cid === cid) return n;
  }
  return null;
}

// Runs inside serial(), so steps are numbered and stored in the order they arrive.
// picture: a promise for the step's picture; undefined to take one now; null for none.
async function addStep(step, tabId, picture) {
  if (!rec) return null;
  const seq = rec.nextSeq++;
  step.seq = seq;
  step.tab = Math.max(0, rec.tabIds.indexOf(tabId));
  delete step.pre;
  wantAfter = null;
  if (picture !== null && !step.shots) {
    const got = await keep(await (picture === undefined ? capture(tabId) : picture));
    if (!rec) return null;
    if (got) step.shots = { picture: got.id, pictureT: got.t };
  }
  // A step on a page whose own "loaded" picture is still to come: that page gets this picture.
  const nav = navs.get(tabId);
  if (nav && !nav.done && step.shots && step.type !== 'navigate') {
    nav.done = true;
    clearTimeout(nav.timer);
    await patchStep(nav.seq, (s) => {
      s.shots = { picture: step.shots.picture, pictureT: step.shots.pictureT };
    });
  }
  await set(KEYS.step(rec.id, seq), step);
  if (step.cid) {
    cids.set(step.cid, seq);
    if (cids.size > 60) cids.delete(cids.keys().next().value);
  }
  rec.stepCount++;
  rec.lastSeq = seq;
  rec.lastT = Math.max(rec.lastT, step.t);
  if (step.vp && !rec.viewport) rec.viewport = step.vp;
  if (BY_HAND.has(step.type)) rec.lastHand = { seq, t: step.t };
  await saveRec();
  chrome.action.setBadgeText({ text: String(rec.stepCount) }).catch(() => {});
  clearTimeout(afterTimer);
  // A full page load takes its picture when the page has loaded, not on this timer.
  if (step.type !== 'navigate' || step.inPage) afterTimer = setTimeout(() => serial(() => afterShot(seq, tabId)), SETTLE);
  return seq;
}

// The "after" picture: taken once the page has had a moment to react, unless the next step came first.
async function afterShot(seq, tabId) {
  if (!rec || rec.lastSeq !== seq) return;
  // Mid-typing is a poor moment: the picture would catch half a word, and Chrome's limit of
  // two pictures a second could then delay the one wanted just before the next click.
  // The page script takes a picture itself when typing pauses; that one becomes the "after".
  const busy = await chrome.tabs.sendMessage(tabId, { type: 'busy?' }, { frameId: rec.lastFrame || 0 }).catch(() => null);
  if (!rec || rec.lastSeq !== seq) return;
  if (busy?.typing) {
    wantAfter = { seq, until: Date.now() + 8000 };
    return;
  }
  await giveAfter(seq, await capture(tabId));
}

async function giveAfter(seq, shot) {
  if (!rec || rec.lastSeq !== seq) return;
  const got = await keep(shot);
  if (!got || !rec) return;
  await patchStep(seq, (s) => {
    if (!s.shots) s.shots = { picture: got.id, pictureT: got.t, late: true };
    else if (s.shots.picture === got.id) s.shots.same = true;
    else Object.assign(s.shots, { after: got.id, afterT: got.t });
  });
}

async function onPageStep(step, sender, picture) {
  const tabId = sender.tab.id;
  if (!recorded(tabId) || !step || typeof step !== 'object' || typeof step.t !== 'number') return;
  if (sender.frameId !== 0) {
    step.inFrame = true;
    step.pageUrl = sender.tab.url || '';
  }
  if (!step.title) step.title = sender.tab.title || '';
  rec.lastFrame = sender.frameId || 0;
  // A double-click arrives after its two single clicks: it takes their place.
  let kept = null;
  if (Array.isArray(step.replaces)) {
    for (const cid of step.replaces) {
      const seq = await findSeq(cid);
      const old = seq ? await get(KEYS.step(rec.id, seq)) : null;
      if (!old) continue;
      kept ||= old.shots;
      await remove(KEYS.step(rec.id, seq));
      rec.stepCount--;
    }
  }
  delete step.replaces;
  if (kept) step.shots = { picture: kept.picture, pictureT: kept.pictureT };
  await addStep(step, tabId, kept ? null : picture);
}

async function onPatch(msg) {
  if (!rec || !msg.patch || typeof msg.patch !== 'object' || !('result' in msg.patch)) return;
  const seq = await findSeq(msg.cid);
  if (seq) await patchStep(seq, (s) => { s.result = msg.patch.result; });
}

// ---------- page loads ----------

function causeOf(d, started) {
  const q = d.transitionQualifiers || [];
  if (d.transitionType === 'reload') return 'reload';
  if (q.includes('forward_back')) return 'back-forward';
  if (q.includes('from_address_bar') || ['typed', 'generated', 'keyword', 'keyword_generated'].includes(d.transitionType)) return 'address-bar';
  if (d.transitionType === 'auto_bookmark') return 'bookmark';
  if (d.transitionType === 'start_page') return 'start-page';
  const hand = rec.lastHand;
  if (hand && started - hand.t > -150 && started - hand.t < 4000) return 'step'; // it followed something the person did
  return 'page';
}

async function onCommitted(d) {
  if (!recorded(d.tabId)) return;
  const tabId = d.tabId;
  const started = navStart.get(tabId) ?? d.timeStamp;
  const cause = causeOf(d, started);
  gens.set(tabId, (gens.get(tabId) || 0) + 1);
  tabUrl.set(tabId, d.url);
  const old = navs.get(tabId);
  if (old) clearTimeout(old.timer);
  const step = { type: 'navigate', t: Math.round(d.timeStamp), url: d.url, cause, transition: d.transitionType };
  if (d.transitionQualifiers?.length) step.qualifiers = d.transitionQualifiers;
  if (cause === 'step') step.causedBy = rec.lastHand.seq;
  const seq = await addStep(step, tabId, null);
  navs.set(tabId, { seq, t0: started, done: false, timer: null });
  if (cause === 'step') await patchStep(step.causedBy, (s) => { s.navigatedTo = d.url; });
}

// The address changed without a page load, as single-page apps do.
async function onInPage(d, how) {
  if (!recorded(d.tabId)) return;
  const tabId = d.tabId;
  if (tabUrl.get(tabId) === d.url) return;
  tabUrl.set(tabId, d.url);
  const last = await get(KEYS.step(rec.id, rec.lastSeq));
  if (last && last.type === 'navigate' && last.tab === rec.tabIds.indexOf(tabId) && (last.inPage || d.timeStamp - last.t < 1500)) {
    // Apps often rewrite the address several times in a row: keep one step with where it ended up.
    await patchStep(last.seq, (s) => {
      if (s.inPage) s.url = d.url;
      else s.settledUrl = d.url;
    });
    return;
  }
  const hand = rec.lastHand;
  const byHand = hand && d.timeStamp - hand.t > -150 && d.timeStamp - hand.t < 4000;
  const step = { type: 'navigate', inPage: true, how, t: Math.round(d.timeStamp), url: d.url, cause: byHand ? 'step' : 'page' };
  if (byHand) step.causedBy = hand.seq;
  await addStep(step, tabId, null);
}

function armNavShot(tabId, delay) {
  const nav = navs.get(tabId);
  if (!nav || nav.done) return;
  clearTimeout(nav.timer);
  nav.timer = setTimeout(() => serial(async () => {
    if (!rec || nav.done) return;
    nav.done = true;
    const got = await keep(await capture(tabId));
    const tab = await chrome.tabs.get(tabId).catch(() => null);
    await patchStep(nav.seq, (s) => {
      if (got) s.shots = { picture: got.id, pictureT: got.t };
      if (tab?.title) s.title = tab.title;
    });
  }), delay);
}

const mainFrame = (d, fn) => {
  if (d.frameId !== 0) return;
  ready.then(() => {
    if (recorded(d.tabId)) serial(() => fn(d));
  });
};

chrome.webNavigation.onBeforeNavigate.addListener((d) => {
  if (d.frameId === 0) navStart.set(d.tabId, d.timeStamp);
});
chrome.webNavigation.onCommitted.addListener((d) => mainFrame(d, onCommitted));
chrome.webNavigation.onHistoryStateUpdated.addListener((d) => mainFrame(d, (x) => onInPage(x, 'history')));
chrome.webNavigation.onReferenceFragmentUpdated.addListener((d) => mainFrame(d, (x) => onInPage(x, 'hash')));
chrome.webNavigation.onDOMContentLoaded.addListener((d) => mainFrame(d, () => armNavShot(d.tabId, 2500)));
chrome.webNavigation.onCompleted.addListener((d) => mainFrame(d, async () => {
  const nav = navs.get(d.tabId);
  if (!nav) return;
  await patchStep(nav.seq, (s) => { s.loadMs = Math.max(0, Math.round(d.timeStamp - nav.t0)); });
  armNavShot(d.tabId, 350);
}));

// ---------- tabs and downloads ----------

chrome.tabs.onCreated.addListener((tab) => ready.then(() => {
  if (!rec || tab.openerTabId == null || !recorded(tab.openerTabId) || rec.tabIds.includes(tab.id)) return;
  // A tab opened from a recorded tab is part of the routine. It joins at once, so that its
  // page script is told "yes" when it asks whether to watch.
  rec.tabIds.push(tab.id);
  serial(async () => {
    if (!rec) return;
    await addStep({ type: 'tab-opened', t: Date.now(), url: tab.pendingUrl || tab.url || '', fromTab: rec.tabIds.indexOf(tab.openerTabId) }, tab.id, null);
  });
}));

chrome.tabs.onActivated.addListener(({ tabId, windowId }) => ready.then(() => {
  if (!rec) return;
  serial(async () => {
    if (!rec) return;
    if (!recorded(tabId)) {
      // A tab that is not part of the recording. Nothing in it is watched or photographed.
      // The moment is noted, so that whoever reads the recording knows to ask what happened there.
      if (rec.away) return;
      const mine = await chrome.tabs.get(rec.currentTab).catch(() => null);
      if (!mine || mine.windowId !== windowId) return;
      rec.away = true;
      await addStep({ type: 'away', t: Date.now() }, rec.currentTab, null);
      return;
    }
    if (rec.currentTab === tabId && !rec.away) return;
    const step = { type: 'switch-tab', t: Date.now() };
    if (rec.currentTab === tabId) step.back = true;
    rec.away = false;
    rec.currentTab = tabId;
    // A new tab that opens in front of the old one is one event, and "a new tab opened" already says it.
    const last = await get(KEYS.step(rec.id, rec.lastSeq));
    if (last?.type === 'tab-opened' && last.tab === rec.tabIds.indexOf(tabId) && step.t - last.t < 1500) {
      await saveRec();
      return;
    }
    const tab = await chrome.tabs.get(tabId).catch(() => null);
    await addStep({ ...step, url: tab?.url || '', title: tab?.title || '' }, tabId);
  });
}));

chrome.tabs.onRemoved.addListener((tabId) => ready.then(() => {
  navStart.delete(tabId);
  if (!recorded(tabId)) return;
  serial(async () => {
    if (!recorded(tabId)) return;
    await addStep({ type: 'tab-closed', t: Date.now() }, tabId, null);
    rec.closed.push(tabId);
    await saveRec();
    if (rec.tabIds.every((id) => rec.closed.includes(id))) await stop({ flush: false, inChain: true });
  });
}));

chrome.tabs.onReplaced.addListener((added, removed) => ready.then(() => {
  if (!rec) return;
  const at = rec.tabIds.indexOf(removed);
  if (at < 0) return;
  rec.tabIds[at] = added;
  if (rec.currentTab === removed) rec.currentTab = added;
  saveRec();
}));

chrome.downloads.onCreated.addListener((item) => ready.then(() => {
  if (!rec) return;
  serial(async () => {
    if (!rec) return;
    const url = String(item.finalUrl || item.url || '');
    const step = { type: 'download', t: Date.now(), url: url.startsWith('data:') ? 'data: (made by the page)' : url.slice(0, 500), file: baseName(item.filename), mime: item.mime || '' };
    const seq = await addStep(step, rec.currentTab, null);
    downloads.set(item.id, seq);
  });
}));

chrome.downloads.onChanged.addListener((delta) => ready.then(() => {
  const seq = downloads.get(delta.id);
  if (!rec || !seq || !delta.filename?.current) return;
  serial(() => patchStep(seq, (s) => { s.file = baseName(delta.filename.current); }));
}));

const baseName = (path) => String(path || '').split(/[\\/]/).pop();

// ---------- start and stop ----------

async function start(tabId) {
  await ready;
  if (rec) return { ok: true, already: true, id: rec.id };
  const tab = await chrome.tabs.get(tabId);
  const now = Date.now();
  rec = {
    id: `r${now.toString(36)}`,
    version: 1,
    startedAt: now,
    endedAt: null,
    title: '',
    notes: '',
    tabIds: [tab.id],
    closed: [],
    currentTab: tab.id,
    startUrl: tab.url || '',
    startTitle: tab.title || '',
    nextSeq: 1,
    nextShot: 1,
    stepCount: 0,
    lastSeq: 0,
    lastT: now,
    lastHand: null,
    viewport: null,
    finalShot: null,
    env: {
      userAgent: navigator.userAgent,
      language: navigator.language,
      timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      recorderVersion: chrome.runtime.getManifest().version,
    },
  };
  state.activeId = rec.id;
  state.ids = [...state.ids.filter((id) => id !== rec.id), rec.id];
  await saveState();
  await saveRec();
  tabUrl.set(tab.id, tab.url || '');
  await register();
  // Pages already open get the page script now. If one of a page's frames refuses it, the page itself is tried alone.
  const inject = (target) => chrome.scripting.executeScript({ target, files: [`${HERE}content.js`] });
  let limited = false;
  try {
    await inject({ tabId: tab.id, allFrames: true }).catch(() => inject({ tabId: tab.id }));
  } catch {
    limited = true; // Chrome keeps extensions out of its own pages; recording begins on the next page
  }
  await paint();
  await serial(() => addStep({ type: 'start', t: now, url: tab.url || '', title: tab.title || '' }, tab.id));
  prune();
  return { ok: true, id: rec.id, limited };
}

// Closes the recording in progress. Runs inside serial().
async function seal(endedAt, finalShot = null) {
  clearTimeout(afterTimer);
  for (const nav of navs.values()) clearTimeout(nav.timer);
  rec.endedAt = endedAt;
  rec.finalShot = finalShot;
  await saveRec();
  rec = null;
  state.activeId = null;
  await saveState();
  pres.clear();
  wantAfter = null;
  cap.last = null;
  cids.clear();
  navs.clear();
  gens.clear();
  tabUrl.clear();
  downloads.clear();
  await unregister();
  await paint();
}

async function stop({ flush = true, open = true, inChain = false } = {}) {
  await ready;
  if (!rec) return { ok: true, id: state.ids.at(-1) || null };
  const id = rec.id;
  if (flush) {
    // Ask the pages for anything typed but not yet reported, then give those messages time to land.
    const live = rec.tabIds.filter((tabId) => !rec.closed.includes(tabId));
    await Promise.all(live.map((tabId) => chrome.tabs.sendMessage(tabId, { type: 'stop' }).catch(() => {})));
    await sleep(150);
  }
  const finish = async () => {
    if (!rec) return;
    const tabId = rec.currentTab;
    const got = rec.closed.includes(tabId) ? null : await keep(await capture(tabId));
    const tab = await chrome.tabs.get(tabId).catch(() => null);
    rec.finalUrl = tab?.url || '';
    rec.finalTitle = tab?.title || '';
    await seal(Date.now(), got);
  };
  if (inChain) await finish();
  else await serial(finish);
  if (open) await chrome.tabs.create({ url: chrome.runtime.getURL(`${HERE}review.html?id=${id}&save=1`) }); // save=1: open the Save As window
  return { ok: true, id };
}

// Old recordings are removed so pictures do not pile up on this computer.
async function prune() {
  const old = state.ids.filter((id) => id !== state.activeId).slice(0, -KEEP);
  if (!old.length) return;
  for (const id of old) await removeRecording(id);
  state.ids = state.ids.filter((id) => !old.includes(id));
  await saveState();
}

// ---------- messages ----------

async function summary(id) {
  const r = id ? await get(KEYS.rec(id)) : null;
  return r ? { id: r.id, title: r.title, startedAt: r.startedAt, endedAt: r.endedAt, steps: r.stepCount, startUrl: r.startUrl } : null;
}

async function ui(msg) {
  switch (msg.type) {
    case 'ui:status': {
      const lastId = state.ids.filter((id) => id !== state.activeId).at(-1);
      return { ok: true, recording: !!rec, id: rec?.id || null, startedAt: rec?.startedAt || null, steps: rec?.stepCount || 0, last: await summary(lastId) };
    }
    case 'ui:start': {
      let tabId = msg.tabId;
      if (tabId == null) tabId = (await chrome.tabs.query({ active: true, lastFocusedWindow: true }))[0]?.id;
      if (tabId == null) return { ok: false, error: 'There is no tab to record.' };
      return start(tabId);
    }
    case 'ui:stop':
      return stop({ open: msg.open !== false });
    case 'ui:note': {
      const text = String(msg.text || '').trim().slice(0, 2000);
      if (!rec || !text) return { ok: false };
      await serial(async () => {
        if (!rec) return;
        const tab = await chrome.tabs.get(rec.currentTab).catch(() => null);
        await addStep({ type: 'note', t: Date.now(), text, url: tab?.url || '', title: tab?.title || '' }, rec.currentTab);
      });
      return { ok: true, steps: rec?.stepCount || 0 };
    }
    case 'ui:list':
      return { ok: true, recordings: (await Promise.all(state.ids.map(summary))).filter(Boolean) };
    case 'ui:delete': {
      if (rec?.id === msg.id) return { ok: false, error: 'That recording is still running.' };
      await removeRecording(msg.id);
      state.ids = state.ids.filter((id) => id !== msg.id);
      await saveState();
      return { ok: true };
    }
    default:
      return { ok: false, error: 'unknown request' };
  }
}

async function handle(msg, sender) {
  await ready;
  const type = String(msg?.type || '');
  if (type.startsWith('ui:')) {
    // Only this extension's own pages may start, stop or delete recordings.
    if (sender.id !== chrome.runtime.id || !String(sender.url || '').startsWith(chrome.runtime.getURL(''))) return { ok: false, error: 'not allowed' };
    return ui(msg);
  }
  const tabId = sender.tab?.id;
  if (!recorded(tabId)) return { recording: false };
  if (type === 'preshot') {
    if (typeof msg.token === 'string') remember(msg.token, capture(tabId));
  } else if (type === 'step') {
    // The step's picture is settled now, as it arrives, so that steps waiting their turn
    // to be stored cannot make it late: the one the page asked for ahead of time, else one taken now.
    const asked = typeof msg.step?.pre === 'string' ? pres.get(msg.step.pre) : null;
    const picture = asked ? asked.then((shot) => shot || capture(tabId)) : capture(tabId);
    serial(() => onPageStep(msg.step, sender, picture));
  } else if (type === 'patch') {
    serial(() => onPatch(msg));
  } else if (type === 'hello' && sender.frameId === 0) {
    if (msg.vp && !rec.viewport) rec.viewport = msg.vp;
  }
  return { recording: true };
}

chrome.runtime.onMessage.addListener((msg, sender, reply) => {
  handle(msg, sender).then(reply, (err) => reply({ ok: false, error: String(err?.message || err) }));
  return true;
});

chrome.commands.onCommand.addListener(async (command) => {
  if (command !== 'toggle-recording') return;
  await ready;
  if (rec) {
    await stop();
    return;
  }
  const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  if (tab) await start(tab.id);
});
