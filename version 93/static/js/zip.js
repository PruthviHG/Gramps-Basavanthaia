// Tiny ZIP writer (stored, no compression — frames are already compressed images). Handles up to 4 GB / 65,535 files per archive.
const enc = new TextEncoder();
const TABLE = (() => { const t = new Uint32Array(256); for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; } return t; })();
export function crc32(u8) { let c = 0xFFFFFFFF; for (let i = 0; i < u8.length; i++) c = TABLE[(c ^ u8[i]) & 255] ^ (c >>> 8); return (c ^ 0xFFFFFFFF) >>> 0; }

export const ZIP_MAX_BYTES = 3.5 * 1024 ** 3;
export const ZIP_MAX_FILES = 60000;

export class ZipBuilder {
  constructor() { this.entries = []; this.offset = 0; }
  /** Returns the byte chunks to write for this file. */
  add(name, data) {
    const nm = enc.encode(name), crc = crc32(data);
    const lh = new DataView(new ArrayBuffer(30));
    lh.setUint32(0, 0x04034b50, true); lh.setUint16(4, 20, true); lh.setUint16(6, 0x0800, true);
    lh.setUint16(12, 0x21, true); lh.setUint32(14, crc, true); lh.setUint32(18, data.length, true); lh.setUint32(22, data.length, true);
    lh.setUint16(26, nm.length, true);
    this.entries.push({ nm, crc, size: data.length, off: this.offset });
    this.offset += 30 + nm.length + data.length;
    return [new Uint8Array(lh.buffer), nm, data];
  }
  finish() {
    const parts = []; let csize = 0;
    for (const e of this.entries) {
      const ch = new DataView(new ArrayBuffer(46));
      ch.setUint32(0, 0x02014b50, true); ch.setUint16(4, 20, true); ch.setUint16(6, 20, true); ch.setUint16(8, 0x0800, true);
      ch.setUint16(14, 0x21, true); ch.setUint32(16, e.crc, true); ch.setUint32(20, e.size, true); ch.setUint32(24, e.size, true);
      ch.setUint16(28, e.nm.length, true); ch.setUint32(42, e.off, true);
      parts.push(new Uint8Array(ch.buffer), e.nm); csize += 46 + e.nm.length;
    }
    const end = new DataView(new ArrayBuffer(22));
    end.setUint32(0, 0x06054b50, true); end.setUint16(8, this.entries.length, true); end.setUint16(10, this.entries.length, true);
    end.setUint32(12, csize, true); end.setUint32(16, this.offset, true);
    parts.push(new Uint8Array(end.buffer));
    return parts;
  }
}

/** Split frames [{name, blob}] into archives that respect the ZIP size and count limits. */
export function planArchives(frames) {
  const out = []; let cur = [], bytes = 0;
  for (const f of frames) {
    if (cur.length && (cur.length >= ZIP_MAX_FILES || bytes + f.blob.size > ZIP_MAX_BYTES)) { out.push(cur); cur = []; bytes = 0; }
    cur.push(f); bytes += f.blob.size;
  }
  if (cur.length) out.push(cur);
  return out;
}

/** Write one archive to a FileSystemWritableFileStream, one frame at a time (low memory). */
export async function writeZipToStream(writable, files, onProgress, signal) {
  const z = new ZipBuilder();
  for (let i = 0; i < files.length; i++) {
    if (signal?.aborted) throw new Error('Cancelled');
    const data = new Uint8Array(await files[i].blob.arrayBuffer());
    for (const p of z.add(files[i].name, data)) await writable.write(p);
    if (i % 10 === 0) onProgress?.((i + 1) / files.length);
  }
  for (const p of z.finish()) await writable.write(p);
  await writable.close();
}

/** Build one archive as a Blob (fallback for browsers without the file picker). */
export async function buildZipBlob(files, onProgress, signal) {
  const z = new ZipBuilder(), parts = [];
  for (let i = 0; i < files.length; i++) {
    if (signal?.aborted) throw new Error('Cancelled');
    parts.push(...z.add(files[i].name, new Uint8Array(await files[i].blob.arrayBuffer())));
    if (i % 10 === 0) { onProgress?.((i + 1) / files.length); await new Promise(r => setTimeout(r, 0)); }
  }
  parts.push(...z.finish());
  return new Blob(parts, { type: 'application/zip' });
}
