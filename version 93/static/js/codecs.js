// WebCodecs helpers: VP9 video encoder, Opus audio encoder, resampling.
import { abortError } from './dom.js';

export const hasWebCodecs = () => typeof VideoEncoder !== 'undefined' && typeof AudioEncoder !== 'undefined' && typeof VideoFrame !== 'undefined' && typeof AudioData !== 'undefined';
export const NEEDS_CHROME = 'This feature needs a recent Chrome or Edge (it uses the browser’s built-in video encoder).';

export async function resampleChannels(channels, fromRate, toRate) {
  if (Math.round(fromRate) === Math.round(toRate)) return channels;
  const len = Math.max(1, Math.ceil((channels[0].length * toRate) / fromRate));
  const off = new OfflineAudioContext(channels.length, len, toRate);
  const buf = off.createBuffer(channels.length, channels[0].length, fromRate);
  channels.forEach((c, i) => buf.copyToChannel(c, i));
  const src = off.createBufferSource();
  src.buffer = buf; src.connect(off.destination); src.start();
  const out = await off.startRendering();
  return Array.from({ length: out.numberOfChannels }, (_, i) => out.getChannelData(i));
}

/** Encode PCM to Opus packets (48 kHz). */
export async function encodeOpus(channels, sampleRate, { bitrate = 96000, mono = false, signal, onProgress } = {}) {
  if (!hasWebCodecs()) throw new Error(NEEDS_CHROME);
  const nCh = mono ? 1 : Math.min(2, channels.length);
  let src = channels.slice(0, Math.min(2, channels.length));
  if (nCh === 1 && src.length > 1) { const m = new Float32Array(src[0].length); for (let i = 0; i < m.length; i++) m[i] = (src[0][i] + src[1][i]) / 2; src = [m]; }
  const chs = await resampleChannels(src.slice(0, nCh), sampleRate, 48000);
  const packets = [];
  let err = null;
  const enc = new AudioEncoder({
    output: chunk => { const d = new Uint8Array(chunk.byteLength); chunk.copyTo(d); packets.push({ ts: chunk.timestamp, dur: chunk.duration || 20000, data: d }); },
    error: e => { err = e; },
  });
  enc.configure({ codec: 'opus', sampleRate: 48000, numberOfChannels: nCh, bitrate });
  const N = chs[0].length, BLOCK = 48000;
  try {
    for (let i = 0; i < N; i += BLOCK) {
      if (signal?.aborted) throw abortError();
      if (err) throw err;
      const n = Math.min(BLOCK, N - i);
      const data = new Float32Array(n * nCh);
      for (let c = 0; c < nCh; c++) data.set(chs[c].subarray(i, i + n), c * n);
      const ad = new AudioData({ format: 'f32-planar', sampleRate: 48000, numberOfFrames: n, numberOfChannels: nCh, timestamp: Math.round((i / 48000) * 1e6), data });
      enc.encode(ad); ad.close();
      while (enc.encodeQueueSize > 4) await new Promise(r => setTimeout(r, 5));
      onProgress?.(i / N);
    }
    await enc.flush();
    if (err) throw err;
  } finally { try { enc.close(); } catch { /* already closed */ } }
  return { packets, channels: nCh, sampleRate: 48000, duration: N / 48000 };
}

/** Create a VP9 (or VP8 as a fallback) encoder. */
export async function createVideoEncoder({ width, height, bitrate, fps, onChunk, onError }) {
  if (!hasWebCodecs()) throw new Error(NEEDS_CHROME);
  const px = width * height;
  const level = px <= 1280 * 720 ? '31' : px <= 1920 * 1088 ? '41' : '51';
  const tries = [{ codec: `vp09.00.${level}.08`, id: 'V_VP9' }, { codec: 'vp09.00.51.08', id: 'V_VP9' }, { codec: 'vp8', id: 'V_VP8' }];
  for (const t of tries) {
    const cfg = { codec: t.codec, width, height, bitrate: Math.max(50000, Math.round(bitrate)), framerate: fps, bitrateMode: 'variable', latencyMode: 'quality' };
    try {
      const s = await VideoEncoder.isConfigSupported(cfg);
      if (!s.supported) continue;
      const enc = new VideoEncoder({ output: (c, m) => onChunk(c, m), error: onError });
      enc.configure(cfg);
      return { enc, codecId: t.id };
    } catch { /* try the next codec */ }
  }
  throw new Error('This browser could not start the video encoder. Please use the latest Chrome or Edge.');
}

export async function waitForQueue(enc, max = 6) {
  while (enc.encodeQueueSize > max) {
    await new Promise(r => { const done = () => { enc.removeEventListener('dequeue', done); r(); }; enc.addEventListener('dequeue', done); setTimeout(done, 50); });
  }
}
