// Server-side image validation and METADATA REMOVAL for private photos (HR-4a employee photos). No image library: the file is parsed and REBUILT from a
// whitelist of the parts a viewer needs, so everything else (EXIF with GPS and camera serial, XMP, IPTC, ICC profiles, comments, thumbnails, text chunks,
// animation frames, and any bytes appended after the end of the image) is dropped, not merely hidden. The pixel data itself is copied untouched.
//   JPEG  keeps: DQT, DHT, SOF0/1/2 (8-bit, 1 or 3 components), DRI, SOS + its scan data, JFIF (APP0) and Adobe (APP14); drops every other APPn and COM
//   PNG   keeps: IHDR, PLTE, tRNS, IDAT, IEND, gAMA, cHRM, sRGB (CRC checked); drops tEXt/zTXt/iTXt, eXIf, iCCP, tIME, pHYs, animation chunks, all others
//   WebP  keeps: VP8, VP8L, VP8X (metadata and animation flags cleared), ALPH; drops ICCP, EXIF, XMP, and animation (an animated WebP is refused)
// shortcut: the file is checked for structure and size, not decoded: a stream that is well formed but not a decodable picture is stored as it came.
// Upgrade to a real decoder (sharp) only if untrusted users, not HR, are ever allowed to upload.
const MIN_SIDE = 200, MAX_SIDE = 2000, MAX_PIXELS = 4_000_000;

const refuse = (status, code, error) => ({ ok: false, status, code, error });
const BAD = (why) => refuse(400, 'BAD_IMAGE', `This is not a usable picture (${why}). Use a normal JPG, PNG or WebP photo.`);
const WRONG_TYPE = refuse(415, 'BAD_IMAGE_TYPE', 'Only JPG, PNG or WebP photos are allowed.');

function sizeCheck(w, h) {
  if (!(w > 0 && h > 0)) return BAD('no size');
  if (Math.min(w, h) < MIN_SIDE) return refuse(400, 'IMAGE_TOO_SMALL', `The photo is too small: each side must be at least ${MIN_SIDE} pixels.`);
  if (Math.max(w, h) > MAX_SIDE || w * h > MAX_PIXELS) return refuse(400, 'IMAGE_TOO_LARGE', `The photo is too large: at most ${MAX_SIDE} pixels on a side.`);
  return null;
}

// ---------------------------------------------------------------- JPEG
function cleanJpeg(b) {
  if (b[0] !== 0xff || b[1] !== 0xd8) return BAD('not a JPEG');
  const out = [b.subarray(0, 2)], removed = [];
  let p = 2, width = 0, height = 0, sof = false, scans = 0, eoi = false;
  while (p < b.length) {
    if (b[p] !== 0xff) return BAD('broken JPEG structure');
    while (b[p] === 0xff) p++; // fill bytes
    const m = b[p++];
    if (m === 0xd9) { eoi = true; break; }
    if (m === 0x00 || m === 0x01 || (m >= 0xd0 && m <= 0xd8)) return BAD('broken JPEG structure');
    if (p + 2 > b.length) return BAD('truncated JPEG');
    const len = b.readUInt16BE(p);
    if (len < 2 || p + len > b.length) return BAD('truncated JPEG');
    const seg = b.subarray(p, p + len), whole = Buffer.concat([Buffer.from([0xff, m]), seg]);
    p += len;
    if (m === 0xc0 || m === 0xc1 || m === 0xc2) {
      if (sof) return BAD('two frame headers');
      if (len < 8 || seg[2] !== 8) return BAD('only 8-bit JPEG is accepted');
      height = seg.readUInt16BE(3); width = seg.readUInt16BE(5);
      const comps = seg[7]; if (comps !== 1 && comps !== 3) return BAD('unsupported colour format');
      sof = true; out.push(whole);
    } else if ((m >= 0xc3 && m <= 0xcf) && m !== 0xc4 && m !== 0xc8 && m !== 0xcc) return BAD('unsupported JPEG type');
    else if (m === 0xdb || m === 0xc4 || m === 0xdd) out.push(whole);
    else if (m === 0xe0 && seg.toString('latin1', 2, 6) === 'JFIF' && len <= 18) out.push(whole);
    else if (m === 0xee && seg.toString('latin1', 2, 7) === 'Adobe' && len <= 16) out.push(whole);
    else if (m === 0xda) {
      if (!sof) return BAD('scan before frame header');
      out.push(whole); scans++;
      let q = p; // entropy-coded data runs to the next marker that is not a stuffed byte or a restart
      for (;;) {
        if (q >= b.length) return BAD('truncated JPEG');
        if (b[q] === 0xff && q + 1 < b.length && b[q + 1] !== 0x00 && !(b[q + 1] >= 0xd0 && b[q + 1] <= 0xd7) && b[q + 1] !== 0xff) break;
        q++;
      }
      out.push(b.subarray(p, q)); p = q;
    } else removed.push(m >= 0xe0 && m <= 0xef ? `APP${m - 0xe0}` : m === 0xfe ? 'COM' : `0x${m.toString(16)}`);
  }
  if (!eoi) return BAD('no end of image');
  if (!sof || !scans) return BAD('no picture data');
  if (p < b.length) removed.push(`${b.length - p} trailing bytes`);
  out.push(Buffer.from([0xff, 0xd9]));
  const bad = sizeCheck(width, height); if (bad) return bad;
  return { ok: true, mime: 'image/jpeg', data: Buffer.concat(out), width, height, removed };
}

// ---------------------------------------------------------------- PNG
const CRC = (() => { const t = new Uint32Array(256); for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; } return t; })();
const crc32 = (buf) => { let c = 0xffffffff; for (let i = 0; i < buf.length; i++) c = CRC[(c ^ buf[i]) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
const PNG_KEEP = new Set(['IHDR', 'PLTE', 'tRNS', 'IDAT', 'IEND', 'gAMA', 'cHRM', 'sRGB']);

function cleanPng(b) {
  const out = [b.subarray(0, 8)], removed = [];
  let p = 8, width = 0, height = 0, idat = false, end = false, first = true;
  while (p + 12 <= b.length) {
    const len = b.readUInt32BE(p), type = b.toString('latin1', p + 4, p + 8);
    if (len > b.length || p + 12 + len > b.length) return BAD('truncated PNG');
    const chunk = b.subarray(p, p + 12 + len);
    if (first && type !== 'IHDR') return BAD('PNG header missing');
    if (crc32(b.subarray(p + 4, p + 8 + len)) !== b.readUInt32BE(p + 8 + len)) return BAD('damaged PNG');
    p += 12 + len;
    if (type === 'IHDR') {
      if (!first || len !== 13) return BAD('PNG header broken');
      width = chunk.readUInt32BE(8); height = chunk.readUInt32BE(12);
    }
    first = false;
    if (type === 'acTL' || type === 'fcTL' || type === 'fdAT') { removed.push('animation'); continue; }
    if (!PNG_KEEP.has(type)) { removed.push(type); continue; }
    if (type === 'IDAT') idat = true;
    out.push(chunk);
    if (type === 'IEND') { end = true; break; }
  }
  if (!end || !idat) return BAD('no picture data');
  if (p < b.length) removed.push(`${b.length - p} trailing bytes`);
  const bad = sizeCheck(width, height); if (bad) return bad;
  return { ok: true, mime: 'image/png', data: Buffer.concat(out), width, height, removed: [...new Set(removed)] };
}

// ---------------------------------------------------------------- WebP
function cleanWebp(b) {
  if (b.toString('latin1', 0, 4) !== 'RIFF' || b.toString('latin1', 8, 12) !== 'WEBP') return BAD('not a WebP');
  const riff = b.readUInt32LE(4) + 8; if (riff > b.length || riff < 20) return BAD('truncated WebP');
  const kept = [], removed = [];
  let p = 12, width = 0, height = 0, data = false;
  while (p + 8 <= riff) {
    const type = b.toString('latin1', p, p + 4), len = b.readUInt32LE(p + 4), total = 8 + len + (len & 1);
    if (p + 8 + len > riff) return BAD('truncated WebP');
    const pay = b.subarray(p + 8, p + 8 + len), padded = b.subarray(p, p + Math.min(total, riff - p));
    p += total;
    if (type === 'VP8X') {
      if (len < 10) return BAD('WebP header broken');
      if (pay[0] & 0x02) return refuse(415, 'BAD_IMAGE_TYPE', 'Animated images are not allowed.');
      width = (pay[4] | (pay[5] << 8) | (pay[6] << 16)) + 1; height = (pay[7] | (pay[8] << 8) | (pay[9] << 16)) + 1;
      const fixed = Buffer.from(padded); fixed[8] = pay[0] & 0x10; // keep only the alpha flag: no ICC, EXIF, XMP, animation
      kept.push(fixed);
    } else if (type === 'VP8 ') {
      if (len < 10 || pay[3] !== 0x9d || pay[4] !== 0x01 || pay[5] !== 0x2a) return BAD('WebP data broken');
      if (!width) { width = pay.readUInt16LE(6) & 0x3fff; height = pay.readUInt16LE(8) & 0x3fff; }
      data = true; kept.push(padded);
    } else if (type === 'VP8L') {
      if (len < 5 || pay[0] !== 0x2f) return BAD('WebP data broken');
      if (!width) { const v = pay.readUInt32LE(1); width = (v & 0x3fff) + 1; height = ((v >>> 14) & 0x3fff) + 1; }
      data = true; kept.push(padded);
    } else if (type === 'ALPH') kept.push(padded);
    else if (type === 'ANIM' || type === 'ANMF') return refuse(415, 'BAD_IMAGE_TYPE', 'Animated images are not allowed.');
    else removed.push(type.trim());
  }
  if (!data) return BAD('no picture data');
  if (riff < b.length) removed.push(`${b.length - riff} trailing bytes`);
  const body = Buffer.concat([Buffer.from('WEBP'), ...kept]);
  const head = Buffer.alloc(8); head.write('RIFF', 0, 'latin1'); head.writeUInt32LE(body.length, 4);
  const bad = sizeCheck(width, height); if (bad) return bad;
  return { ok: true, mime: 'image/webp', data: Buffer.concat([head, body]), width, height, removed };
}

// buf -> { ok: true, mime, data (clean bytes), width, height, removed: [names of what was dropped] } | { ok: false, status, code, error }
function cleanImage(buf) {
  if (!Buffer.isBuffer(buf) || !buf.length) return refuse(400, 'NO_IMAGE', 'No image received.');
  if (buf.length < 16) return WRONG_TYPE;
  try {
    if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return cleanJpeg(buf);
    if (buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return cleanPng(buf);
    if (buf.toString('latin1', 0, 4) === 'RIFF' && buf.toString('latin1', 8, 12) === 'WEBP') return cleanWebp(buf);
  } catch { return BAD('unreadable'); }
  return WRONG_TYPE;
}

module.exports = { cleanImage, crc32, MIN_SIDE, MAX_SIDE };
