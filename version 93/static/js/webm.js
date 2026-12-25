// Minimal WebM (Matroska) writer for VP9/VP8 video + Opus audio. No dependencies.
// Output is a normal .webm file with duration and seek cues.

const TEXT = new TextEncoder();
const bytes = u8 => ({ len: u8.length, parts: [u8] });
const cat = (...cs) => ({ len: cs.reduce((n, c) => n + c.len, 0), parts: cs.flatMap(c => c.parts) });

function vint(n) {                      // EBML size field, shortest form
  let len = 1;
  while (len < 8 && n >= Math.pow(2, 7 * len) - 1) len++;
  const out = new Uint8Array(len);
  let v = n;
  for (let i = len - 1; i >= 0; i--) { out[i] = v % 256; v = Math.floor(v / 256); }
  out[0] |= 1 << (8 - len);
  return out;
}
function idBytes(id) { const a = []; let v = id; while (v > 0) { a.unshift(v % 256); v = Math.floor(v / 256); } return Uint8Array.from(a); }
const E = (id, ...kids) => { const body = cat(...kids); return cat(bytes(idBytes(id)), bytes(vint(body.len)), body); };
function uintBytes(v, fixed) {
  const a = [];
  let x = v;
  do { a.unshift(x % 256); x = Math.floor(x / 256); } while (x > 0);
  while (fixed && a.length < fixed) a.unshift(0);
  return Uint8Array.from(a);
}
const UINT = (id, v, fixed) => E(id, bytes(uintBytes(v, fixed)));
const STR = (id, s) => E(id, bytes(TEXT.encode(s)));
const F64 = (id, v) => { const b = new Uint8Array(8); new DataView(b.buffer).setFloat64(0, v); return E(id, bytes(b)); };
const BIN = (id, u8) => E(id, bytes(u8));

function opusHead(channels, inputRate = 48000, preSkip = 312) {
  const b = new Uint8Array(19);
  b.set(TEXT.encode('OpusHead'), 0);
  b[8] = 1; b[9] = channels;
  new DataView(b.buffer).setUint16(10, preSkip, true);
  new DataView(b.buffer).setUint32(12, inputRate, true);
  new DataView(b.buffer).setInt16(16, 0, true);
  b[18] = 0;
  return b;
}

export class WebMWriter {
  /** video: { width, height, codec: 'V_VP9' | 'V_VP8' } | null     audio: { channels, sampleRate } | null (Opus) */
  constructor({ video = null, audio = null } = {}) {
    this.video = video; this.audio = audio;
    this.vTrack = video ? 1 : 0;
    this.aTrack = audio ? (video ? 2 : 1) : 0;
    this.blocks = [];
  }
  _add(track, chunk, isKey) {
    const data = new Uint8Array(chunk.byteLength);
    chunk.copyTo(data);
    this.blocks.push({ track, ts: Math.round(chunk.timestamp / 1000), dur: Math.round((chunk.duration || 0) / 1000), key: isKey, data });
  }
  addVideo(chunk) { this._add(this.vTrack, chunk, chunk.type === 'key'); }
  addAudio(chunk) { this._add(this.aTrack, chunk, true); }
  addAudioPacket(p) { this.blocks.push({ track: this.aTrack, ts: Math.round(p.ts / 1000), dur: Math.round((p.dur || 20000) / 1000), key: true, data: p.data }); }

  finish() {
    const blocks = this.blocks.slice().sort((a, b) => a.ts - b.ts || a.track - b.track);
    if (!blocks.length) throw new Error('Nothing was encoded.');
    const t0 = blocks[0].ts;                       // start at zero
    for (const b of blocks) b.ts -= t0;
    const duration = Math.max(...blocks.map(b => b.ts + b.dur));

    const info = E(0x1549A966, UINT(0x2AD7B1, 1000000), STR(0x4D80, 'Gramps Basavanthaia'), STR(0x5741, 'Gramps Basavanthaia'), F64(0x4489, duration));
    const entries = [];
    if (this.video) {
      entries.push(E(0xAE, UINT(0xD7, this.vTrack), UINT(0x73C5, this.vTrack), UINT(0x83, 1), STR(0x86, this.video.codec), UINT(0x9C, 0),
        E(0xE0, UINT(0xB0, this.video.width), UINT(0xBA, this.video.height))));
    }
    if (this.audio) {
      entries.push(E(0xAE, UINT(0xD7, this.aTrack), UINT(0x73C5, this.aTrack), UINT(0x83, 2), STR(0x86, 'A_OPUS'), UINT(0x9C, 0),
        BIN(0x63A2, opusHead(this.audio.channels, this.audio.sampleRate)), UINT(0x56AA, 6500000), UINT(0x56BB, 80000000),
        E(0xE1, F64(0xB5, 48000), UINT(0x9F, this.audio.channels))));
    }
    const tracks = E(0x1654AE6B, ...entries);

    // clusters
    const clusters = [];
    let cur = null;
    const closeCluster = () => { if (cur) { clusters.push(cur); cur = null; } };
    for (const b of blocks) {
      const span = cur ? b.ts - cur.start : 0;
      const wantNew = !cur || span > 30000 || (span >= 2000 && (this.video ? (b.track === this.vTrack && b.key) : true));
      if (wantNew) { closeCluster(); cur = { start: b.ts, kids: [], firstKey: b.key, track: b.track }; }
      const head = new Uint8Array(4);
      head[0] = 0x80 | b.track;
      new DataView(head.buffer).setInt16(1, b.ts - cur.start);
      head[3] = b.key ? 0x80 : 0;
      cur.kids.push(E(0xA3, bytes(head), bytes(b.data)));
    }
    closeCluster();
    const clusterEls = clusters.map(c => E(0x1F43B675, UINT(0xE7, c.start), ...c.kids));

    // cues (fixed-width fields so the size does not depend on the positions)
    const cuePts = clusters.map((c, i) => ({ i, start: c.start })).filter(p => clusters[p.i].firstKey && (!this.video || clusters[p.i].track === this.vTrack));
    const buildCues = positions => E(0x1C53BB6B, ...cuePts.map((p, k) => E(0xBB, UINT(0xB3, p.start, 4), E(0xB7, UINT(0xF7, this.video ? this.vTrack : this.aTrack), UINT(0xF1, positions[k], 4)))));
    const cuesLen = buildCues(cuePts.map(() => 0)).len;
    const base = info.len + tracks.len + cuesLen;
    const offsets = []; let acc = base;
    clusterEls.forEach((c, i) => { offsets[i] = acc; acc += c.len; });
    const cues = buildCues(cuePts.map(p => offsets[p.i]));

    const segmentBody = cat(info, tracks, cues, ...clusterEls);
    const segment = cat(bytes(idBytes(0x18538067)), bytes(vint(segmentBody.len)), segmentBody);
    const header = E(0x1A45DFA3, UINT(0x4286, 1), UINT(0x42F7, 1), UINT(0x42F2, 4), UINT(0x42F3, 8), STR(0x4282, 'webm'), UINT(0x4287, 4), UINT(0x4285, 2));
    return new Blob([...header.parts, ...segment.parts], { type: 'video/webm' });
  }
}
