// In-browser export: frames are rendered on the GPU, encoded by the GPU's video encoder (WebCodecs) and written straight to a file.
import { Output, Mp4OutputFormat, StreamTarget, BufferTarget, CanvasSource, AudioBufferSource, getFirstEncodableVideoCodec, getFirstEncodableAudioCodec } from 'mediabunny';
import { createEngine, loadFont } from './engine.js';

export const PRESETS = [
  { id: '720p30', label: '720p · 30 fps', short: 720, fps: 30, mbps: 6 },
  { id: '1080p30', label: '1080p · 30 fps', short: 1080, fps: 30, mbps: 12 },
  { id: '1080p60', label: '1080p · 60 fps', short: 1080, fps: 60, mbps: 18 },
  { id: '4k30', label: '4K · 30 fps', short: 2160, fps: 30, mbps: 40 },
  { id: '4k60', label: '4K · 60 fps', short: 2160, fps: 60, mbps: 60 },
];
export const ASPECTS = { '9:16': [9, 16], '16:9': [16, 9] };
export function dims(short, aspect) { const [a, b] = ASPECTS[aspect], even = (x) => Math.round(x / 2) * 2; return a < b ? [even(short), even(short * b / a)] : [even(short * a / b), even(short)]; }
export const supportsWebCodecs = () => typeof VideoEncoder !== 'undefined';

export async function exportVideo({ song, title, versus, audio, W, H, fps, mbps, codec, handle, onProgress, signal, maxSeconds }) {
  await loadFont();
  const eng = createEngine({ song, title, versus, width: W, height: H, msaa: W * H > 3e6 ? 2 : 4 });
  const order = codec === 'small' ? ['hevc', 'avc', 'vp9', 'av1'] : ['avc', 'hevc', 'vp9', 'av1'], bitrate = Math.round(mbps * 1e6 * (codec === 'small' ? 0.65 : 1));
  const vc = await getFirstEncodableVideoCodec(order, { width: W, height: H, bitrate, frameRate: fps });
  if (!vc) { eng.dispose(); throw new Error('This browser cannot encode ' + W + '×' + H + ' video. Try 1080p or update Chrome.'); }
  const target = handle ? new StreamTarget(await handle.createWritable()) : new BufferTarget();
  const output = new Output({ format: new Mp4OutputFormat({ fastStart: handle ? false : 'in-memory' }), target });
  const vs = new CanvasSource(eng.out, { codec: vc, bitrate, keyFrameInterval: 2 }); output.addVideoTrack(vs, { frameRate: fps });
  const N = Math.round(Math.min(eng.duration, maxSeconds || 1e9) * fps);
  let abuf = null, asrc = null;
  if (audio) {
    const ctx = new OfflineAudioContext(2, 44100, 44100); abuf = await ctx.decodeAudioData(await audio.arrayBuffer());
    // pick a codec this browser can really encode with THIS sample rate and channel count (Brave has no AAC encoder)
    let ac = null, rate = abuf.sampleRate; const chans = Math.min(2, abuf.numberOfChannels);
    for (const r of [abuf.sampleRate, 48000]) { ac = await getFirstEncodableAudioCodec(['aac', 'opus', 'mp3', 'flac'], { numberOfChannels: chans, sampleRate: r, bitrate: 192000 }); if (ac) { rate = r; break; } }
    if (!ac) { eng.dispose(); throw new Error('This browser cannot encode the sound. Try Chrome or Edge.'); }
    if (rate !== abuf.sampleRate) { const off = new OfflineAudioContext(chans, Math.ceil(abuf.duration * rate), rate), src = off.createBufferSource(); src.buffer = abuf; src.connect(off.destination); src.start(); abuf = await off.startRendering(); }
    asrc = new AudioBufferSource({ codec: ac, bitrate: 192000 }); output.addAudioTrack(asrc);
  }
  await output.start();
  if (asrc) { const len = Math.min(abuf.length, Math.round(N / fps * abuf.sampleRate)), tb = new AudioBuffer({ numberOfChannels: abuf.numberOfChannels, length: len, sampleRate: abuf.sampleRate }); for (let c = 0; c < abuf.numberOfChannels; c++) tb.copyToChannel(abuf.getChannelData(c).subarray(0, len), c); await asrc.add(tb); }
  const t0 = performance.now();
  try {
    for (let n = 0; n < N; n++) {
      if (signal?.aborted) throw new DOMException('Cancelled', 'AbortError');
      eng.frame(n / fps); await vs.add(n / fps, 1 / fps);
      if (n % 3 === 0) { const el = (performance.now() - t0) / 1000, rate = (n + 1) / el; onProgress?.({ n: n + 1, N, fps: rate, eta: (N - n - 1) / rate, codec: vc }); await new Promise((r) => setTimeout(r)); }
    }
    if (asrc) asrc.close(); vs.close(); await output.finalize();
  } catch (e) { try { await output.cancel(); } catch {} eng.dispose(); throw e; }
  eng.dispose();
  return target instanceof BufferTarget ? new Blob([target.buffer], { type: 'video/mp4' }) : null;
}
