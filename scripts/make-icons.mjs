// Draws the recorder's toolbar icons as PNG files, with no image libraries.
//   node scripts/make-icons.mjs
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

const out = path.join(path.dirname(path.dirname(fileURLToPath(import.meta.url))), 'recorder', 'icons');
fs.mkdirSync(out, { recursive: true });

function chunk(type, data) {
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(zlib.crc32(body) >>> 0);
  return Buffer.concat([len, body, crc]);
}

function png(size, rgba) {
  const head = Buffer.alloc(13);
  head.writeUInt32BE(size, 0);
  head.writeUInt32BE(size, 4);
  head.set([8, 6, 0, 0, 0], 8); // 8 bits per channel, RGBA
  const rows = Buffer.alloc(size * (size * 4 + 1));
  for (let y = 0; y < size; y++) rgba.copy(rows, y * (size * 4 + 1) + 1, y * size * 4, (y + 1) * size * 4);
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', head), chunk('IDAT', zlib.deflateSync(rows, { level: 9 })), chunk('IEND', Buffer.alloc(0))]);
}

// Each shape answers "is this point inside?" for x, y in 0..1. Later shapes paint over earlier ones.
const circle = (r) => (x, y) => (x - 0.5) ** 2 + (y - 0.5) ** 2 <= r * r;
const roundSquare = (half, r) => (x, y) => {
  const dx = Math.max(Math.abs(x - 0.5) - (half - r), 0);
  const dy = Math.max(Math.abs(y - 0.5) - (half - r), 0);
  return dx * dx + dy * dy <= r * r;
};
const ICONS = {
  icon: [[circle(0.48), [58, 64, 77]], [circle(0.42), [246, 247, 249]], [circle(0.24), [217, 45, 32]]],
  rec: [[circle(0.48), [217, 45, 32]], [roundSquare(0.2, 0.05), [255, 255, 255]]],
};

function draw(size, shapes) {
  const SS = 6; // samples per pixel edge, for smooth edges
  const rgba = Buffer.alloc(size * size * 4);
  for (let py = 0; py < size; py++) {
    for (let px = 0; px < size; px++) {
      let r = 0, g = 0, b = 0, a = 0;
      for (let sy = 0; sy < SS; sy++) {
        for (let sx = 0; sx < SS; sx++) {
          const x = (px + (sx + 0.5) / SS) / size;
          const y = (py + (sy + 0.5) / SS) / size;
          let hit = null;
          for (const [inside, colour] of shapes) if (inside(x, y)) hit = colour;
          if (hit) { r += hit[0]; g += hit[1]; b += hit[2]; a++; }
        }
      }
      const i = (py * size + px) * 4;
      if (a) rgba.set([Math.round(r / a), Math.round(g / a), Math.round(b / a), Math.round((a / (SS * SS)) * 255)], i);
    }
  }
  return rgba;
}

for (const [name, shapes] of Object.entries(ICONS)) {
  for (const size of [16, 32, 48, 128]) fs.writeFileSync(path.join(out, `${name}${size}.png`), png(size, draw(size, shapes)));
}
console.log(`Icons written to ${out}`);
