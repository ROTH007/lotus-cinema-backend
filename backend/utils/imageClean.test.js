// HR-4a: server-side photo validation and metadata removal (utils/imageClean.js). Synthetic files are built here, with secrets planted in every place a camera or an editor puts them.
const test = require('node:test');
const assert = require('node:assert');
const { cleanImage } = require('./imageClean');

const { jpeg, png, webp, chunk, jseg, wchunk, le32, ENTROPY, EXIF } = require('./imageFixtures');
const has = (buf, s) => buf.includes(Buffer.from(s, 'latin1'));

test('JPEG: EXIF/GPS, XMP, IPTC, ICC, comments and trailing bytes are removed; the picture data is copied untouched', () => {
  const src = jpeg({ extra: [jseg(0xe1, EXIF), jseg(0xe1, Buffer.from('http://ns.adobe.com/xap/1.0/\0<x:xmpmeta>SECRET-XMP</x:xmpmeta>', 'latin1')), jseg(0xe2, Buffer.from('ICC_PROFILE\0secret-profile', 'latin1')), jseg(0xed, Buffer.from('Photoshop 3.0\0SECRET-IPTC', 'latin1')), jseg(0xfe, Buffer.from('comment with a phone number 012345678', 'latin1'))], tail: Buffer.from('HIDDEN-PAYLOAD-AFTER-EOI') });
  for (const s of ['GPSLatitude', 'SN-998877', 'SECRET-XMP', 'secret-profile', 'SECRET-IPTC', '012345678', 'HIDDEN-PAYLOAD']) assert.ok(has(src, s), 'the test file really carries ' + s);
  const r = cleanImage(src);
  assert.ok(r.ok, JSON.stringify(r));
  assert.strictEqual(r.mime, 'image/jpeg'); assert.strictEqual(r.width, 300); assert.strictEqual(r.height, 400);
  for (const s of ['GPSLatitude', 'SN-998877', 'Chan Dara', 'SECRET-XMP', 'secret-profile', 'SECRET-IPTC', '012345678', 'HIDDEN-PAYLOAD', 'Exif']) assert.ok(!has(r.data, s), 'removed: ' + s);
  assert.ok(has(r.data, 'JFIF'), 'the JFIF header stays'); assert.ok(r.data.includes(ENTROPY), 'the scan data (with its stuffed byte and restart marker) is byte for byte the same');
  assert.deepStrictEqual([...r.data.subarray(0, 2)], [0xff, 0xd8]); assert.deepStrictEqual([...r.data.subarray(-2)], [0xff, 0xd9]);
  assert.ok(r.removed.includes('APP1') && r.removed.includes('APP2') && r.removed.includes('APP13') && r.removed.includes('COM') && r.removed.some((x) => /trailing/.test(x)), r.removed.join());
  assert.ok(r.data.length < src.length);
  const again = cleanImage(r.data); assert.ok(again.ok && again.data.equals(r.data) && again.removed.length === 0, 'cleaning a clean file changes nothing');
});

test('PNG: text, EXIF, ICC and time chunks and trailing bytes are removed; chunk CRCs are checked', () => {
  const src = png({ extra: [chunk('tEXt', Buffer.from('Author\0Chan Dara GPS=11.55')), chunk('eXIf', Buffer.from('SECRET-EXIF-BYTES')), chunk('iCCP', Buffer.from('p\0\0secret-icc')), chunk('tIME', Buffer.alloc(7)), chunk('gAMA', Buffer.alloc(4))], tail: Buffer.from('HIDDEN-AFTER-IEND') });
  const r = cleanImage(src);
  assert.ok(r.ok, JSON.stringify(r)); assert.strictEqual(r.mime, 'image/png'); assert.strictEqual(r.width, 300);
  for (const s of ['Chan Dara', 'SECRET-EXIF', 'secret-icc', 'HIDDEN-AFTER-IEND', 'tEXt', 'eXIf', 'iCCP', 'tIME']) assert.ok(!has(r.data, s), 'removed: ' + s);
  assert.ok(has(r.data, 'gAMA') && has(r.data, 'IDAT') && has(r.data, 'IEND'));
  assert.deepStrictEqual(r.removed.sort(), ['17 trailing bytes', 'eXIf', 'iCCP', 'tEXt', 'tIME'].sort());
  assert.ok(cleanImage(r.data).ok, 'the rebuilt file is itself valid (CRCs)');
  const bad = cleanImage(png({ badCrc: true }));
  assert.ok(!bad.ok && bad.status === 400 && bad.code === 'BAD_IMAGE', 'a damaged chunk is refused');
});

test('WebP: EXIF, XMP and ICC chunks are removed and the header flags cleared; an animated WebP is refused', () => {
  const src = webp({ extra: [wchunk('EXIF', Buffer.from('SECRET-GPS-DATA')), wchunk('XMP ', Buffer.from('SECRET-XMP-DATA')), wchunk('ICCP', Buffer.from('secret-icc'))], tail: Buffer.from('HIDDEN-TAIL') });
  const r = cleanImage(src);
  assert.ok(r.ok, JSON.stringify(r)); assert.strictEqual(r.mime, 'image/webp'); assert.strictEqual(r.width, 300); assert.strictEqual(r.height, 400);
  for (const s of ['SECRET-GPS', 'SECRET-XMP', 'secret-icc', 'HIDDEN-TAIL']) assert.ok(!has(r.data, s), 'removed: ' + s);
  assert.strictEqual(r.data[20] & 0x2f, 0, 'ICC, EXIF, XMP and animation flags are cleared'); assert.strictEqual(r.data.readUInt32LE(4) + 8, r.data.length, 'the RIFF size is right');
  assert.ok(cleanImage(r.data).ok && cleanImage(r.data).removed.length === 0);
  const anim = cleanImage(webp({ flags: 0x12 })); assert.ok(!anim.ok && anim.status === 415, 'animated: refused');
  assert.ok(cleanImage(webp({ vp8x: false })).ok, 'a plain lossy WebP without VP8X');
});

test('refusals: wrong type, too small, too large, truncated, not a picture, empty', () => {
  assert.strictEqual(cleanImage(Buffer.from('GIF89a' + 'x'.repeat(40))).status, 415);
  assert.strictEqual(cleanImage(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>')).status, 415, 'SVG is not accepted');
  assert.strictEqual(cleanImage(Buffer.from('%PDF-1.7 ' + 'x'.repeat(40))).status, 415);
  assert.strictEqual(cleanImage(Buffer.alloc(0)).code, 'NO_IMAGE'); assert.strictEqual(cleanImage(null).code, 'NO_IMAGE'); assert.strictEqual(cleanImage('text').code, 'NO_IMAGE');
  assert.strictEqual(cleanImage(jpeg({ w: 120, h: 400 })).code, 'IMAGE_TOO_SMALL'); assert.strictEqual(cleanImage(png({ w: 300, h: 150 })).code, 'IMAGE_TOO_SMALL');
  assert.strictEqual(cleanImage(jpeg({ w: 4000, h: 3000 })).code, 'IMAGE_TOO_LARGE'); assert.strictEqual(cleanImage(webp({ w: 2500, h: 300 })).code, 'IMAGE_TOO_LARGE');
  const j = jpeg(); assert.strictEqual(cleanImage(j.subarray(0, j.length - 30)).code, 'BAD_IMAGE'); assert.strictEqual(cleanImage(jpeg({ noEoi: true })).code, 'BAD_IMAGE');
  assert.strictEqual(cleanImage(Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from('garbage that is not a jpeg'.repeat(3))])).code, 'BAD_IMAGE');
  assert.strictEqual(cleanImage(Buffer.concat([Buffer.from('RIFF'), le32(500), Buffer.from('WEBPVP8 '), Buffer.alloc(20)])).code, 'BAD_IMAGE');
});
