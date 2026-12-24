// Synthetic JPEG / PNG / WebP files for the photo tests (structure only: no picture decoder is needed to test a cleaner that never decodes).
const zlib = require('zlib');
const { crc32 } = require('./imageClean');

const u16 = (n) => Buffer.from([n >> 8, n & 255]);
const jseg = (m, payload) => Buffer.concat([Buffer.from([0xff, m]), u16(payload.length + 2), payload]);
const ENTROPY = Buffer.from([0x12, 0x34, 0xff, 0x00, 0x56, 0xff, 0xd0, 0x78, 0x9a]);
function jpeg({ w = 300, h = 400, extra = [], tail = Buffer.alloc(0), noEoi = false } = {}) {
  return Buffer.concat([
    Buffer.from([0xff, 0xd8]), jseg(0xe0, Buffer.from('JFIF\0\x01\x01\0\0\x01\0\x01\0\0', 'latin1')), ...extra,
    jseg(0xdb, Buffer.concat([Buffer.from([0]), Buffer.alloc(64, 8)])), jseg(0xc0, Buffer.from([8, h >> 8, h & 255, w >> 8, w & 255, 3, 1, 0x11, 0, 2, 0x11, 0, 3, 0x11, 0])),
    jseg(0xc4, Buffer.concat([Buffer.from([0]), Buffer.from([1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]), Buffer.from([0])])),
    jseg(0xda, Buffer.from([3, 1, 0, 2, 0x11, 3, 0x11, 0, 63, 0])), ENTROPY, noEoi ? Buffer.alloc(0) : Buffer.from([0xff, 0xd9]), tail,
  ]);
}
const chunk = (type, data) => { const t = Buffer.from(type, 'latin1'); const len = Buffer.alloc(4); len.writeUInt32BE(data.length); const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(Buffer.concat([t, data]))); return Buffer.concat([len, t, data, crc]); };
function png({ w = 300, h = 400, extra = [], tail = Buffer.alloc(0), badCrc = false } = {}) {
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr.set([8, 2, 0, 0, 0], 8);
  const raw = Buffer.alloc(h * (1 + w * 3));
  const idat = chunk('IDAT', zlib.deflateSync(raw));
  if (badCrc) idat[idat.length - 1] ^= 1;
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), ...extra, idat, chunk('IEND', Buffer.alloc(0)), tail]);
}
const le32 = (n) => { const b = Buffer.alloc(4); b.writeUInt32LE(n); return b; };
const wchunk = (type, data) => Buffer.concat([Buffer.from(type, 'latin1'), le32(data.length), data, data.length & 1 ? Buffer.from([0]) : Buffer.alloc(0)]);
function webp({ w = 300, h = 400, flags = 0x3c, extra = [], tail = Buffer.alloc(0), vp8x = true } = {}) {
  const x = Buffer.alloc(10); x[0] = flags; x.writeUIntLE(w - 1, 4, 3); x.writeUIntLE(h - 1, 7, 3);
  const vp8 = Buffer.concat([Buffer.from([0x10, 0, 0, 0x9d, 0x01, 0x2a]), Buffer.from([w & 255, w >> 8, h & 255, h >> 8]), Buffer.alloc(20, 7)]);
  const body = Buffer.concat([Buffer.from('WEBP'), ...(vp8x ? [wchunk('VP8X', x)] : []), ...extra, wchunk('VP8 ', vp8)]);
  return Buffer.concat([Buffer.from('RIFF'), le32(body.length), body, tail]);
}
const EXIF = Buffer.concat([Buffer.from('Exif\0\0', 'latin1'), Buffer.from('GPSLatitude=11.5564 Serial=SN-998877 Owner=Chan Dara', 'latin1')]);

module.exports = { jpeg, png, webp, chunk, jseg, wchunk, le32, ENTROPY, EXIF };
