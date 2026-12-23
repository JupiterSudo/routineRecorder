# Routine Recorder

A Chrome extension. A person presses Start, does a task once, presses Stop,
chooses where to save the file, and gets a prompt to paste to Hermes. The file
says what was clicked and typed, on which page, when, with a picture for every
step. The agent builds the automation from it and asks the person about
anything a single run cannot show.

**Status:** tested by automation in Chromium against the practice pages in this
repository. It has not yet been tried by a person in their own Chrome, or with
a real Hermes install.

The recorder needs nothing but Chrome. The tests need Node 20 or later.

## Install

1. Open `chrome://extensions` in Chrome (Edge and other Chromium browsers
   should work the same way, but are untested).
2. Turn on **Developer mode** (top right).
3. Press **Load unpacked** and pick the folder you downloaded or cloned (the
   one with `manifest.json` in it). Its `recorder` folder works too.
4. Click the puzzle-piece icon in the toolbar and pin **Routine Recorder**.

**"Manifest file is missing or unreadable"** means the folder picked has no
`manifest.json` directly inside it. Windows' Extract All often makes a folder
inside a folder of the same name: pick the inner one. Unzip the download first;
Chrome cannot load the `.zip` itself. Keep the folder afterwards, because Chrome
runs the recorder from it.

## Use

1. Open the website and sign in. Passwords are never recorded, and the
   recording should start after sign-in anyway.
2. Click the recorder's button and press **Start recording**. The button turns
   red and counts the steps.
3. Do the task as you normally would. To tell the agent something at a
   particular moment, click the button and use **Add note**.
4. Click the button and press **Stop and save** (or press Alt+Shift+R). The
   review page opens, and Chrome's Save As window with it: choose the folder.
5. On the review page, name the routine, remove any step done by mistake, and
   tick **This value is different each time** where it applies. After a change,
   press **Save again**; the old prompt is hidden until you do.
6. Press **Copy the prompt** and paste it to Hermes. It says what the recording
   is, the full path of the saved `.zip`, and what to build: a Hermes skill
   that does the routine. If Hermes runs on another computer, send it the
   `.zip` too.
7. Hermes answers with an outline before it builds anything. Each part is
   marked **[Script]**, **[Hermes decides]** or **[Ask me]**. It
   then asks its questions one at a time in a box you can pick answers from.
   Tell it what to change in your own words, then or at any time after it is
   built. The box closes after 90 seconds unless Hermes is set to wait longer:
   `hermes config set agent.clarify_timeout 1800` makes it 30 minutes.

When the finished routine reaches a **[Hermes decides]** part, the script reads
that section of the page, stops with the page open and hands it to Hermes.
Hermes decides, or asks you if the rule you agreed does not settle it, and the
script carries on from there.

Closing the recorded tab also ends the recording and opens the review page and
the Save As window. Pressing Cancel there keeps the recording; save it later
from the review page.

## What is in the file

| File | What it is |
|---|---|
| `README.md` | Instructions for the agent: how to read the recording and how to build from it. |
| `steps.md` | The routine in plain language, one numbered step at a time, with timing, and the questions to settle with the person. |
| `recording.json` | The same steps as data: the element (role, name, label, heading above it, text beside it, selectors), the value before and after, the page address, the time, the pause since the last step. |
| `screenshots/NNN.jpg` | The page at the moment of step NNN, with the element outlined in red. |
| `screenshots/NNN-after.jpg` | The page about a second later, with a dashed blue box around each area that changed. |
| `replay.json` | The routine in Chrome DevTools Recorder format. `npx @puppeteer/replay replay.json` repeats it as recorded. |
| `report.html` | Steps and pictures on one page, for a person. |

Pictures are sized down as far as needed to keep the file under 9.5 MB, so it
can be attached to a chat message.

## What it records, and what it does not

- Clicks, double-clicks, right-clicks, finished field values (not each key),
  choices in dropdowns, ticks, Enter, Tab, Escape and keyboard shortcuts.
- Page loads and address changes, and what caused them.
- Tabs opened from the recorded tab. Time spent in any other tab is marked as
  one "went to another tab" step with how long it lasted; nothing done there
  is recorded or photographed.
- Notes the person adds.
- Password boxes and other secret-looking fields are recorded as "a hidden
  value was entered", with no value.
- Nothing leaves the computer until the person sends the file. Recordings are
  kept in the extension's own storage; the five most recent are kept, and each
  can be deleted from its review page.
- The pictures show whatever was on screen, which may include other people's
  details. The review page says so before saving.

## Why not Chrome's built-in Recorder

Chrome DevTools already has a Recorder, and its file format is a good one, so
`replay.json` uses it. But an extension cannot add to that Recorder while it
records: the extension API (`chrome.devtools.recorder`) only offers export and
replay hooks, there is no per-step event, its files have no screenshots or
timestamps, and it needs DevTools open. So this is a separate extension that
writes the same format plus the extras.

## Tests

```powershell
npm install
```

```powershell
$env:PLAYWRIGHT_BROWSERS_PATH = "$PWD\.browsers"; npx playwright install chromium
```

(On Linux: `PLAYWRIGHT_BROWSERS_PATH="$PWD/.browsers" npx playwright install chromium`.)

```powershell
npm test
```

```powershell
npm run test:recorder
```

```powershell
npm run test:recorder:edge
```

`test:recorder` loads the extension in Chromium and has a scripted person do a
task on a practice page (`mock/playground.html`) with real mouse and keyboard
input: text, a password, a dropdown, a tick box, radio buttons, a rich-text
box, a button inside a web component, a button inside a frame, a double-click,
a shortcut, an in-page address change and a page load. It saves the file,
checks that the prompt points at it, unpacks it and checks every kind of step. It then runs
`replay.json` in a second, clean browser with Google's `@puppeteer/replay` and
checks the page ends up with the same saved data. The same is done on the
simulated Fitbox workout editor.

`test:recorder:edge` covers the awkward cases: Start pressed on one of
Chrome's own pages, a display scaled to 150%, a link that opens a second tab,
time spent in a tab that is not recorded, the tab closed without pressing
Stop, a second recording in the same tab without reloading it, and Chrome
putting the extension's background worker to sleep in the middle of a
recording.

To try the practice page by hand: `npm run mock`, then open
`http://localhost:5599/playground`.

## Known limits

- Hovering, dragging and scrolling are not steps of their own. A menu that
  only opens on hover is not recorded, though the click inside it is.
- Only the tab where Start was pressed, and tabs opened from it, are recorded.
- Chrome allows an extension two screenshots a second. A click made with no
  pause at all can get a picture from just after the click. Each picture says
  when it was taken relative to its step (`takenMs`).
- Chrome keeps extensions out of its own pages (settings, the new tab page,
  the Web Store). Recording carries on once a normal website is opened.
- An element inside a frame from another site is recorded, but not outlined in
  the picture. An element inside a closed shadow root is recorded as its host.
- Pages drawn on a canvas (spreadsheets, maps) give the recorder little to
  describe; the click position and the picture are what there is.
- An upload is recorded by file name only.
- `replay.json` repeats one run with the same values, leaves out hidden
  values, and retypes edited rich text as plain text. It is a starting point
  for the agent, not the finished automation.
