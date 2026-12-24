import { inflateRawSync } from 'node:zlib';

const END = 0x06054b50;
const ENTRY = 0x02014b50;

/** List the entries of a ZIP held in memory. Contents are only unpacked by `read()`. */
export function readZip(data) {
  let end = data.length - 22;
  // The end record is followed by a comment of at most 64 KB.
  const limit = Math.max(0, end - 0xffff);
  while (end >= limit && data.readUInt32LE(end) !== END) end--;
  if (end < limit) throw new Error('not a ZIP file');
  const count = data.readUInt16LE(end + 10);
  let at = data.readUInt32LE(end + 16);
  if (count === 0xffff || at === 0xffffffff) throw new Error('ZIP64 archives are not supported');
  const entries = [];
  for (let i = 0; i < count; i++) {
    if (data.readUInt32LE(at) !== ENTRY) throw new Error('damaged ZIP directory');
    const method = data.readUInt16LE(at + 10);
    const packed = data.readUInt32LE(at + 20);
    const nameLength = data.readUInt16LE(at + 28);
    const header = data.readUInt32LE(at + 42);
    const name = data.toString('utf8', at + 46, at + 46 + nameLength);
    // The local header has its own extra field, which is where zipalign adds padding.
    const offset = header + 30 + data.readUInt16LE(header + 26) + data.readUInt16LE(header + 28);
    entries.push({
      name,
      offset,
      stored: method === 0,
      read() {
        const raw = data.subarray(offset, offset + packed);
        if (method === 0) return raw;
        if (method === 8) return inflateRawSync(raw);
        throw new Error(`unsupported compression method ${method}`);
      },
    });
    at += 46 + nameLength + data.readUInt16LE(at + 30) + data.readUInt16LE(at + 32);
  }
  return entries;
}
