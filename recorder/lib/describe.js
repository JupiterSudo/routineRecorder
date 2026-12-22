// Turns a recorded step into a plain sentence, and times into readable text.

export const shorten = (text, max = 80) => {
  const s = String(text ?? '').replace(/\s+/g, ' ').trim();
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
};
const quote = (text, max) => `"${shorten(text, max)}"`;

// "00:03.2": how far into the recording something happened.
export function clock(ms) {
  const tenths = Math.max(0, Math.round(ms / 100));
  const minutes = Math.floor(tenths / 600);
  const seconds = Math.floor((tenths % 600) / 10);
  return `${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}.${tenths % 10}`;
}

// "3.2 s" or "1 min 4 s": how long something took.
export function span(ms) {
  if (ms < 60_000) return `${Math.max(0, Math.round(ms / 100) / 10)} s`;
  const total = Math.round(ms / 1000);
  const minutes = Math.floor(total / 60);
  const seconds = total % 60;
  return seconds ? `${minutes} min ${seconds} s` : `${minutes} min`;
}

function thing(target) {
  if (!target) return 'the page';
  const what = target.what || 'element';
  if (target.name) return `the ${quote(target.name, 60)} ${what}`;
  if (target.text) return `the ${what} ${quote(target.text, 60)}`;
  return `an unlabelled ${what}`;
}

const keyName = (step) => [...(step.modifiers || []).map((m) => (m === 'Control' ? 'Ctrl' : m)), step.key].join('+');

function clicked(step, verb) {
  const t = step.target;
  const held = step.click?.modifiers?.length ? ` while holding ${step.click.modifiers.map((m) => (m === 'Control' ? 'Ctrl' : m)).join('+')}` : '';
  const checked = step.result?.checked;
  if (verb === 'Clicked' && typeof checked === 'boolean') {
    const control = step.forControl || t;
    const isRadio = control?.inputType === 'radio' || control?.role === 'radio';
    const act = isRadio ? 'Selected' : checked ? 'Ticked' : 'Unticked';
    const what = isRadio ? 'radio button' : control?.what === 'switch' ? 'switch' : 'checkbox';
    const name = control?.name || t?.name;
    return name ? `${act} the ${quote(name, 60)} ${what}${held}` : `${act} an unlabelled ${what}${held}`;
  }
  return `${verb} ${thing(t)}${held}`;
}

function changed(step) {
  const input = step.input || {};
  const t = thing(step.target);
  if (input.redacted) return `Entered a hidden value in ${t} (not recorded)`;
  const before = input.before;
  const was = before !== undefined && before !== '' && before !== input.after ? ` (it said ${quote(before, 50)})` : '';
  switch (input.kind) {
    case 'select':
      return `Chose ${quote(input.label || input.after, 60)} in ${t}${before !== undefined && before !== input.after ? ` (it was ${quote(input.beforeLabel || before, 40)})` : ''}`;
    case 'file':
      return input.after ? `Picked the file ${quote(input.after, 80)} in ${t}` : `Cleared the file in ${t}`;
    case 'picker':
      return `Set ${t} to ${quote(input.after, 40)}`;
    case 'toggle':
      return `${input.after ? 'Ticked' : 'Unticked'} ${t}`;
    default:
      if (input.after === '') return `Cleared ${t}${was}`;
      return `Typed ${quote(input.after, 80)} into ${t}${was}`;
  }
}

function navigated(step, numberOf) {
  const url = step.url || '';
  if (step.inPage) return `The address changed to ${url} (same page, no reload)`;
  switch (step.cause) {
    case 'address-bar':
      return `Went to ${url} (typed or pasted the address)`;
    case 'bookmark':
      return `Opened ${url} from a bookmark or the browser`;
    case 'start-page':
      return `Opened the start page ${url}`;
    case 'reload':
      return `Reloaded the page ${url}`;
    case 'back-forward':
      return `Went back or forward to ${url}`;
    case 'step': {
      const n = numberOf?.get(step.causedBy);
      return `The page changed to ${url}${n ? ` (because of step ${n})` : ''}`;
    }
    default:
      return `The page moved to ${url} on its own`;
  }
}

// numberOf: Map from a step's recorded id to its number in the finished list.
export function describe(step, numberOf) {
  switch (step.type) {
    case 'start':
      return `Started recording on ${step.title ? `${quote(step.title, 80)} ` : ''}(${step.url || 'a blank page'})`;
    case 'click':
      return clicked(step, 'Clicked');
    case 'dblclick':
      return clicked(step, 'Double-clicked');
    case 'rightclick':
      return clicked(step, 'Right-clicked');
    case 'change':
      return changed(step);
    case 'type':
      return `Typed ${quote(step.input?.typed, 80)} in ${thing(step.target)}`;
    case 'key':
      return `Pressed ${keyName(step)}${step.target ? ` in ${thing(step.target)}` : ''}`;
    case 'navigate':
      return navigated(step, numberOf);
    case 'note':
      return `Note: ${shorten(step.text, 400)}`;
    case 'tab-opened':
      return `A new tab opened${step.url ? ` (${step.url})` : ''}`;
    case 'switch-tab':
      return `${step.back ? 'Came back to' : 'Switched to'} ${step.title ? `the tab ${quote(step.title, 60)}` : step.back ? 'the recorded tab' : 'another tab'}`;
    case 'away':
      return 'Went to another tab, which is not being recorded';
    case 'tab-closed':
      return 'Closed the tab';
    case 'download':
      return `A download started: ${shorten(step.file || step.url || 'a file', 120)}`;
    default:
      return step.type;
  }
}

// Where on the page it happened, for a line under the sentence.
export function whereabouts(step) {
  const bits = [];
  if (step.target?.section) bits.push(`under the heading "${shorten(step.target.section, 60)}"`);
  if (step.target?.near) bits.push(`next to "${shorten(step.target.near, 90)}"`);
  if (step.inFrame) bits.push('inside an embedded frame');
  return bits.join(', ');
}
