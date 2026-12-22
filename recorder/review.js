// The page that opens when recording stops: choose where to save the file, copy
// the prompt that hands it to Hermes, look over the steps and name the routine.
import { KEYS, get, set, loadSteps, loadShot } from './lib/store.js';
import { describe, whereabouts, clock, span } from './lib/describe.js';
import { buildBundle, defaultTitle, hermesPrompt, liveSteps } from './lib/bundle.js';

const $ = (id) => document.getElementById(id);
const el = (tag, props = {}, ...children) => {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...children);
  return node;
};

let rec = null;
let steps = [];
let savedId = null; // Chrome's number for the last file saved
let edits = 0;

const status = (text) => { $('status').textContent = text || ''; };

function megabytes(bytes) {
  return bytes < 1024 * 1024 ? `${Math.max(1, Math.round(bytes / 1024))} KB` : `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

function refreshMeta() {
  const live = liveSteps(steps);
  const length = Math.max(0, (rec.endedAt || rec.lastT || rec.startedAt) - rec.startedAt);
  $('meta').textContent = `${live.length} ${live.length === 1 ? 'step' : 'steps'} · ${span(length)} · ${new Date(rec.startedAt).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })}`;
  let n = 0;
  for (const item of $('steps').children) {
    const step = steps.find((s) => String(s.seq) === item.dataset.seq);
    item.querySelector('.num').textContent = step?.deleted ? '–' : String(++n);
  }
  $('save').disabled = live.length === 0;
}

// The file and prompt no longer match what is on this page: take the prompt away until it is saved again.
function outdated() {
  $('saved').hidden = true;
  status('Changed since you saved. Save again to update the file and the prompt.');
}

function edited() {
  edits++;
  if (!$('saved').hidden) outdated();
}

// Saves a small change to one step without touching the others.
function saveStep(step) {
  edited();
  return set(KEYS.step(rec.id, step.seq), step);
}

let aboutTimer = null;
function saveAbout() {
  edited();
  clearTimeout(aboutTimer);
  aboutTimer = setTimeout(async () => {
    const fresh = (await get(KEYS.rec(rec.id))) || rec;
    fresh.title = $('title').value.trim();
    fresh.notes = $('notes').value.trim();
    rec = fresh;
    await set(KEYS.rec(rec.id), rec);
  }, 300);
}

function mark(step, shot) {
  // The outline only makes sense when the picture shows the page the step happened on.
  const box = step.target?.box;
  const vp = step.vp;
  const samePage = String(shot.url || '').split('#')[0] === String(step.pageUrl || step.url || '').split('#')[0];
  if (!box || !vp?.w || !vp?.h || step.shots?.late || shot.mixed || !samePage) return null;
  const pct = (v, of) => `${Math.max(0, Math.min(100, (v / of) * 100))}%`;
  const node = el('span', { className: 'mark' });
  node.style.left = pct(box.x, vp.w);
  node.style.top = pct(box.y, vp.h);
  node.style.width = pct(Math.min(box.width, vp.w - box.x), vp.w);
  node.style.height = pct(Math.min(box.height, vp.h - box.y), vp.h);
  return node;
}

function zoom(src, markNode) {
  $('zoom-img').src = src;
  const m = $('zoom-mark');
  m.hidden = !markNode;
  if (markNode) m.style.cssText = markNode.style.cssText;
  $('zoom').showModal();
}

async function figure(step, shotId, caption, withMark) {
  const shot = await loadShot(rec.id, shotId);
  if (!shot) return null;
  const markNode = withMark ? mark(step, shot) : null;
  const frame = el('button', { className: 'frame', type: 'button', title: 'Show larger' }, el('img', { src: shot.data, alt: caption, loading: 'lazy' }));
  if (markNode) frame.append(markNode);
  frame.addEventListener('click', () => zoom(shot.data, markNode));
  return el('figure', {}, frame, el('figcaption', {}, caption));
}

function row(step, numberOf) {
  const sentence = describe(step, numberOf);
  const where = whereabouts(step);
  const when = `${clock(step.t - rec.startedAt)}${where ? ` · ${where}` : ''}`;
  const shots = el('div', { className: 'shots' });
  const tools = el('div', { className: 'tools' });

  const note = el('input', { type: 'text', value: step.note || '', placeholder: 'Add a note for your agent about this step', maxLength: 500 });
  note.setAttribute('aria-label', 'Note about this step');
  note.addEventListener('change', () => {
    step.note = note.value.trim();
    saveStep(step);
  });
  tools.append(note);

  const typed = (step.type === 'change' || step.type === 'type') && !step.input?.redacted;
  if (typed) {
    const box = el('input', { type: 'checkbox', checked: !!step.variable });
    box.addEventListener('change', () => {
      step.variable = box.checked;
      saveStep(step);
    });
    tools.append(el('label', {}, box, 'This value is different each time'));
  }

  const drop = el('button', { className: 'link drop', type: 'button' }, step.deleted ? 'Put back' : 'Remove step');
  const item = el('li', { className: `step${step.deleted ? ' gone' : ''}` },
    el('div', { className: 'num' }),
    el('div', { className: 'body' }, el('div', { className: 'what' }, sentence), el('div', { className: 'when' }, when), shots, tools));
  item.dataset.seq = String(step.seq);
  drop.addEventListener('click', () => {
    step.deleted = !step.deleted;
    item.classList.toggle('gone', step.deleted);
    drop.textContent = step.deleted ? 'Put back' : 'Remove step';
    saveStep(step);
    refreshMeta();
  });
  tools.append(drop);

  // Pictures are loaded after the list is on screen, so a long recording still opens at once.
  const sh = step.shots;
  if (sh?.picture != null) {
    (async () => {
      const first = await figure(step, sh.picture, sh.late || sh.pictureT - step.t > 150 ? 'Just after' : 'When you did it', true);
      if (first) shots.append(first);
      const second = sh.after != null ? await figure(step, sh.after, 'A moment later', false) : null;
      if (second) shots.append(second);
    })();
  }
  return item;
}

// Opens Chrome's Save As window. Resolves to Chrome's record of the saved file, whose
// `filename` is the full path the person chose, or to null if they pressed Cancel.
async function saveAs(blob, filename) {
  const url = URL.createObjectURL(blob);
  try {
    const id = await chrome.downloads.download({ url, filename, saveAs: true });
    for (;;) {
      const [item] = await chrome.downloads.search({ id });
      if (item?.state === 'complete') return item;
      if (item?.state !== 'in_progress') throw new Error(item?.error || 'the download disappeared');
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  } catch (err) {
    if (/USER_CANCELED|canceled by the user/i.test(err?.message)) return null;
    throw err;
  } finally {
    URL.revokeObjectURL(url);
  }
}

async function save() {
  $('save').disabled = true;
  status('Preparing the pictures…');
  const before = edits;
  try {
    // Pick up the name and notes typed a moment ago.
    clearTimeout(aboutTimer);
    rec.title = $('title').value.trim();
    rec.notes = $('notes').value.trim();
    await set(KEYS.rec(rec.id), rec);

    const out = await buildBundle(rec, steps, { onProgress: (done, total) => status(`Preparing the pictures… ${done} of ${total}`) });
    status('Choose where to save it…');
    const file = await saveAs(out.blob, out.name);
    if (!file) {
      status('Not saved. Press the button when you are ready.');
      $('save').disabled = false;
      return;
    }

    savedId = file.id;
    $('file-name').textContent = file.filename;
    $('file-size').textContent = megabytes(out.size);
    $('message').value = hermesPrompt(rec, steps, file.filename);
    $('copied').textContent = '';
    $('save').textContent = 'Save again';
    if (edits !== before) {
      outdated(); // something was changed while the file was being made
    } else {
      $('saved').hidden = false;
      $('saved').scrollIntoView({ block: 'start', behavior: 'smooth' });
      status(`Saved (${megabytes(out.size)})`);
    }
  } catch (err) {
    console.error(err);
    status(`Not saved: ${err?.message || err}. Try again.`);
  }
  $('save').disabled = false;
}

async function init() {
  const state = (await get(KEYS.state)) || { ids: [] };
  const params = new URLSearchParams(location.search);
  const id = params.get('id') || state.ids?.at(-1);
  rec = id ? await get(KEYS.rec(id)) : null;
  if (!rec) {
    $('empty').hidden = false;
    $('empty').textContent = 'There is no recording here. Click the Routine Recorder button in the toolbar and press Start to make one.';
    return;
  }
  if (!rec.endedAt) {
    $('empty').hidden = false;
    $('empty').textContent = 'This recording is still running. Click the Routine Recorder button in the toolbar and press Stop, then come back.';
    return;
  }
  steps = (await loadSteps(rec)).sort((a, b) => a.t - b.t || a.seq - b.seq);
  document.title = `${rec.title || defaultTitle(rec)} · recording`;
  $('title').value = rec.title || '';
  $('title').placeholder = `For example: ${defaultTitle(rec)}`;
  $('notes').value = rec.notes || '';
  for (const id2 of ['about', 'list', 'foot']) $(id2).hidden = false;
  const numberOf = new Map(liveSteps(steps).map((s, i) => [s.seq, i + 1]));
  $('steps').append(...steps.map((s) => row(s, numberOf)));
  refreshMeta();

  $('title').addEventListener('input', saveAbout);
  $('notes').addEventListener('input', saveAbout);
  $('save').addEventListener('click', save);
  $('show-file').addEventListener('click', () => chrome.downloads.show(savedId));
  $('copy').addEventListener('click', async () => {
    await navigator.clipboard.writeText($('message').value);
    $('copied').textContent = 'Copied.';
  });
  $('zoom-frame').addEventListener('click', () => $('zoom').close());
  $('delete').addEventListener('click', async () => {
    if (!confirm('Delete this recording and its pictures from this computer? A file you already saved stays where it is.')) return;
    await chrome.runtime.sendMessage({ type: 'ui:delete', id: rec.id });
    for (const id2 of ['about', 'list', 'foot', 'saved']) $(id2).hidden = true;
    $('save').disabled = true;
    $('meta').textContent = '';
    $('empty').hidden = false;
    $('empty').textContent = 'Recording deleted.';
  });
  if (params.has('save') && !$('save').disabled) {
    history.replaceState(null, '', `?id=${rec.id}`); // once only, not again if this page is reloaded
    await save();
  }
}

init();
