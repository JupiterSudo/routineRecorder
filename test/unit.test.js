import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { hermesPrompt } from '../recorder/lib/bundle.js';

test('the prompt leaves out removed steps and private parts of the address', () => {
  const rec = { title: '', notes: '', startUrl: 'https://gym.example/edit?token=s3cret', startedAt: 0, endedAt: 65_000 };
  const step = (seq, name, more) => ({ seq, t: seq, target: { name }, variable: true, ...more });
  const text = hermesPrompt(rec, [step(1, 'Weight'), step(2, 'Weight'), step(3, 'Oops', { deleted: true })], '/home/me/Downloads/routines/x.zip');
  assert.match(text, /2 steps over 1 min 5 s, starting on gym\.example\./);
  assert.match(text, /on every run: Weight\.\n/);
  assert.match(text, /^\/home\/me\/Downloads\/routines\/x\.zip$/m);
  assert.doesNotMatch(text, /s3cret|Oops|What I want you to know/);
});

test('the manifest in the main folder is the recorder one, pointing into recorder/', () => {
  const read = (file) => fs.readFileSync(new URL(file, import.meta.url), 'utf8');
  assert.equal(read('../manifest.json'), read('../recorder/manifest.json').replace(/"(background\.js|popup\.html|icons\/)/g, '"recorder/$1'));
});
