// Routine Recorder: page script.
//
// Runs in every frame of a tab while it is being recorded and reports what the
// person does: what they clicked, what they typed into which field, which keys
// they pressed. Each report describes the element in several ways (its label,
// role, nearby text and selectors) so that a later reader can find it again
// even if the page has changed.
//
// Typed characters are never logged one by one. Only the finished value of a
// field is reported, and never for passwords or other secret-looking fields.
(() => {
  try { globalThis.__routineRecorder?.teardown(); } catch { /* a copy left by an older load of the extension */ }

  const MAX_VALUE = 4000;
  const HEADINGS = 'h1, h2, h3, h4, h5, h6, legend, [role="heading"]';
  const ACTIONABLE = [
    'button', 'a[href]', 'input', 'select', 'textarea', 'summary', 'option', 'label',
    '[role="button"]', '[role="link"]', '[role="menuitem"]', '[role="menuitemcheckbox"]', '[role="menuitemradio"]',
    '[role="tab"]', '[role="option"]', '[role="checkbox"]', '[role="radio"]', '[role="switch"]', '[role="treeitem"]',
  ].join(', ');
  const SECRET_RE = /passw|pwd|secret|token|api.?key|cvv|cvc|card.?num|security.?code|ssn|otp|one.?time|\bpin\b/i;
  const SKIP_TEXT = /^(SCRIPT|STYLE|TEMPLATE|NOSCRIPT|SELECT|TEXTAREA|OPTION)$/;
  const CARET_KEYS = new Set(['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End', 'PageUp', 'PageDown', 'Backspace', 'Delete', 'Insert']);
  const LONE_KEYS = new Set(['Shift', 'Control', 'Alt', 'Meta', 'AltGraph', 'CapsLock', 'NumLock', 'ScrollLock', 'Dead', 'Process', 'Unidentified']);

  const frameKey = Math.random().toString(36).slice(2, 8);
  let counter = 0;
  let active = false;
  let forwarded = null; // a click the browser is about to repeat on a label's own control
  let lastAction = null; // the latest click or key step, so a tick-box result can be added to it
  let lastKey = null;
  let recent = []; // the last two clicks, in case they turn out to be a double-click
  // Pictures are asked for ahead of time, while the page still looks the way the person sees it:
  // when the pointer comes to rest on something clickable, and when typing pauses.
  let pre = null; // the latest picture asked for: { token, t, ok }. ok: nothing has changed on the page since
  let held = null; // the picture pinned to the click now in progress
  let lastSpoil = 0; // when the page last changed, as far as this script can tell
  let lastInput = 0; // when the person last typed or chose something
  let restTimer = null;
  let typeTimer = null;
  let watcher = null;
  const baseline = new WeakMap(); // field -> its value when the person arrived
  const typed = new WeakMap(); // field -> characters entered, for editors whose value cannot be read
  const secretEls = new WeakSet();
  const dirty = new Set(); // fields the person has typed in since their value was last reported

  // ---------- small helpers ----------

  const clip = (s, n) => {
    s = String(s ?? '').replace(/\s+/g, ' ').trim();
    return s.length > n ? `${s.slice(0, n - 1)}…` : s;
  };
  const up = (el) => el.parentElement || (el.getRootNode() instanceof ShadowRoot ? el.getRootNode().host : null);
  const deepTarget = (e) => {
    const t = e.composedPath ? e.composedPath()[0] : e.target;
    if (!t) return null;
    return t.nodeType === 1 ? t : t.nodeType === 3 ? t.parentElement : null;
  };
  function deepActive() {
    let a = document.activeElement;
    while (a && a.shadowRoot && a.shadowRoot.activeElement) a = a.shadowRoot.activeElement;
    return a;
  }
  const modifiers = (e) => [['Control', e.ctrlKey], ['Shift', e.shiftKey], ['Alt', e.altKey], ['Meta', e.metaKey]].filter((m) => m[1]).map((m) => m[0]);

  // Text a person could read inside a node, including inside web components.
  function visibleText(node, limit = 200) {
    const out = [];
    let size = 0;
    const walk = (n) => {
      for (const child of n.childNodes) {
        if (size > limit) return;
        if (child.nodeType === 3) {
          const t = child.data.trim();
          if (t) { out.push(t); size += t.length + 1; }
        } else if (child.nodeType === 1) {
          if (SKIP_TEXT.test(child.tagName)) continue;
          if (child.checkVisibility && !child.checkVisibility()) continue;
          if (child.shadowRoot) walk(child.shadowRoot);
          walk(child);
        }
      }
    };
    walk(node.shadowRoot || node);
    if (node.shadowRoot) walk(node);
    return clip(out.join(' '), limit);
  }

  function isSecret(el) {
    if (!el || el.nodeType !== 1) return false;
    if (secretEls.has(el)) return true;
    if (el.tagName === 'INPUT' && el.type === 'password') return true;
    if (/password|one-time-code|cc-number|cc-csc|cc-exp/.test((el.getAttribute('autocomplete') || '').toLowerCase())) return true;
    return SECRET_RE.test([el.getAttribute('name'), el.id, el.getAttribute('aria-label'), el.getAttribute('placeholder')].filter(Boolean).join(' '));
  }

  // What sort of value a field holds, or null if it is not something you fill in.
  function editableKind(el) {
    if (!el || el.nodeType !== 1) return null;
    if (el.isContentEditable) return 'rich';
    const tag = el.tagName;
    if (tag === 'TEXTAREA') return 'multiline';
    if (tag === 'SELECT') return 'select';
    if (tag !== 'INPUT') return null;
    const t = (el.type || 'text').toLowerCase();
    if (t === 'checkbox' || t === 'radio') return 'toggle';
    if (['button', 'submit', 'reset', 'image', 'hidden'].includes(t)) return null;
    if (t === 'file') return 'file';
    if (t === 'range' || t === 'color') return 'picker';
    return 'text';
  }
  const isTyping = (kind) => kind === 'text' || kind === 'multiline' || kind === 'rich';

  // The whole editable box, when the event landed on something inside rich text.
  function fieldOf(el) {
    if (!el || !el.isContentEditable) return el;
    let n = el;
    while (n.parentElement && n.parentElement.isContentEditable) n = n.parentElement;
    return n;
  }

  function valueOf(el, kind) {
    if (kind === 'rich') return el.innerText;
    if (kind === 'select') return el.multiple ? [...el.selectedOptions].map((o) => o.value).join(', ') : el.value;
    if (kind === 'file') return [...(el.files || [])].map((f) => f.name).join(', ');
    return el.value;
  }

  // ---------- describing an element ----------

  // The role the browser itself gives an element, where that is certain. Left empty otherwise:
  // an editable <div>, a date box and a file picker have no role a selector can rely on.
  const INPUT_ROLES = {
    button: 'button', submit: 'button', reset: 'button', image: 'button', checkbox: 'checkbox', radio: 'radio',
    range: 'slider', number: 'spinbutton', search: 'searchbox', text: 'textbox', email: 'textbox', tel: 'textbox', url: 'textbox', password: 'textbox',
  };
  function roleOf(el) {
    const explicit = el.getAttribute('role');
    if (explicit) return explicit.trim().split(/\s+/)[0];
    const tag = el.tagName;
    if (tag === 'BUTTON') return 'button';
    if (tag === 'A' && el.hasAttribute('href')) return 'link';
    if (tag === 'INPUT') return el.list ? 'combobox' : INPUT_ROLES[el.type] || '';
    if (tag === 'SELECT') return el.multiple || el.size > 1 ? 'listbox' : 'combobox';
    if (tag === 'TEXTAREA') return 'textbox';
    if (tag === 'OPTION') return 'option';
    if (tag === 'IMG') return 'img';
    if (/^H[1-6]$/.test(tag)) return 'heading';
    return '';
  }

  const ROLE_WORDS = {
    button: 'button', link: 'link', checkbox: 'checkbox', radio: 'radio button', switch: 'switch', tab: 'tab',
    menuitem: 'menu item', menuitemcheckbox: 'menu item', menuitemradio: 'menu item', option: 'option', combobox: 'dropdown',
    listbox: 'list', textbox: 'text box', searchbox: 'search box', slider: 'slider', treeitem: 'tree item', row: 'row',
    gridcell: 'cell', img: 'image', heading: 'heading',
  };
  const TAG_WORDS = { A: 'link', IMG: 'image', TD: 'table cell', TH: 'table cell', TR: 'table row', LI: 'list item', LABEL: 'label', SUMMARY: 'expander' };
  function whatOf(el, role) {
    const tag = el.tagName;
    if (el.isContentEditable) return 'rich text box';
    if (tag === 'INPUT') {
      const t = el.type;
      if (t === 'checkbox') return 'checkbox';
      if (t === 'radio') return 'radio button';
      if (['button', 'submit', 'reset', 'image'].includes(t)) return 'button';
      if (t === 'file') return 'file picker';
      if (t === 'password') return 'password box';
      if (['date', 'time', 'datetime-local', 'month', 'week'].includes(t)) return 'date box';
      if (t === 'range') return 'slider';
      if (t === 'number') return 'number box';
      if (t === 'search') return 'search box';
      return 'text box';
    }
    if (tag === 'TEXTAREA') return 'text area';
    if (tag === 'SELECT') return 'dropdown';
    if (tag === 'LABEL') return 'label';
    return ROLE_WORDS[role] || TAG_WORDS[tag] || `${tag.toLowerCase()} element`;
  }

  function labelText(el) {
    const lab = (el.labels && el.labels[0]) || (el.closest && el.closest('label'));
    if (!lab) return '';
    // A label that wraps its control would otherwise include the control's own text.
    const copy = lab.cloneNode(true);
    copy.querySelectorAll('input, select, textarea, [contenteditable]').forEach((n) => n.remove());
    return clip(copy.textContent, 100);
  }

  // Best-effort name: what a person would call this element, and where that name came from.
  function naming(el) {
    const aria = el.getAttribute('aria-label');
    if (aria && aria.trim()) return [clip(aria, 100), 'aria-label'];
    const by = el.getAttribute('aria-labelledby');
    if (by) {
      const root = el.getRootNode();
      const t = by.split(/\s+/).map((id) => (root.getElementById ? root.getElementById(id)?.textContent : '') || '').join(' ');
      if (t.trim()) return [clip(t, 100), 'labelledby'];
    }
    const tag = el.tagName;
    const fillable = tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA' || el.isContentEditable;
    if (fillable) {
      if (tag === 'INPUT' && ['button', 'submit', 'reset'].includes(el.type)) return [clip(el.value || el.type, 100), 'value'];
      const lab = labelText(el);
      if (lab) return [lab, 'label'];
      const cell = el.closest('td, th');
      if (cell) {
        const head = cell.closest('table')?.querySelector('thead tr, tr');
        const th = head?.children[cell.cellIndex];
        if (th && th !== cell && th.textContent.trim()) return [clip(th.textContent, 100), 'column heading'];
      }
      for (const attr of ['placeholder', 'title', 'data-placeholder']) {
        const v = el.getAttribute(attr);
        if (v && v.trim()) return [clip(v, 100), attr];
      }
      const prev = el.previousElementSibling;
      if (prev && !prev.matches('input, select, textarea, button') && prev.textContent.trim()) return [clip(prev.textContent, 100), 'text beside it'];
      return [clip(el.getAttribute('name') || '', 100), 'name attribute'];
    }
    if (tag === 'IMG') return [clip(el.alt || el.title || '', 100), 'alt'];
    const text = visibleText(el, 100);
    if (text) return [text, 'text'];
    const title = el.getAttribute('title');
    if (title) return [clip(title, 100), 'title'];
    const pic = el.querySelector('img[alt], svg[aria-label], [aria-label]');
    if (pic) return [clip(pic.getAttribute('alt') || pic.getAttribute('aria-label') || '', 100), 'icon'];
    return [clip(el.value || '', 100), 'value'];
  }
  const nameOf = (el) => naming(el)[0];

  // The nearest heading above the element: which part of the page it belongs to.
  function sectionOf(el) {
    let ref = el;
    for (let i = 0; i < 40; i++) {
      const parent = ref.parentNode;
      if (!parent) break;
      if (parent.querySelectorAll) {
        let best = null;
        for (const h of parent.querySelectorAll(HEADINGS)) {
          if (h === ref || h.contains(ref)) continue;
          const pos = h.compareDocumentPosition(ref);
          if (!(pos & Node.DOCUMENT_POSITION_DISCONNECTED) && pos & Node.DOCUMENT_POSITION_FOLLOWING) best = h;
        }
        const t = best && clip(best.textContent, 80);
        if (t) return t;
      }
      ref = parent instanceof ShadowRoot ? parent.host : parent;
      if (!ref || ref.nodeType !== 1) break;
    }
    return '';
  }

  // The row or card around the element, so "Delete" can be read next to the thing it deletes.
  function nearOf(el) {
    const own = visibleText(el, 300);
    let ref = el;
    for (let i = 0; i < 6; i++) {
      const anc = up(ref);
      if (!anc || anc === document.body || anc === document.documentElement) return '';
      const fields = anc.querySelectorAll('input, select, textarea');
      if (fields.length > 8) return '';
      const bits = [visibleText(anc, 300)];
      for (const f of fields) {
        if (f === el || ['hidden', 'password', 'checkbox', 'radio', 'file'].includes(f.type) || isSecret(f)) continue;
        const v = f.tagName === 'SELECT' ? f.selectedOptions[0]?.textContent : f.value;
        if (v && v.trim()) bits.push(clip(v, 60));
      }
      const all = bits.filter(Boolean).join(' | ');
      if (all.length > 260) return '';
      if (all.replace(own, '').replace(/[\s|]/g, '').length >= 2) return all;
      ref = anc;
    }
    return '';
  }

  // ---------- selectors ----------

  // Ids that look generated change between visits, so they make poor anchors.
  const stableId = (id) => !!id && id.length <= 64 && !/^[\d:]/.test(id) && !/\d{5,}/.test(id) && !/[0-9a-f]{12,}/i.test(id) && !/^(ember|radix-|headlessui-|mui-|react-select)/i.test(id);
  function uniqueIn(root, sel, el) {
    try {
      const found = root.querySelectorAll(sel);
      return found.length === 1 && found[0] === el;
    } catch {
      return false;
    }
  }

  // A CSS selector for the element within its own document or shadow root.
  function localSelector(el) {
    const root = el.getRootNode();
    const tag = CSS.escape(el.tagName.toLowerCase());
    if (stableId(el.id)) {
      const s = `#${CSS.escape(el.id)}`;
      if (uniqueIn(root, s, el)) return { sel: s, unique: true };
    }
    for (const attr of ['data-testid', 'data-test', 'data-cy', 'data-qa', 'name', 'aria-label', 'placeholder', 'title', 'alt']) {
      const v = el.getAttribute(attr);
      if (!v || v.length > 80) continue;
      const s = `${tag}[${attr}="${v.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"]`;
      if (uniqueIn(root, s, el)) return { sel: s, unique: true };
    }
    if (tag.includes('-') && uniqueIn(root, tag, el)) return { sel: tag, unique: true };
    const parts = [];
    for (let node = el; node && node.nodeType === 1; node = node.parentElement) {
      if (node !== el && stableId(node.id) && uniqueIn(root, `#${CSS.escape(node.id)}`, node)) {
        parts.unshift(`#${CSS.escape(node.id)}`);
        break;
      }
      const t = CSS.escape(node.tagName.toLowerCase());
      const same = node.parentNode ? [...node.parentNode.children].filter((c) => c.tagName === node.tagName) : [node];
      parts.unshift(same.length > 1 ? `${t}:nth-of-type(${same.indexOf(node) + 1})` : t);
    }
    const path = parts.join(' > ');
    return { sel: path, unique: uniqueIn(root, path, el) };
  }

  function xpathOf(el) {
    if (el.getRootNode() !== document) return '';
    const parts = [];
    for (let n = el; n && n.nodeType === 1; n = n.parentElement) {
      if (n.namespaceURI !== 'http://www.w3.org/1999/xhtml') return '';
      if (stableId(n.id) && !n.id.includes('"') && document.querySelectorAll(`#${CSS.escape(n.id)}`).length === 1) {
        return [`//*[@id="${n.id}"]`, ...parts].join('/');
      }
      const tag = n.tagName.toLowerCase();
      const same = n.parentElement ? [...n.parentElement.children].filter((c) => c.tagName === n.tagName) : [n];
      parts.unshift(same.length > 1 ? `${tag}[${same.indexOf(n) + 1}]` : tag);
    }
    return `/${parts.join('/')}`;
  }

  // Elements that can carry each role, for checking that a role and name pick out one element.
  const ROLE_SELECTORS = {
    button: 'button, input[type="button"], input[type="submit"], input[type="reset"], input[type="image"], [role="button"]',
    link: 'a[href], [role="link"]',
    checkbox: 'input[type="checkbox"], [role="checkbox"]',
    radio: 'input[type="radio"], [role="radio"]',
    switch: '[role="switch"]',
    tab: '[role="tab"]',
    menuitem: '[role="menuitem"]',
    option: '[role="option"]',
    textbox: 'input, textarea, [role="textbox"]',
    searchbox: 'input[type="search"], [role="searchbox"]',
    spinbutton: 'input[type="number"], [role="spinbutton"]',
    combobox: 'select, input[list], [role="combobox"]',
    slider: 'input[type="range"], [role="slider"]',
  };
  // Name sources that the browser also uses for an element's accessible name.
  const SPOKEN = new Set(['aria-label', 'labelledby', 'label', 'placeholder', 'title', 'text', 'value', 'alt']);
  function onlyOneNamed(el, role, name) {
    if (el.getRootNode() !== document) return false;
    const all = document.querySelectorAll(ROLE_SELECTORS[role]);
    if (all.length > 400) return false;
    let hits = 0;
    for (const c of all) {
      if (c === el) hits++;
      else if (roleOf(c) === role && nameOf(c) === name) return false;
    }
    return hits === 1;
  }

  function selectorsOf(el, name, role, nameFrom) {
    // One CSS selector per shadow root on the way down to the element.
    const css = [];
    let unique = true;
    for (let n = el; n; ) {
      const s = localSelector(n);
      css.unshift(s.sel);
      unique = unique && s.unique;
      const root = n.getRootNode();
      n = root instanceof ShadowRoot ? root.host : null;
    }
    const out = { css, cssIsUnique: unique };
    const xp = xpathOf(el);
    if (xp) out.xpath = xp;
    if (name && role && ROLE_SELECTORS[role] && SPOKEN.has(nameFrom) && !/[\[\]…]/.test(name) && onlyOneNamed(el, role, name)) out.aria = { role, name };
    return out;
  }

  // ---------- geometry ----------

  // Where the element is in the tab's visible area, even from inside an iframe.
  function boxOf(el) {
    const r = el.getBoundingClientRect();
    let x = r.left;
    let y = r.top;
    try {
      for (let w = window; w !== w.top; w = w.parent) {
        const fe = w.frameElement;
        if (!fe) return null; // a frame from another site: its position is not readable from inside
        const fr = fe.getBoundingClientRect();
        x += fr.left + fe.clientLeft;
        y += fr.top + fe.clientTop;
      }
    } catch {
      return null;
    }
    return { x: Math.round(x), y: Math.round(y), width: Math.round(r.width), height: Math.round(r.height) };
  }
  function topViewport() {
    try {
      return { w: window.top.innerWidth, h: window.top.innerHeight };
    } catch {
      return null;
    }
  }
  function framePath() {
    const path = [];
    for (let w = window; w !== w.parent; w = w.parent) {
      let idx = -1;
      for (let i = 0; i < w.parent.frames.length; i++) if (w.parent.frames[i] === w) { idx = i; break; }
      path.unshift(idx);
    }
    return path;
  }

  function describe(el, brief = false) {
    const role = roleOf(el);
    const d = { what: whatOf(el, role), tag: el.tagName.toLowerCase() };
    if (role) d.role = role;
    const [name, nameFrom] = naming(el);
    if (name) {
      d.name = name;
      d.nameFrom = nameFrom;
    }
    if (el.tagName === 'INPUT') d.inputType = el.type || 'text';
    for (const [key, attr] of [['id', 'id'], ['nameAttr', 'name'], ['placeholder', 'placeholder'], ['href', 'href']]) {
      const v = el.getAttribute(attr);
      if (v) d[key] = clip(v, 200);
    }
    if (brief) return d;
    const text = visibleText(el, 160);
    if (text && text !== name) d.text = text;
    const section = sectionOf(el);
    if (section) d.section = section;
    const near = nearOf(el);
    if (near && near !== name) d.near = near;
    const state = {};
    for (const a of ['aria-expanded', 'aria-selected', 'aria-pressed', 'aria-checked']) {
      const v = el.getAttribute(a);
      if (v != null) state[a.slice(5)] = v;
    }
    if (el.disabled) state.disabled = true;
    if (Object.keys(state).length) d.state = state;
    d.selectors = selectorsOf(el, name, role, nameFrom);
    const box = boxOf(el);
    if (box) d.box = box;
    return d;
  }

  // ---------- reporting ----------

  function send(msg) {
    try {
      chrome.runtime.sendMessage(msg, (res) => {
        if (chrome.runtime.lastError) return;
        if (res && res.recording === false) deactivate(); // recording ended while this page was open
      });
    } catch {
      deactivate(); // the extension was reloaded or removed
    }
  }

  function base(type, el) {
    const step = {
      cid: `${frameKey}-${++counter}`,
      type,
      t: Date.now(),
      url: location.href,
      title: document.title,
      frame: framePath(),
      scroll: { x: Math.round(window.scrollX), y: Math.round(window.scrollY) },
    };
    const vp = topViewport();
    if (vp) step.vp = vp;
    if (el) step.target = describe(el);
    const token = pictureFor();
    if (token) step.pre = token;
    return step;
  }

  function askPicture() {
    pre = { token: `${frameKey}-p${++counter}`, t: Date.now(), ok: true };
    send({ type: 'preshot', token: pre.token, t: pre.t });
    return pre;
  }
  // Anything that may have changed what is on screen makes the last picture out of date.
  const spoil = () => {
    lastSpoil = Date.now();
    if (pre) pre.ok = false;
  };
  const current = (maxAge) => (pre && pre.ok && Date.now() - pre.t < maxAge ? pre : null);
  // The picture for a step: the one pinned when the mouse button went down, else one that is still current.
  function pictureFor() {
    if (held && Date.now() - held.at < 3000) return held.token;
    return current(4000)?.token || null;
  }
  function clickable(start) {
    const el = actionable(start);
    return el.matches(ACTIONABLE) || el.isContentEditable === true || getComputedStyle(el).cursor === 'pointer';
  }

  function pointOf(e, el) {
    const r = el.getBoundingClientRect();
    const fromKeyboard = e.detail === 0 && e.clientX === 0 && e.clientY === 0;
    const p = {
      offsetX: Math.round(fromKeyboard ? r.width / 2 : e.clientX - r.left),
      offsetY: Math.round(fromKeyboard ? r.height / 2 : e.clientY - r.top),
      button: ['left', 'middle', 'right'][e.button] || 'left',
    };
    const mods = modifiers(e);
    if (mods.length) p.modifiers = mods;
    const box = boxOf(el);
    if (box) { p.x = box.x + p.offsetX; p.y = box.y + p.offsetY; }
    return p;
  }

  const cut = (key, value) => {
    const v = String(value);
    return v.length > MAX_VALUE ? { [key]: v.slice(0, MAX_VALUE), [`${key}Truncated`]: true } : { [key]: v };
  };

  // Report a field's finished value, once, if the person changed it.
  function emitChange(el) {
    const kind = editableKind(el);
    if (!kind || kind === 'toggle') return;
    const secret = isSecret(el);
    const after = valueOf(el, kind);
    const before = baseline.get(el);
    const keys = typed.get(el) || '';
    typed.delete(el);
    baseline.set(el, after);
    if (before === after) {
      // Some editors keep their text where it cannot be read; report what was typed instead.
      if (!secret && keys && isTyping(kind)) {
        const step = base('type', el);
        step.input = { kind, ...cut('typed', keys) };
        send({ type: 'step', step });
      }
      return;
    }
    const step = base('change', el);
    const input = { kind };
    if (secret) input.redacted = true;
    else {
      if (before !== undefined) Object.assign(input, cut('before', before));
      Object.assign(input, cut('after', after));
      if (kind === 'select') {
        input.label = [...el.selectedOptions].map((o) => clip(o.textContent, 80)).join(', ');
        const was = before === undefined ? null : [...el.options].find((o) => o.value === before);
        if (was) input.beforeLabel = clip(was.textContent, 80);
      }
    }
    step.input = input;
    send({ type: 'step', step });
  }
  function flush(el) {
    if (!el || !dirty.has(el)) return;
    dirty.delete(el);
    emitChange(el);
  }
  function flushAll() {
    for (const el of [...dirty]) flush(el);
  }

  // ---------- event handlers ----------

  function onPointerMove(e) {
    if (!active || e.buttons || e.pointerType === 'touch') return;
    clearTimeout(restTimer);
    const target = deepTarget(e);
    restTimer = setTimeout(() => {
      // The pointer has come to rest on something clickable: a click is probably next.
      if (!active || !target || !target.isConnected || current(1200) || !clickable(target)) return;
      askPicture();
    }, 120);
  }

  function onPointerDown(e) {
    if (!active || !e.isTrusted) return;
    clearTimeout(restTimer);
    // Pin a picture to this click before the page reacts to it. A current one is better
    // than a new one, which may not be taken until the click has landed.
    const p = current(3000) || askPicture();
    held = { token: p.token, at: Date.now() };
  }

  // The action has been reported: the page is about to change, so the picture is used up.
  function used() {
    held = null;
    spoil();
  }

  // The thing a click was really aimed at: the button, not the icon inside it.
  function actionable(start) {
    let pointerTop = null;
    for (let n = start, hops = 0; n && n.nodeType === 1 && hops < 10; n = up(n), hops++) {
      if (n.matches(ACTIONABLE)) return n;
      if (n.isContentEditable) return fieldOf(n);
      if (n === document.body || n === document.documentElement) break;
      if (getComputedStyle(n).cursor === 'pointer') pointerTop = n;
      else if (pointerTop) break;
    }
    return pointerTop || start;
  }

  function onClick(e) {
    if (!active || !e.isTrusted) return;
    const raw = deepTarget(e);
    if (!raw) return;
    const now = Date.now();
    if (forwarded && forwarded.el === raw && now - forwarded.t < 500) {
      forwarded = null; // the browser repeating a label click on its checkbox
      return;
    }
    // Enter or Space on a button also fires a click; the key press is already recorded.
    if (e.detail === 0 && lastKey && (lastKey.key === 'Enter' || lastKey.key === ' ') && now - lastKey.t < 1500) return;
    const el = actionable(raw);
    const control = el.tagName === 'LABEL' && el.control && el.control !== raw && !el.control.contains(raw) ? el.control : null;
    if (control) forwarded = { el: control, t: now };
    const step = base('click', el);
    step.click = pointOf(e, el);
    if (control) step.forControl = describe(control, true);
    if (raw !== el) step.inner = { tag: raw.tagName.toLowerCase(), text: visibleText(raw, 60) };
    recent.push({ cid: step.cid, el, t: step.t });
    if (recent.length > 2) recent.shift();
    lastAction = { cid: step.cid, el, control, t: step.t };
    send({ type: 'step', step });
    used();
  }

  function onDblClick(e) {
    if (!active || !e.isTrusted) return;
    const raw = deepTarget(e);
    if (!raw) return;
    const el = actionable(raw);
    const step = base('dblclick', el);
    step.click = pointOf(e, el);
    // The two single clicks that made up this double-click are folded into it.
    step.replaces = recent.filter((r) => r.el === el && step.t - r.t < 1000).map((r) => r.cid);
    recent = [];
    lastAction = { cid: step.cid, el, control: null, t: step.t };
    send({ type: 'step', step });
    used();
  }

  function onContextMenu(e) {
    if (!active || !e.isTrusted) return;
    const raw = deepTarget(e);
    if (!raw) return;
    const el = actionable(raw);
    const step = base('rightclick', el);
    step.click = pointOf(e, el);
    step.click.button = 'right';
    lastAction = { cid: step.cid, el, control: null, t: step.t };
    send({ type: 'step', step });
    used();
  }

  // Which key presses are actions worth recording, as opposed to ordinary typing.
  function shouldRecordKey(e, kind) {
    const k = e.key;
    if (LONE_KEYS.has(k)) return false;
    if (!isTyping(kind)) return true; // focus is on a button, a dropdown or the page itself
    const mod = e.ctrlKey || e.metaKey || e.altKey;
    if (k.length === 1) {
      if (!mod) return false; // ordinary typing: the finished value is recorded instead
      if (e.ctrlKey && e.altKey) return false; // AltGr characters
      if ((e.ctrlKey || e.metaKey) && !e.altKey && /^[acvxyz]$/i.test(k)) return false; // select all, copy, paste, cut, undo, redo
      return true; // an app shortcut such as Ctrl+S
    }
    if (CARET_KEYS.has(k)) {
      // Moving the caret is typing. Up/Down in a one-line box usually walks a suggestion list.
      return kind === 'text' && !mod && !e.shiftKey && (k === 'ArrowUp' || k === 'ArrowDown' || k === 'PageUp' || k === 'PageDown');
    }
    if (k === 'Enter') return kind === 'text' || e.ctrlKey || e.metaKey; // in a text area Enter is just a new line
    return true; // Tab, Escape, function keys
  }

  function onKeyDown(e) {
    if (!active || !e.isTrusted || e.repeat) return;
    const focus = deepActive();
    const el = focus && focus !== document.body && focus !== document.documentElement ? fieldOf(focus) : null;
    if (!shouldRecordKey(e, el ? editableKind(el) : null)) return;
    if (el) flush(el); // what was typed so far comes before the key that acts on it
    const step = base('key', el);
    step.key = e.key === ' ' ? 'Space' : e.key;
    step.code = e.code;
    const mods = modifiers(e);
    if (mods.length) step.modifiers = mods;
    lastKey = { key: e.key, t: step.t };
    lastAction = { cid: step.cid, el: focus, control: null, t: step.t };
    send({ type: 'step', step });
    used();
  }

  function onFocusIn(e) {
    if (!active) return;
    const el = fieldOf(deepTarget(e));
    const kind = editableKind(el);
    if (!kind || kind === 'toggle') return;
    if (isSecret(el)) secretEls.add(el);
    if (!dirty.has(el)) baseline.set(el, valueOf(el, kind));
  }

  function onInput(e) {
    if (!active || !e.isTrusted) return;
    const el = fieldOf(deepTarget(e));
    const kind = editableKind(el);
    if (!kind) return;
    if (kind === 'toggle') {
      // Add the outcome to the click or key press that caused it.
      const hit = lastAction && Date.now() - lastAction.t < 1500 && (lastAction.el === el || lastAction.control === el);
      if (hit) send({ type: 'patch', cid: lastAction.cid, patch: { result: { checked: el.checked } } });
      else {
        const step = base('change', el);
        step.input = { kind, after: el.checked };
        send({ type: 'step', step });
      }
      return;
    }
    const secret = isSecret(el);
    if (secret) secretEls.add(el);
    if (!baseline.has(el)) baseline.set(el, undefined);
    dirty.add(el);
    spoil();
    lastInput = Date.now();
    clearTimeout(typeTimer);
    typeTimer = setTimeout(() => {
      if (active && !current(1200)) askPicture(); // shows what was typed, before the next key or click acts on it
    }, 350);
    if (!secret && isTyping(kind) && typeof e.data === 'string' && /^insert/.test(e.inputType || '')) {
      const soFar = typed.get(el) || '';
      if (soFar.length < MAX_VALUE) typed.set(el, soFar + e.data);
    }
    if (kind === 'select' || kind === 'file') flush(el); // these are finished as soon as they change
  }

  function onChange(e) {
    if (!active || !e.isTrusted) return;
    const el = deepTarget(e);
    const kind = editableKind(el);
    if (!kind || kind === 'toggle') return;
    dirty.add(el);
    flush(el);
  }

  function onFocusOut(e) {
    if (active) flush(fieldOf(deepTarget(e)));
  }

  // ---------- start and stop ----------

  const listeners = [
    ['pointermove', onPointerMove], ['pointerdown', onPointerDown], ['click', onClick], ['dblclick', onDblClick], ['contextmenu', onContextMenu],
    ['scroll', spoil],
    ['keydown', onKeyDown], ['focusin', onFocusIn], ['input', onInput], ['change', onChange],
    ['focusout', onFocusOut], ['pagehide', flushAll],
  ];
  function activate() {
    if (active) return;
    active = true;
    for (const [name, fn] of listeners) window.addEventListener(name, fn, true);
    watcher = new MutationObserver(spoil);
    watcher.observe(document, { subtree: true, childList: true, attributes: true, characterData: true });
    const focus = deepActive();
    if (focus) onFocusIn({ composedPath: () => [focus] });
  }
  function deactivate() {
    if (!active) return;
    active = false;
    for (const [name, fn] of listeners) window.removeEventListener(name, fn, true);
    watcher?.disconnect();
    clearTimeout(restTimer);
    clearTimeout(typeTimer);
    pre = null;
    held = null;
  }

  function onMessage(msg, _sender, reply) {
    if (msg?.type === 'start') activate();
    else if (msg?.type === 'pictured') {
      // A picture was just taken. It stands as the current one unless the page changed
      // around the moment it was taken, in which case it may not show that change.
      if (active && typeof msg.t === 'number' && lastSpoil < msg.t - 120) pre = { token: msg.token, t: msg.t, ok: true };
    } else if (msg?.type === 'busy?') {
      reply({ typing: active && Date.now() - lastInput < 450 });
      return;
    } else if (msg?.type === 'flush') flushAll();
    else if (msg?.type === 'stop') { flushAll(); deactivate(); }
    else return;
    reply({ ok: true });
  }

  // Ask whether this tab is being recorded. Nothing is observed until the answer is yes.
  function hello() {
    try {
      chrome.runtime.sendMessage({ type: 'hello', vp: topViewport() }, (res) => {
        if (chrome.runtime.lastError) return;
        if (res?.recording) activate();
        else deactivate();
      });
    } catch { /* extension gone */ }
  }
  const onPageShow = (e) => { if (e.persisted) hello(); };

  chrome.runtime.onMessage.addListener(onMessage);
  window.addEventListener('pageshow', onPageShow);
  globalThis.__routineRecorder = {
    teardown() {
      deactivate();
      window.removeEventListener('pageshow', onPageShow);
      try { chrome.runtime.onMessage.removeListener(onMessage); } catch { /* extension gone */ }
    },
  };
  hello();
})();
