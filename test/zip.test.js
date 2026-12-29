import test from 'node:test';
import assert from 'node:assert/strict';
import zlib from 'node:zlib';
import { zipStream } from '../server.js';

async function collect(gen) {
  const chunks = [];
  for await (const c of gen) chunks.push(c);
  return Buffer.concat(chunks);
}

test('zipStream writes valid store-only ZIP with CRC32 and skips failing entries', async () => {
  const payload = Buffer.from('onlyhaven zip test payload');
  const entries = [
    { name: 'a/hello.txt', mtime: new Date('2026-01-01T00:00:00Z'), open: async () => ({ size: payload.length, body: [payload] }) },
    { name: 'a/broken.bin', open: async () => { throw new Error('missing'); } },
  ];
  const skipped = [];
  const buf = await collect(zipStream(entries, { onSkip: (e) => skipped.push(e.name) }));

  assert.deepEqual(skipped, ['a/broken.bin']);
  assert.equal(buf.readUInt32LE(0), 0x04034b50); // Local file header
  assert.ok(buf.includes(Buffer.from('a/hello.txt')));
  assert.ok(buf.includes(payload));

  // Verify CRC32 in data descriptor
  const crc = zlib.crc32(payload) >>> 0;
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32LE(crc, 0);
  assert.ok(buf.includes(crcBuf));

  // EOCD signature at end
  assert.equal(buf.readUInt32LE(buf.length - 22), 0x06054b50);
  assert.equal(buf.readUInt16LE(buf.length - 14), 1); // 1 entry
});

test('zipStream supports forceZip64', async () => {
  const payload = Buffer.from('zip64');
  const buf = await collect(zipStream([
    { name: 'z.txt', open: async () => ({ size: payload.length, body: [payload] }) },
  ], { forceZip64: true }));
  assert.ok(buf.includes(Buffer.from([0x50, 0x4b, 0x06, 0x06]))); // Zip64 EOCD
  assert.ok(buf.includes(Buffer.from([0x50, 0x4b, 0x06, 0x07]))); // Zip64 EOCD locator
});
