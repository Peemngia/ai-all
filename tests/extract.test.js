const test = require('node:test'), assert = require('node:assert'), path = require('path'), fs = require('fs'), os = require('os');
const X = require('../server/lib/extract'), fx = n => path.join(__dirname, 'fixtures', n);
const ex = (n, o) => X.extract(fx(n), n, o);

test('Word: headings, paragraphs, Thai, bullets and tables are read', async () => {
  const r = await ex('report.docx'); assert.strictEqual(r.kind, 'document'); for (const s of ['# Quarterly Report', 'Revenue grew 12% in Q3', 'รายงานภาษาไทย', '- First point', 'Region | Sales', 'North | 1200']) assert.ok(r.text.includes(s), s + '\n' + r.text);
});
test('Excel: every sheet, numbers, shared strings, Thai sheet names and formulas', async () => {
  const r = await ex('budget.xlsx'); assert.ok(r.text.includes('--- Sheet: Budget ---') && r.text.includes('Rent\t1500') && r.text.includes('Food\t420.5') && r.text.includes('=SUM(B2:B3)') && r.text.includes('--- Sheet: คนงาน ---') && r.text.includes('Somchai\t30'), r.text);
});
test('PowerPoint: slide text and speaker notes; OpenDocument text; PDF text fallback', async () => {
  let r = await ex('deck.pptx'); assert.ok(r.text.includes('--- Slide 1 ---') && r.text.includes('Launch Plan') && r.text.includes('Hire two engineers') && r.text.includes('Notes: Remember to mention budget'), r.text);
  r = await ex('note.odt'); assert.ok(r.text.includes('ODT Title') && r.text.includes('Paragraph in OpenDocument.'), r.text);
  r = await ex('hello.pdf'); assert.strictEqual(r.native, 'pdf'); assert.ok(r.text.includes('Hello PDF world 12345') && r.text.includes('Second line'), JSON.stringify(r.text));
});
test('zip: lists every file, reads readable text inside (README first), skips binaries; tar.gz too', async () => {
  let r = await ex('project.zip'); assert.strictEqual(r.kind, 'archive'); assert.ok(r.text.includes('4 files') && r.text.includes('src/main.py') && r.text.includes('assets/logo.png'), r.text);
  assert.ok(r.text.indexOf('=== README.md ===') < r.text.indexOf('=== src/main.py ==='), 'README is shown first'); assert.ok(r.text.includes('print("hello from zip")') && r.text.includes('ข้อความภาษาไทยในไฟล์ zip') && !r.text.includes('=== assets/logo.png'));
  r = await ex('bundle.tar.gz'); assert.ok(r.text.includes('a/notes.txt') && r.text.includes('tar note text') && r.text.includes('console.log(1)'), r.text);
});
test('any extension: text is detected by content (unknown ext, windows-874 Thai, UTF-16), binaries are identified with strings', async () => {
  assert.ok((await ex('config.weird')).text.includes('KEY=value')); assert.ok((await ex('thai874.csv')).text.includes('สมชาย,10')); assert.ok((await ex('utf16.txt')).text.includes('hello utf16 ข้อความ'));
  const b = await ex('blob.bin'); assert.strictEqual(b.kind, 'binary'); assert.ok(b.text.includes('SECRETSTRING_visible_here') && b.text.includes('unknown binary'), b.text);
});
test('truncation reports the real size; images are sent natively; corrupt documents fail soft', async () => {
  const big = path.join(os.tmpdir(), 'big-' + process.pid + '.log'); fs.writeFileSync(big, 'line of text\n'.repeat(5000)); const r = await X.extract(big, 'big.log', { maxChars: 1000 }); assert.ok(r.truncated && r.text.length === 1000 && r.total > 1000); fs.rmSync(big);
  const png = path.join(os.tmpdir(), 'p-' + process.pid + '.png'); fs.writeFileSync(png, Buffer.from([0x89, 0x50, 0x4e, 0x47])); assert.strictEqual((await X.extract(png, 'p.png')).native, 'image'); fs.rmSync(png);
  const bad = path.join(os.tmpdir(), 'bad-' + process.pid + '.docx'); fs.writeFileSync(bad, 'not a zip at all'); const b = await X.extract(bad, 'bad.docx'); assert.ok(/could not be read/.test(b.text) && b.notes.length); fs.rmSync(bad);
});
test('zip bombs and encrypted members cannot exhaust memory', async () => {
  const Z = require('../server/lib/zip'), zlib = require('zlib'), f = path.join(os.tmpdir(), 'bomb-' + process.pid + '.zip'); const data = zlib.deflateRawSync(Buffer.alloc(200 * 1024 ** 2)); // 200 MB of zeros, tiny on disk
  const name = Buffer.from('word/document.xml'), lh = Buffer.alloc(30); lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(8, 8); lh.writeUInt32LE(data.length, 18); lh.writeUInt32LE(200 * 1024 ** 2, 22); lh.writeUInt16LE(name.length, 26);
  const cd = Buffer.alloc(46); cd.writeUInt32LE(0x02014b50, 0); cd.writeUInt16LE(8, 10); cd.writeUInt32LE(data.length, 20); cd.writeUInt32LE(200 * 1024 ** 2, 24); cd.writeUInt16LE(name.length, 28); const cdOff = 30 + name.length + data.length, eocd = Buffer.alloc(22); eocd.writeUInt32LE(0x06054b50, 0); eocd.writeUInt16LE(1, 8); eocd.writeUInt16LE(1, 10); eocd.writeUInt32LE(46 + name.length, 12); eocd.writeUInt32LE(cdOff, 16);
  fs.writeFileSync(f, Buffer.concat([lh, name, data, cd, name, eocd])); const r = await X.extract(f, 'bomb.docx'); assert.ok(/could not be read/.test(r.text) && /too large/.test(r.text + r.notes.join()), r.text); fs.rmSync(f);
});
