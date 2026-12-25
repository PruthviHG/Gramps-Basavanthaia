// Audio helpers: decode files, encode WAV / MP3, waveform peaks, downloads.
import { abortError, nextFrame } from './dom.js';

export const LAME_URL = '/static/js/vendor/lame.min.js';
const AUDIO_EXT = /\.(mp3|wav|wave|m4a|aac|ogg|oga|opus|flac|webm|mp4|m4v|mkv|mov|wma|aiff?|3gp|amr|caf)$/i;

export function looksLikeMedia(file) {
  return /^(audio|video)\//.test(file.type) || AUDIO_EXT.test(file.name);
}

/** Decode any browser-supported audio/video file to an AudioBuffer at `sampleRate`. */
export async function decodeFile(file, sampleRate = 44100) {
  const ab = await file.arrayBuffer();
  return decodeArrayBuffer(ab, sampleRate);
}

export async function decodeArrayBuffer(ab, sampleRate = 44100) {
  const OAC = window.OfflineAudioContext || window.webkitOfflineAudioContext;
  if (!OAC) throw new Error('This browser does not support Web Audio. Please use a recent Chrome, Edge, Firefox or Safari.');
  const ctx = new OAC(2, 1, sampleRate);
  try {
    return await ctx.decodeAudioData(ab);
  } catch (e) {
    throw new Error('Could not read sound from this file. It may have no audio track, or use a format this browser cannot decode (Chrome handles the most formats).');
  }
}

/** Float32 channel arrays (max 2) of an AudioBuffer. Views, not copies. */
export function bufferChannels(buf) {
  const n = Math.min(2, buf.numberOfChannels);
  return Array.from({ length: n }, (_, c) => buf.getChannelData(c));
}

export function mixToMono(channels) {
  if (channels.length === 1) return channels[0];
  const [a, b] = channels;
  const out = new Float32Array(a.length);
  for (let i = 0; i < a.length; i++) out[i] = (a[i] + b[i]) * 0.5;
  return out;
}

export function peakOf(channels) {
  let p = 0;
  for (const ch of channels) for (let i = 0; i < ch.length; i++) { const v = ch[i] < 0 ? -ch[i] : ch[i]; if (v > p) p = v; }
  return p;
}

/** Scale so the loudest sample sits at `targetDb` dBFS. Returns the same arrays. */
export function normalizePeak(channels, targetDb = -1) {
  const p = peakOf(channels);
  if (p < 1e-6) return channels;
  const g = Math.pow(10, targetDb / 20) / p;
  for (const ch of channels) for (let i = 0; i < ch.length; i++) ch[i] *= g;
  return channels;
}

/* ---------------------------------------------------------------- WAV */

function wavHeader(dataSize, nCh, sampleRate) {
  const buf = new ArrayBuffer(44);
  const v = new DataView(buf);
  const w = (o, s) => { for (let i = 0; i < s.length; i++) v.setUint8(o + i, s.charCodeAt(i)); };
  w(0, 'RIFF'); v.setUint32(4, 36 + dataSize, true); w(8, 'WAVE'); w(12, 'fmt ');
  v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, nCh, true);
  v.setUint32(24, sampleRate, true); v.setUint32(28, sampleRate * nCh * 2, true);
  v.setUint16(32, nCh * 2, true); v.setUint16(34, 16, true);
  w(36, 'data'); v.setUint32(40, dataSize, true);
  return buf;
}

const toI16 = s => (s > 1 ? 1 : s < -1 ? -1 : s) * (s < 0 ? 32768 : 32767) | 0;

/** 16-bit PCM WAV blob from Float32 channel arrays. */
export async function encodeWav(channels, sampleRate, { signal } = {}) {
  const nCh = channels.length;
  const len = channels[0].length;
  const parts = [wavHeader(len * nCh * 2, nCh, sampleRate)];
  const STEP = 1 << 18;
  for (let i = 0, k = 0; i < len; i += STEP, k++) {
    if (signal?.aborted) throw abortError();
    const n = Math.min(STEP, len - i);
    const out = new Int16Array(n * nCh);
    for (let c = 0; c < nCh; c++) {
      const src = channels[c];
      for (let j = 0; j < n; j++) out[j * nCh + c] = toI16(src[i + j]);
    }
    parts.push(out.buffer);
    if (k % 8 === 7) await nextFrame();
  }
  return new Blob(parts, { type: 'audio/wav' });
}

/** WAV (mono) assembled straight from a list of AudioBuffers, without a giant Float32 copy. */
export async function encodeWavFromBuffers(buffers, sampleRate, { signal } = {}) {
  let total = 0;
  for (const b of buffers) total += b.length;
  const pcm = new Int16Array(total);
  let o = 0;
  for (let k = 0; k < buffers.length; k++) {
    if (signal?.aborted) throw abortError();
    const src = buffers[k].getChannelData(0);
    for (let i = 0; i < src.length; i++) pcm[o++] = toI16(src[i]);
    if (k % 6 === 5) await nextFrame();
  }
  return new Blob([wavHeader(total * 2, 1, sampleRate), pcm.buffer], { type: 'audio/wav' });
}

/* ---------------------------------------------------------------- MP3 (lamejs, bundled) */

let lamePromise = null;
export function loadLame() {
  if (window.lamejs) return Promise.resolve(window.lamejs);
  if (!lamePromise) {
    lamePromise = new Promise((resolve, reject) => {
      const s = document.createElement('script');
      s.src = LAME_URL;
      s.async = true;
      s.onload = () => (window.lamejs ? resolve(window.lamejs) : reject(new Error('The MP3 encoder did not initialise.')));
      s.onerror = () => {
        lamePromise = null;
        s.remove();
        reject(new Error('Could not load the MP3 encoder WAV still works.'));
      };
      document.head.append(s);
    });
  }
  return lamePromise;
}

export async function encodeMp3(channels, sampleRate, kbps = 192, { signal, onProgress } = {}) {
  const lamejs = await loadLame();
  const nCh = Math.min(2, channels.length);
  const enc = new lamejs.Mp3Encoder(nCh, Math.round(sampleRate), kbps);
  const BLOCK = 1152 * 16;
  const len = channels[0].length;
  const parts = [];
  const conv = (src, start, n) => {
    const a = new Int16Array(n);
    for (let i = 0; i < n; i++) a[i] = toI16(src[start + i]);
    return a;
  };
  const keep = (int8) => {
    if (int8 && int8.length) parts.push(int8.buffer.slice(int8.byteOffset, int8.byteOffset + int8.byteLength));
  };
  for (let i = 0, k = 0; i < len; i += BLOCK, k++) {
    if (signal?.aborted) throw abortError();
    const n = Math.min(BLOCK, len - i);
    const l = conv(channels[0], i, n);
    keep(nCh === 2 ? enc.encodeBuffer(l, conv(channels[1], i, n)) : enc.encodeBuffer(l));
    if (k % 6 === 5) { onProgress?.(i / len); await nextFrame(); }
  }
  keep(enc.flush());
  onProgress?.(1);
  return new Blob(parts, { type: 'audio/mpeg' });
}

/* ---------------------------------------------------------------- waveform peaks */

/** Min/max per bucket of `bucket` samples (across channels). */
export function buildPeaks(channels, bucket = 256) {
  const len = channels[0].length;
  const n = Math.max(1, Math.ceil(len / bucket));
  const min = new Float32Array(n);
  const max = new Float32Array(n);
  for (let b = 0; b < n; b++) {
    let lo = 1, hi = -1;
    const s = b * bucket, e = Math.min(len, s + bucket);
    for (const ch of channels) {
      for (let i = s; i < e; i++) { const v = ch[i]; if (v < lo) lo = v; if (v > hi) hi = v; }
    }
    min[b] = e > s ? lo : 0;
    max[b] = e > s ? hi : 0;
  }
  return { min, max, bucket };
}

/* ---------------------------------------------------------------- misc */

export function downloadBlob(blob, filename) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.style.display = 'none';
  document.body.append(a);
  a.click();
  setTimeout(() => { a.remove(); URL.revokeObjectURL(url); }, 15000);
}

export function baseName(name) {
  return String(name || 'audio').replace(/\.[^.]+$/, '').replace(/[^\w\- ()\u0080-￿]+/g, '_').slice(0, 80) || 'audio';
}

export function describeBuffer(buf) {
  return `${buf.numberOfChannels === 1 ? 'Mono' : 'Stereo'} · ${(buf.sampleRate / 1000).toFixed(1)} kHz`;
}

export const MAX_DECODE_BYTES = 400 * 1024 * 1024;
