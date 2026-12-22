// Serves the simulated pages used for testing. Nothing here is a real site.
//   http://localhost:5599/            simulated Fitbox workout editor, layout A
//   http://localhost:5599/?layout=b   the same editor "redesigned", with different markup
//   http://localhost:5599/?glitch=1   saving silently drops one field
//   http://localhost:5599/playground  practice page for the recorder (forms, lists, tabs, a frame)
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const dir = path.dirname(fileURLToPath(import.meta.url));
const PAGES = { '/': 'index.html', '/playground': 'playground.html', '/frame': 'frame.html', '/done': 'done.html' };

export function startMock(port = 5599) {
  const server = http.createServer((req, res) => {
    const file = PAGES[new URL(req.url, 'http://localhost').pathname];
    if (!file) {
      res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('Not found');
      return;
    }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
    res.end(fs.readFileSync(path.join(dir, file)));
  });
  return new Promise((resolve) => server.listen(port, '127.0.0.1', () => resolve(server)));
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const port = Number(process.env.PORT || 5599);
  await startMock(port);
  console.log(`Simulated pages on http://localhost:${port}/ and http://localhost:${port}/playground`);
}
