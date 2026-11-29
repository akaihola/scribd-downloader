// Minimal ZIP writer for the Word file. Entries are deflated with the
// browser's own CompressionStream (deflate-raw), or stored when compression
// would make them bigger. Works in a service worker and in Node 20+.

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let index = 0; index < 256; index += 1) {
    let value = index;
    for (let bit = 0; bit < 8; bit += 1) {
      value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
    }
    table[index] = value >>> 0;
  }
  return table;
})();

function toBytes(data) {
  if (data instanceof Uint8Array) return data;
  if (typeof data === 'string') return new TextEncoder().encode(data);
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  if (ArrayBuffer.isView(data)) return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  if (data === undefined || data === null) return new Uint8Array(0);
  return new TextEncoder().encode(String(data));
}

/** CRC-32 (the ZIP polynomial) of a string or byte array. */
export function crc32(data) {
  const bytes = toBytes(data);
  let crc = 0xffffffff;
  for (let index = 0; index < bytes.length; index += 1) {
    crc = CRC_TABLE[(crc ^ bytes[index]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function deflateRaw(bytes) {
  if (typeof CompressionStream === 'undefined') return Promise.resolve(null);
  try {
    const stream = new Blob([bytes]).stream().pipeThrough(new CompressionStream('deflate-raw'));
    return new Response(stream)
      .arrayBuffer()
      .then((buffer) => new Uint8Array(buffer))
      .catch(() => null);
  } catch {
    return Promise.resolve(null);
  }
}

function writeUint16(view, offset, value) {
  view.setUint16(offset, value, true);
}

function writeUint32(view, offset, value) {
  view.setUint32(offset, value >>> 0, true);
}

// Package timestamps are fixed so the same input always yields the same file.
const DOS_TIME = 0;
const DOS_DATE = (1 << 5) | 1; // 1980-01-01
const UTF8_FLAG = 0x0800;

/**
 * Build a ZIP archive.
 *
 * @param {Array<{name: string, data: string|Uint8Array|ArrayBuffer, store?: boolean}>} entries
 * @returns {Promise<Uint8Array>}
 */
export async function createZip(entries) {
  const encoder = new TextEncoder();
  const prepared = [];

  for (const entry of entries || []) {
    const name = encoder.encode(entry.name);
    const raw = toBytes(entry.data);
    const crc = crc32(raw);
    let method = 0;
    let body = raw;
    if (!entry.store) {
      const compressed = await deflateRaw(raw);
      if (compressed && compressed.length < raw.length) {
        method = 8;
        body = compressed;
      }
    }
    prepared.push({ name, raw, body, method, crc });
  }

  let localSize = 0;
  let centralSize = 0;
  for (const item of prepared) {
    localSize += 30 + item.name.length + item.body.length;
    centralSize += 46 + item.name.length;
  }
  const total = localSize + centralSize + 22;
  const output = new Uint8Array(total);
  const view = new DataView(output.buffer);
  let offset = 0;

  // Local file headers ("PK\x03\x04"), each followed by its data.
  for (const item of prepared) {
    writeUint32(view, offset, 0x04034b50);
    writeUint16(view, offset + 4, 20); // version needed to extract
    writeUint16(view, offset + 6, UTF8_FLAG);
    writeUint16(view, offset + 8, item.method);
    writeUint16(view, offset + 10, DOS_TIME);
    writeUint16(view, offset + 12, DOS_DATE);
    writeUint32(view, offset + 14, item.crc);
    writeUint32(view, offset + 18, item.body.length);
    writeUint32(view, offset + 22, item.raw.length);
    writeUint16(view, offset + 26, item.name.length);
    writeUint16(view, offset + 28, 0); // extra field length
    output.set(item.name, offset + 30);
    output.set(item.body, offset + 30 + item.name.length);
    item.offset = offset;
    offset += 30 + item.name.length + item.body.length;
  }

  // Central directory ("PK\x01\x02").
  const centralStart = offset;
  for (const item of prepared) {
    writeUint32(view, offset, 0x02014b50);
    writeUint16(view, offset + 4, 20); // version made by
    writeUint16(view, offset + 6, 20); // version needed to extract
    writeUint16(view, offset + 8, UTF8_FLAG);
    writeUint16(view, offset + 10, item.method);
    writeUint16(view, offset + 12, DOS_TIME);
    writeUint16(view, offset + 14, DOS_DATE);
    writeUint32(view, offset + 16, item.crc);
    writeUint32(view, offset + 20, item.body.length);
    writeUint32(view, offset + 24, item.raw.length);
    writeUint16(view, offset + 28, item.name.length);
    writeUint16(view, offset + 30, 0); // extra field length
    writeUint16(view, offset + 32, 0); // comment length
    writeUint16(view, offset + 34, 0); // disk number
    writeUint16(view, offset + 36, 0); // internal attributes
    writeUint32(view, offset + 38, 0); // external attributes
    writeUint32(view, offset + 42, item.offset);
    output.set(item.name, offset + 46);
    offset += 46 + item.name.length;
  }

  // End of central directory ("PK\x05\x06").
  writeUint32(view, offset, 0x06054b50);
  writeUint16(view, offset + 4, 0);
  writeUint16(view, offset + 6, 0);
  writeUint16(view, offset + 8, prepared.length);
  writeUint16(view, offset + 10, prepared.length);
  writeUint32(view, offset + 12, offset - centralStart);
  writeUint32(view, offset + 16, centralStart);
  writeUint16(view, offset + 20, 0); // comment length

  return output;
}
