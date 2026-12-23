// The small window behind the toolbar button: Start, Stop, and a note box.
const $ = (id) => document.getElementById(id);
const ask = (msg) => chrome.runtime.sendMessage(msg);

// "?tab=123" names the tab to record when this page is opened as a tab of its own.
const forcedTab = Number(new URLSearchParams(location.search).get('tab')) || null;
let ticker = null;

const say = (text) => { $('msg').textContent = text || ''; };

function elapsed(ms) {
  const s = Math.max(0, Math.floor(ms / 1000));
  return `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
}

async function refresh() {
  const st = await ask({ type: 'ui:status' });
  clearInterval(ticker);
  $('idle').hidden = st.recording;
  $('live').hidden = !st.recording;
  if (st.recording) {
    const tick = () => { $('elapsed').textContent = elapsed(Date.now() - st.startedAt); };
    tick();
    ticker = setInterval(tick, 1000);
    $('count').textContent = st.steps === 1 ? '1 step so far' : `${st.steps} steps so far`;
  } else if (st.last) {
    $('last').hidden = false;
    $('last-text').textContent = `Last: ${st.last.title || 'untitled'} · ${st.last.steps} steps`;
    $('open-last').onclick = () => {
      chrome.tabs.create({ url: new URL(`review.html?id=${st.last.id}`, location.href).href });
      window.close();
    };
  }
  return st;
}

$('start').addEventListener('click', async () => {
  $('start').disabled = true;
  say('');
  let tabId = forcedTab;
  if (tabId == null) tabId = (await chrome.tabs.query({ active: true, currentWindow: true }))[0]?.id;
  const res = await ask({ type: 'ui:start', tabId });
  $('start').disabled = false;
  if (!res?.ok) {
    say(res?.error || 'Recording could not start.');
    return;
  }
  await refresh();
  if (res.limited) {
    say('Chrome does not let extensions see this page. Recording has started: go to the website now and carry on.');
  } else if (forcedTab == null) {
    window.close(); // out of the way, so the task can begin
  }
});

$('stop').addEventListener('click', async () => {
  $('stop').disabled = true;
  await ask({ type: 'ui:stop' });
  if (forcedTab == null) window.close();
  else await refresh();
});

$('add-note').addEventListener('click', async () => {
  const text = $('note').value.trim();
  if (!text) return;
  const res = await ask({ type: 'ui:note', text });
  if (res?.ok) {
    $('note').value = '';
    say('Note added.');
    $('count').textContent = `${res.steps} steps so far`;
  }
});

refresh();
