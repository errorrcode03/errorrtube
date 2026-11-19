#!/usr/bin/env node
/**
 * Generates the 16:9 Fire TV application logo from the existing transparent
 * horizontal wordmark.
 *
 * Amazon's Fire TV launcher/detail artwork is 16:9 (the manifest banner is
 * 320x180). The in-app logo used to be a ~4:1 strip, which the TV rendered as a
 * thin band. This script keeps the artwork's proportions and centres it on a
 * 16:9 transparent canvas, so every use site can simply `fitCenter` the image
 * without distortion.
 *
 * Usage: node scripts/generate_firetv_logo_16x9.js
 */
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const ROOT = path.resolve(__dirname, '..');
const SOURCE = path.join(ROOT, 'fire-tv-app/app/src/main/res/drawable/logo_firetv_horizontal.png');

const CRC_TABLE = (() => {
  const table = new Int32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c;
  }
  return table;
})();

function crc32(buffer) {
  let c = 0xffffffff;
  for (let i = 0; i < buffer.length; i += 1) c = CRC_TABLE[(c ^ buffer[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length, 0);
  const typeAndData = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(typeAndData), 0);
  return Buffer.concat([length, typeAndData, crc]);
}

function decodeRgbaPng(file) {
  const buffer = fs.readFileSync(file);
  if (buffer.readUInt32BE(0) !== 0x89504e47) throw new Error(`${file} is not a PNG`);
  let offset = 8;
  let width = 0;
  let height = 0;
  let colorType = 0;
  let bitDepth = 0;
  const idat = [];
  while (offset < buffer.length) {
    const length = buffer.readUInt32BE(offset);
    const type = buffer.toString('ascii', offset + 4, offset + 8);
    const data = buffer.subarray(offset + 8, offset + 8 + length);
    if (type === 'IHDR') {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      bitDepth = data[8];
      colorType = data[9];
      if (data[12] !== 0) throw new Error('Interlaced PNGs are not supported');
    } else if (type === 'IDAT') {
      idat.push(data);
    } else if (type === 'IEND') {
      break;
    }
    offset += 12 + length;
  }
  if (bitDepth !== 8 || (colorType !== 6 && colorType !== 2)) {
    throw new Error(`Unsupported PNG (bitDepth=${bitDepth}, colorType=${colorType})`);
  }
  const channels = colorType === 6 ? 4 : 3;
  const raw = zlib.inflateSync(Buffer.concat(idat));
  const stride = width * channels;
  const pixels = Buffer.alloc(width * height * 4);
  let previous = Buffer.alloc(stride);
  let pos = 0;
  for (let y = 0; y < height; y += 1) {
    const filter = raw[pos];
    pos += 1;
    const line = Buffer.from(raw.subarray(pos, pos + stride));
    pos += stride;
    for (let i = 0; i < stride; i += 1) {
      const a = i >= channels ? line[i - channels] : 0;
      const b = previous[i];
      const c = i >= channels ? previous[i - channels] : 0;
      let value = line[i];
      switch (filter) {
        case 0: break;
        case 1: value = (value + a) & 0xff; break;
        case 2: value = (value + b) & 0xff; break;
        case 3: value = (value + ((a + b) >> 1)) & 0xff; break;
        case 4: {
          const p = a + b - c;
          const pa = Math.abs(p - a);
          const pb = Math.abs(p - b);
          const pc = Math.abs(p - c);
          const predictor = pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
          value = (value + predictor) & 0xff;
          break;
        }
        default: throw new Error(`Unknown PNG filter ${filter}`);
      }
      line[i] = value;
    }
    for (let x = 0; x < width; x += 1) {
      const src = x * channels;
      const dst = (y * width + x) * 4;
      pixels[dst] = line[src];
      pixels[dst + 1] = line[src + 1];
      pixels[dst + 2] = line[src + 2];
      pixels[dst + 3] = channels === 4 ? line[src + 3] : 255;
    }
    previous = line;
  }
  return { width, height, pixels };
}

function encodeRgbaPng(width, height, pixels) {
  const stride = width * 4;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y += 1) {
    raw[y * (stride + 1)] = 0;
    pixels.copy(raw, y * (stride + 1) + 1, y * stride, (y + 1) * stride);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0))
  ]);
}

/** Bilinear sample of the RGBA source; alpha is weighted to avoid dark fringes. */
function sample(source, sx, sy, out, dstIndex) {
  const x0 = Math.max(0, Math.min(source.width - 1, Math.floor(sx)));
  const y0 = Math.max(0, Math.min(source.height - 1, Math.floor(sy)));
  const x1 = Math.min(source.width - 1, x0 + 1);
  const y1 = Math.min(source.height - 1, y0 + 1);
  const fx = Math.max(0, Math.min(1, sx - x0));
  const fy = Math.max(0, Math.min(1, sy - y0));
  const at = (x, y) => (y * source.width + x) * 4;
  const p00 = at(x0, y0);
  const p10 = at(x1, y0);
  const p01 = at(x0, y1);
  const p11 = at(x1, y1);
  const w00 = (1 - fx) * (1 - fy);
  const w10 = fx * (1 - fy);
  const w01 = (1 - fx) * fy;
  const w11 = fx * fy;
  const alpha = source.pixels[p00 + 3] * w00 + source.pixels[p10 + 3] * w10 +
    source.pixels[p01 + 3] * w01 + source.pixels[p11 + 3] * w11;
  const premultiplied = (channel) => (
    source.pixels[p00 + channel] * source.pixels[p00 + 3] * w00 +
    source.pixels[p10 + channel] * source.pixels[p10 + 3] * w10 +
    source.pixels[p01 + channel] * source.pixels[p01 + 3] * w01 +
    source.pixels[p11 + channel] * source.pixels[p11 + 3] * w11
  );
  const divisor = alpha || 1;
  out[dstIndex] = Math.round(premultiplied(0) / divisor);
  out[dstIndex + 1] = Math.round(premultiplied(1) / divisor);
  out[dstIndex + 2] = Math.round(premultiplied(2) / divisor);
  out[dstIndex + 3] = Math.round(alpha);
}

function render16x9(source, width, height, contentScale = 0.9) {
  const out = Buffer.alloc(width * height * 4);
  const aspect = source.width / source.height;
  let drawWidth = Math.round(width * contentScale);
  let drawHeight = Math.round(drawWidth / aspect);
  const maxHeight = Math.round(height * 0.82);
  if (drawHeight > maxHeight) {
    drawHeight = maxHeight;
    drawWidth = Math.round(drawHeight * aspect);
  }
  const offsetX = Math.round((width - drawWidth) / 2);
  const offsetY = Math.round((height - drawHeight) / 2);
  const dxPerPixel = source.width / drawWidth;
  const dyPerPixel = source.height / drawHeight;

  for (let y = 0; y < drawHeight; y += 1) {
    for (let x = 0; x < drawWidth; x += 1) {
      const dstIndex = ((y + offsetY) * width + (x + offsetX)) * 4;
      sample(source, x * dxPerPixel, y * dyPerPixel, out, dstIndex);
    }
  }
  return out;
}

function main() {
  const source = decodeRgbaPng(SOURCE);
  const targets = [
    ['fire-tv-app/app/src/main/res/drawable/logo_firetv_16x9.png', 320, 180],
    ['fire-tv-app/app/src/main/res/drawable-hdpi/logo_firetv_16x9.png', 480, 270],
    ['fire-tv-app/app/src/main/res/drawable-xhdpi/logo_firetv_16x9.png', 640, 360],
    ['fire-tv-app/app/src/main/res/drawable-xxhdpi/logo_firetv_16x9.png', 960, 540],
    ['fire-tv-app/app/src/main/res/drawable-xxxhdpi/logo_firetv_16x9.png', 1280, 720],
    ['fire-tv-app/store_assets/logo_firetv_16x9_1280x720.png', 1280, 720]
  ];
  for (const [relative, width, height] of targets) {
    const pixels = render16x9(source, width, height);
    const file = path.join(ROOT, relative);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, encodeRgbaPng(width, height, pixels));
    console.log(`${relative} ${width}x${height} (16:9)`);
  }
}

main();
