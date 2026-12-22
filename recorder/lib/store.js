// Where recordings are kept: this extension's own storage on this computer.
// Nothing here is sent anywhere. A recording only leaves the computer when the
// person saves the file and sends it themselves.
export const KEYS = {
  state: 'state', // { activeId, ids: [oldest ... newest] }
  rec: (id) => `rec:${id}`,
  step: (id, n) => `step:${id}:${n}`,
  shot: (id, n) => `shot:${id}:${n}`,
};

export const get = async (key) => (await chrome.storage.local.get(key))[key];
export const set = (key, value) => chrome.storage.local.set({ [key]: value });
export const remove = (keys) => chrome.storage.local.remove(keys);

export async function loadSteps(rec) {
  const keys = [];
  for (let n = 1; n < rec.nextSeq; n++) keys.push(KEYS.step(rec.id, n));
  const found = await chrome.storage.local.get(keys);
  return keys.map((k) => found[k]).filter(Boolean);
}

export const loadShot = (recId, n) => (n == null ? null : get(KEYS.shot(recId, n)));

export async function removeRecording(id) {
  const rec = await get(KEYS.rec(id));
  const keys = [KEYS.rec(id)];
  if (rec) {
    for (let n = 1; n < rec.nextSeq; n++) keys.push(KEYS.step(id, n));
    for (let n = 1; n < rec.nextShot; n++) keys.push(KEYS.shot(id, n));
  }
  await remove(keys);
}
